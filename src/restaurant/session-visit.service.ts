import { ConflictException, Inject, Injectable } from '@nestjs/common';
import {
  DiningSessionStatus, OrderItemStatus, OrderStatus, PaymentChannel, PaymentIntentStatus,
} from '../generated/prisma/client';
import { Decimal } from '@prisma/client-runtime-utils';
import { PrismaService } from '../database/prisma.service';
import {
  assertBranchInScope, branchSelect, customerSelect, notFound, resolveBranchScope, StaffActor,
} from './admin-scope';
import { AuditLogService } from './audit-log.service';
import { EVENT_PUBLISHER, EventPublisher } from './event-publisher';
import { lockActiveDiningSession, releaseTableIfEmpty } from './session-access';
import { calculateBillAmounts } from './session-bill';
import { WaiterAssignmentService } from './waiter-assignment.service';

const paymentSelect = {
  id: true, provider: true, amount: true, status: true, refundedAmount: true, paidAt: true,
} as const;
const unpaidWhere = { status: PaymentIntentStatus.PAYMENT_PENDING } as const;
const unpaidSelect = { id: true, channel: true, status: true, totalAmount: true } as const;

/** Only money a waiter still has to collect is due; an unfinished online checkout is not. */
function amountDue(unpaid?: { channel: PaymentChannel; totalAmount: Decimal } | null) {
  return unpaid && unpaid.channel !== PaymentChannel.ONLINE ? unpaid.totalAmount : 0;
}

