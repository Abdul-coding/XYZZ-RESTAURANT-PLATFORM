import {
  BadRequestException, ConflictException, Inject, Injectable,
} from '@nestjs/common';
import { PaymentStatus, RefundStatus } from '../generated/prisma/client';
import { Decimal } from '@prisma/client-runtime-utils';
import { PrismaService } from '../database/prisma.service';
import { AuditLogService } from './audit-log.service';
import { EVENT_PUBLISHER, EventPublisher } from './event-publisher';
import { actorSelect, assertBranchInScope, notFound, StaffActor } from './admin-scope';
import { RefundOrderDto } from './refund.dto';

const zero = () => new Decimal(0);
const REFUNDABLE = [PaymentStatus.SUCCESS, PaymentStatus.REFUNDED];

export const refundSelect = {
  id: true,
  paymentId: true,
  amount: true,
  percent: true,
  kind: true,
  reason: true,
  note: true,
  createdAt: true,
  refundedBy: { select: actorSelect },
} as const;

type RefundablePayment = { id: string; amount: Decimal; refundedAmount: Decimal };

/** What is still refundable across an order's captured payments. */
export function refundableAmount(payments: RefundablePayment[]) {
  return payments.reduce((total, payment) => {
    const left = payment.amount.sub(payment.refundedAmount);
    return left.gt(0) ? total.add(left) : total;
  }, zero());
}

/**
 * Manager/Admin refunds (spec §6.8). Full or partial, one or more times, until the paid
 * total is used up. There is no payment gateway yet, so a refund is recorded only: staff
 * hand back cash or reverse the card payment themselves.
 */
@Injectable()
export class RefundService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  async refundOrder(actor: StaffActor, orderId: string, dto: RefundOrderDto, ipAddress?: string | null) {
    const note = dto.note?.trim() || undefined;
    if (dto.reason === 'Other' && !note) {
      throw new BadRequestException({ code: 'NOTE_REQUIRED', message: 'Add a note when the reason is Other' });
    }
    if ((dto.percent === undefined) === (dto.amount === undefined)) {
      throw new BadRequestException({ code: 'AMOUNT_REQUIRED', message: 'Give either a percent or an amount to refund' });
    }

    const order = await this.prisma.order.findFirst({
      where: { id: orderId, deletedAt: null },
      select: {
        id: true,
        orderNumber: true,
        diningSessionId: true,
        diningSession: { select: { branchId: true } },
        payments: {
          where: { status: { in: REFUNDABLE } },
          orderBy: { createdAt: 'asc' },
          select: { id: true, amount: true, refundedAmount: true },
        },
      },
    });
    if (!order) notFound('Order not found');
    await assertBranchInScope(
      this.prisma, actor, order.diningSession?.branchId,
      'You can only refund orders in your branch',
    );
    if (!order.payments.length) {
      throw new BadRequestException({ code: 'NO_PAYMENT', message: 'This order has no captured payment to refund' });
    }
    const payment = order.payments.find((entry) => entry.amount.gt(entry.refundedAmount));
    if (!payment) {
      throw new BadRequestException({ code: 'ALREADY_REFUNDED', message: 'This order is already fully refunded' });
    }

    const paid = payment.amount;
    const left = paid.sub(payment.refundedAmount);
    const amount = (dto.amount !== undefined
      ? new Decimal(dto.amount)
      : paid.mul(dto.percent!).div(100)
    ).toDecimalPlaces(2);
    if (amount.lte(0)) {
      throw new BadRequestException({ code: 'INVALID_AMOUNT', message: 'The refund must be more than zero' });
    }
    if (amount.gt(left)) {
      throw new BadRequestException({
        code: 'REFUND_EXCEEDS_PAID',
        message: `Only ${left.toFixed(2)} is left to refund on this order`,
      });
    }

    const paymentRefunded = payment.refundedAmount.add(amount);
    const percent = Decimal.min(100, amount.mul(100).div(paid)).toDecimalPlaces(2);
    const kind = paymentRefunded.gte(paid) ? RefundStatus.FULL : RefundStatus.PARTIAL;
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      // Optimistic lock: only one refund can move this payment's running total at a time.
      const claimed = await tx.payment.updateMany({
        where: { id: payment.id, refundedAmount: payment.refundedAmount },
        data: {
          status: PaymentStatus.REFUNDED,
          refundedAmount: paymentRefunded,
          refundPercent: Decimal.min(100, paymentRefunded.mul(100).div(paid)).toDecimalPlaces(2),
          refundedAt: now,
          refundedByUserId: actor.sub,
        },
      });
      if (!claimed.count) {
        throw new ConflictException({
          code: 'REFUND_CONFLICT',
          message: 'Someone else refunded this order just now. Reload it and try again.',
        });
      }

      const totals = await tx.payment.findMany({
        where: { orderId, status: { in: REFUNDABLE } },
        select: { id: true, amount: true, refundedAmount: true },
      });
      const orderRefunded = totals.reduce((sum, entry) => sum.add(entry.refundedAmount), zero());
      const remaining = refundableAmount(totals);
      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          refundedAmount: orderRefunded,
          refundStatus: remaining.lte(0) ? RefundStatus.FULL : RefundStatus.PARTIAL,
        },
        select: { id: true, orderNumber: true, refundStatus: true, refundedAmount: true, totalAmount: true },
      });

      const refund = await tx.refund.create({
        data: {
          orderId,
          paymentId: payment.id,
          refundedByUserId: actor.sub,
          amount,
          percent,
          kind,
          reason: dto.reason,
          note,
          createdAt: now,
        },
        select: refundSelect,
      });

      await this.audit.record({
        actorId: actor.sub,
        action: 'ORDER_REFUNDED',
        resourceType: 'Order',
        resourceId: orderId,
        metadata: {
          refundId: refund.id,
          paymentId: payment.id,
          amount: amount.toFixed(2),
          percent: percent.toFixed(2),
          kind,
          reason: dto.reason,
          note: note ?? null,
          // No gateway is connected yet, so nothing was sent to a payment provider.
          settlement: 'RECORDED_ONLY',
        },
        ipAddress: ipAddress ?? null,
      }, tx);

      return { refund, order: { ...updated, refundableAmount: remaining.toDecimalPlaces(2) } };
    });

    this.events.publish(`session:${order.diningSessionId}`, 'order.refunded', {
      orderId,
      orderNumber: order.orderNumber,
      amount: result.refund.amount,
      refundStatus: result.order.refundStatus,
    });
    return { ...result, settlement: 'RECORDED_ONLY' as const };
  }
}