/** A visit's consolidated bill, and the staff view of open visits. */
@Injectable()
export class SessionVisitService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly waiterAssignment: WaiterAssignmentService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  /** Callers must check access first. Visits from before bills existed have no id or number. */
  async sessionBill(sessionId: string) {
    const visit = await this.prisma.diningSession.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        status: true,
        startedAt: true,
        endedAt: true,
        branch: { select: branchSelect },
        table: { select: { tableNumber: true } },
        customer: { select: customerSelect },
        bill: { select: { id: true, billNumber: true } },
        paymentIntents: {
          where: unpaidWhere, orderBy: { createdAt: 'desc' }, take: 1, select: unpaidSelect,
        },
        orders: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
          include: {
            items: { orderBy: { createdAt: 'asc' }, include: { addons: true } },
            payments: { orderBy: { createdAt: 'asc' }, select: paymentSelect },
            ratings: { take: 1, select: { rating: true } },
            tips: { select: { amount: true } },
          },
        },
      },
    });
    if (!visit) notFound('Visit not found');
    const { bill, branch, table, customer, orders, paymentIntents, ...session } = visit;
    const unpaid = paymentIntents[0] ?? null;
    return {
      id: bill?.id ?? null,
      billNumber: bill?.billNumber ?? null,
      session,
      branch,
      table,
      customer,
      orders: orders.map(({ ratings, tips, ...order }) => ({
        ...order,
        rating: ratings[0]?.rating ?? null,
        tipAmount: tips.reduce((sum, tip) => sum.add(tip.amount), new Decimal(0)),
      })),
      unpaid,
      amounts: calculateBillAmounts(orders, amountDue(unpaid)),
    };
  }

  async adminBill(actor: StaffActor, billId: string) {
    const bill = await this.prisma.bill.findUnique({
      where: { id: billId },
      select: { diningSessionId: true, diningSession: { select: { branchId: true } } },
    });
    if (!bill) notFound('Bill not found');
    await assertBranchInScope(
      this.prisma, actor, bill.diningSession.branchId, 'You can only view bills in your branch',
    );
    return this.sessionBill(bill.diningSessionId);
  }

  async openVisits(actor: StaffActor, query: { branchId?: string; tableId?: string }) {
    const branchIds = await resolveBranchScope(this.prisma, actor, query.branchId);
    const visits = await this.prisma.diningSession.findMany({
      where: {
        status: DiningSessionStatus.ACTIVE,
        ...(branchIds ? { branchId: { in: branchIds } } : {}),
        ...(query.tableId ? { tableId: query.tableId } : {}),
      },
      orderBy: { startedAt: 'asc' },
      select: {
        id: true,
        startedAt: true,
        lastActiveAt: true,
        table: { select: { id: true, tableNumber: true } },
        customer: { select: customerSelect },
        bill: { select: { id: true, billNumber: true } },
        paymentIntents: {
          where: unpaidWhere, orderBy: { createdAt: 'desc' }, take: 1, select: unpaidSelect,
        },
        orders: {
          where: { deletedAt: null },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            orderNumber: true,
            status: true,
            totalAmount: true,
            payments: { select: { status: true, amount: true, refundedAmount: true } },
          },
        },
      },
    });
    return visits.map(({ paymentIntents, orders, ...visit }) => ({
      ...visit,
      orders: orders.map(({ payments: _payments, ...order }) => order),
      amounts: calculateBillAmounts(orders, amountDue(paymentIntents[0])),
    }));
  }

  /** Closes a visit for the guest. Food that is ready counts as served; anything unfinished is refused. */
  async closeVisit(actor: StaffActor, sessionId: string) {
    const visit = await this.prisma.diningSession.findUnique({
      where: { id: sessionId }, select: { id: true, branchId: true, tableId: true },
    });
    if (!visit) notFound('Visit not found');
    await assertBranchInScope(
      this.prisma, actor, visit.branchId, 'You can only close visits in your branch',
    );

    const result = await this.prisma.$transaction(async (tx) => {
      await lockActiveDiningSession(tx, sessionId, 'This visit is already closed');
      const orders = await tx.order.findMany({
        where: {
          diningSessionId: sessionId,
          status: { notIn: [OrderStatus.COMPLETED, OrderStatus.CANCELLED] },
        },
        orderBy: { createdAt: 'asc' },
      });
      const unfinished = orders.filter((order) => order.status !== OrderStatus.READY);
      if (unfinished.length) {
        throw new ConflictException({
          code: 'VISIT_HAS_OPEN_ORDERS',
          message: `Finish or cancel ${unfinished.map((order) => order.orderNumber).join(', ')} before closing this visit`,
        });
      }
      const unpaid = await tx.paymentIntent.count({ where: { diningSessionId: sessionId, ...unpaidWhere } });
      if (unpaid) {
        throw new ConflictException({
          code: 'VISIT_HAS_UNPAID_BILL',
          message: 'Collect or cancel the waiting payment before closing this visit',
        });
      }

      const now = new Date();
      const served = [];
      for (const order of orders) {
        // Skips an order the waiter finished delivering a moment ago, so they are not released twice.
        const { count } = await tx.order.updateMany({
          where: { id: order.id, status: OrderStatus.READY },
          data: { status: OrderStatus.COMPLETED, completedAt: now },
        });
        if (!count) continue;
        await tx.orderItem.updateMany({
          where: { orderId: order.id, status: OrderItemStatus.READY },
          data: { status: OrderItemStatus.DELIVERED, deliveredAt: now },
        });
        if (order.waiterId) await this.waiterAssignment.releaseWaiter(order.waiterId, visit.branchId, tx);
        await this.audit.record({
          actorId: actor.sub,
          action: 'ORDER_COMPLETED',
          resourceType: 'Order',
          resourceId: order.id,
          metadata: { diningSessionId: sessionId, reason: 'VISIT_CLOSED_BY_STAFF' },
        }, tx);
        served.push({ ...order, status: OrderStatus.COMPLETED, completedAt: now });
      }

      const closed = await tx.diningSession.update({
        where: { id: sessionId },
        data: { status: DiningSessionStatus.COMPLETED, endedAt: now },
        select: { id: true, status: true },
      });
      await releaseTableIfEmpty(tx, visit.tableId);
      await this.audit.record({
        actorId: actor.sub,
        action: 'SESSION_COMPLETED',
        resourceType: 'DiningSession',
        resourceId: sessionId,
        metadata: {
          tableId: visit.tableId,
          branchId: visit.branchId,
          reason: 'CLOSED_BY_STAFF',
          servedOrders: served.map((order) => order.orderNumber),
        },
      }, tx);
      return { closed, served };
    });

    for (const order of result.served) {
      this.events.publish(`session:${sessionId}`, 'order.completed', order);
      this.events.publish(`kitchen:${visit.branchId}`, 'order.completed', order);
      if (order.waiterId) this.events.publish(`waiter:${order.waiterId}`, 'order.completed', order);
    }
    const payload = { sessionId, tableId: visit.tableId, branchId: visit.branchId, reason: 'CLOSED_BY_STAFF' };
    this.events.publish(`session:${sessionId}`, 'session.completed', payload);
    this.events.publish(`floor:${visit.branchId}`, 'session.completed', payload);
    return { ...result.closed, servedOrders: result.served.map((order) => order.orderNumber) };
  }
}
