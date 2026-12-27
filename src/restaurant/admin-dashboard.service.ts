import {
  BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import {
  CollectionMethod, ComplaintStatus, OrderStatus, PaymentIntentStatus, PaymentStatus, Prisma, UserRole,
} from '../generated/prisma/client';
import { Decimal } from '@prisma/client-runtime-utils';
import { PrismaService } from '../database/prisma.service';
import { AuditLogService } from './audit-log.service';
import {
  AdminAuditLogsQueryDto, AdminBillsQueryDto, AdminComplaintsQueryDto, AdminCustomersQueryDto,
  AdminDateRangeQueryDto, AdminPageQueryDto, AdminPaymentsQueryDto, AdminRatingsQueryDto,
  AdminTipsQueryDto, SalesByItemQueryDto, UpdateCustomerDto,
} from './admin-dashboard.dto';
import {
  actorSelect, branchSelect, notFound, resolveBranchScope, StaffActor, withAuditActors,
} from './admin-scope';
import { normalizePhone } from './customer-identity';
import { refundSelect } from './refund.service';

const DETAIL_LIMIT = 50;

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const zero = () => new Decimal(0);

@Injectable()
export class AdminDashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
  ) {}

  async overview(actor: StaffActor, query: AdminDateRangeQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { from, to } = this.dateRange(query);
    const orderWhere: Prisma.OrderWhereInput = {
      deletedAt: null,
      createdAt: { gte: from, lte: to },
      ...(branchIds ? { diningSession: { branchId: { in: branchIds } } } : {}),
    };
    const complaintWhere: Prisma.ComplaintWhereInput = {
      status: ComplaintStatus.OPEN,
      order: orderWhere,
    };
    const ratingWhere: Prisma.RatingWhereInput = {
      createdAt: { gte: new Date(to.getTime() - 7 * 24 * 60 * 60 * 1000), lte: to },
      ...(branchIds ? { order: { diningSession: { branchId: { in: branchIds } } } } : {}),
    };

    // "Last week" comparison: the same window shifted back seven days.
    const previousRange = {
      from: new Date(from.getTime() - WEEK_MS),
      to: new Date(to.getTime() - WEEK_MS),
    };
    const revenueSelect = { totalAmount: true, refundedAmount: true, createdAt: true } as const;

    const [orders, previousOrders, openComplaints, ratingAggregate, channels] = await Promise.all([
      this.prisma.order.findMany({ where: orderWhere, select: revenueSelect }),
      this.prisma.order.findMany({
        where: { ...orderWhere, createdAt: { gte: previousRange.from, lte: previousRange.to } },
        select: revenueSelect,
      }),
      this.prisma.complaint.count({ where: complaintWhere }),
      this.prisma.rating.aggregate({ where: ratingWhere, _avg: { rating: true }, _count: true }),
      this.prisma.paymentIntent.groupBy({
        by: ['channel'],
        where: {
          orderId: { not: null },
          order: orderWhere,
        },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
    ]);

    const grossRevenue = orders.reduce((total, order) => total.add(order.totalAmount), zero());
    const refunded = orders.reduce((total, order) => total.add(order.refundedAmount), zero());
    const netRevenue = grossRevenue.sub(refunded);

    return {
      range: { from, to },
      previousRange,
      revenue: {
        gross: grossRevenue.toDecimalPlaces(2),
        refunded: refunded.toDecimalPlaces(2),
        net: netRevenue.toDecimalPlaces(2),
      },
      orders: orders.length,
      averageOrderValue: orders.length
        ? grossRevenue.div(orders.length).toDecimalPlaces(2)
        : zero(),
      openComplaints,
      averageRating: ratingAggregate._avg.rating
        ? Number(ratingAggregate._avg.rating.toFixed(2))
        : null,
      ratings: ratingAggregate._count,
      revenueByHour: this.revenueByHour(orders),
      previousRevenueByHour: this.revenueByHour(previousOrders),
      paymentChannels: channels.map((channel) => ({
        channel: channel.channel,
        count: channel._count._all,
        amount: channel._sum.totalAmount ?? zero(),
      })),
    };
  }

  async salesByItem(actor: StaffActor, query: SalesByItemQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { from, to } = this.dateRange(query);
    const items = await this.prisma.orderItem.groupBy({
      by: ['menuItemId', 'itemName'],
      where: {
        order: {
          deletedAt: null,
          status: { not: OrderStatus.CANCELLED },
          createdAt: { gte: from, lte: to },
          ...(branchIds ? { diningSession: { branchId: { in: branchIds } } } : {}),
        },
      },
      _sum: { quantity: true, lineTotal: true },
      _count: { _all: true },
      orderBy: { _sum: { lineTotal: 'desc' } },
      take: query.limit ?? 10,
    });
    return items.map((item) => ({
      menuItemId: item.menuItemId,
      itemName: item.itemName,
      quantity: item._sum.quantity ?? 0,
      revenue: item._sum.lineTotal ?? zero(),
      orderLines: item._count._all,
    }));
  }

  async bills(actor: StaffActor, query: AdminBillsQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const where: Prisma.PaymentIntentWhereInput = {
      status: query.status ?? PaymentIntentStatus.PAYMENT_PENDING,
      ...(query.from || query.to ? {
        createdAt: {
          gte: query.from ? new Date(query.from) : undefined,
          lte: query.to ? new Date(query.to) : undefined,
        },
      } : {}),
      ...(branchIds ? { diningSession: { branchId: { in: branchIds } } } : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.paymentIntent.count({ where }),
      this.prisma.paymentIntent.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        skip: (page - 1) * size,
        take: size,
        select: {
          id: true,
          channel: true,
          collectionMethod: true,
          status: true,
          totalAmount: true,
          createdAt: true,
          customer: { select: { id: true, name: true, phone: true, email: true } },
          collectorWaiter: { select: { id: true, firstName: true, lastName: true } },
          diningSession: {
            select: {
              branchId: true,
              table: { select: { id: true, tableNumber: true } },
            },
          },
        },
      }),
    ]);
    return { items, page, size, total };
  }

  async complaints(actor: StaffActor, query: AdminComplaintsQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const where: Prisma.ComplaintWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.from || query.to ? {
        createdAt: {
          gte: query.from ? new Date(query.from) : undefined,
          lte: query.to ? new Date(query.to) : undefined,
        },
      } : {}),
      ...(branchIds ? { order: { diningSession: { branchId: { in: branchIds } } } } : {}),
    };
    const [total, items] = await Promise.all([
      this.prisma.complaint.count({ where }),
      this.prisma.complaint.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              totalAmount: true,
              customer: { select: { id: true, name: true, phone: true, email: true } },
              diningSession: { select: { branchId: true, table: { select: { tableNumber: true } } } },
            },
          },
        },
      }),
    ]);
    return { items, page, size, total };
  }

  /** Refund ledger: one row per refund action, newest first, with its reason. */
  async refunds(actor: StaffActor, query: AdminPageQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const where: Prisma.RefundWhereInput = {
      ...(query.from || query.to ? {
        createdAt: {
          gte: query.from ? new Date(query.from) : undefined,
          lte: query.to ? new Date(query.to) : undefined,
        },
      } : {}),
      ...(branchIds ? { order: { diningSession: { branchId: { in: branchIds } } } } : {}),
    };
    const [total, sum, items] = await Promise.all([
      this.prisma.refund.count({ where }),
      this.prisma.refund.aggregate({ where, _sum: { amount: true }, _avg: { percent: true } }),
      this.prisma.refund.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
        select: {
          ...refundSelect,
          order: { select: { id: true, orderNumber: true, totalAmount: true, refundStatus: true } },
          payment: { select: { id: true, provider: true, providerReference: true, amount: true } },
        },
      }),
    ]);
    return {
      items,
      page,
      size,
      total,
      summary: {
        amount: (sum._sum.amount ?? zero()).toDecimalPlaces(2),
        averagePercent: (sum._avg.percent ?? zero()).toDecimalPlaces(2),
      },
    };
  }

  async ratings(actor: StaffActor, query: AdminRatingsQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const where: Prisma.RatingWhereInput = {
      ...(query.rating ? { rating: query.rating } : {}),
      ...(query.from || query.to ? {
        createdAt: {
          gte: query.from ? new Date(query.from) : undefined,
          lte: query.to ? new Date(query.to) : undefined,
        },
      } : {}),
      ...(branchIds ? { order: { diningSession: { branchId: { in: branchIds } } } } : {}),
    };
    const [total, aggregate, distribution, items] = await Promise.all([
      this.prisma.rating.count({ where }),
      this.prisma.rating.aggregate({ where, _avg: { rating: true } }),
      this.prisma.rating.groupBy({ by: ['rating'], where, _count: { _all: true }, orderBy: { rating: 'asc' } }),
      this.prisma.rating.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
        include: {
          order: {
            select: {
              id: true,
              orderNumber: true,
              waiter: { select: { id: true, firstName: true, lastName: true } },
            },
          },
        },
      }),
    ]);
    return {
      items,
      page,
      size,
      total,
      average: aggregate._avg.rating ? Number(aggregate._avg.rating.toFixed(2)) : null,
      distribution: distribution.map((entry) => ({ rating: entry.rating, count: entry._count._all })),
    };
  }

  async payments(actor: StaffActor, query: AdminPaymentsQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const where: Prisma.PaymentWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.provider ? { provider: { equals: query.provider, mode: 'insensitive' } } : {}),
      ...(this.createdBetween(query) ?? {}),
      order: {
        ...(branchIds ? { diningSession: { branchId: { in: branchIds } } } : {}),
        ...(query.method ? { paymentIntent: { is: { collectionMethod: query.method } } } : {}),
      },
    };
    const captured: Prisma.PaymentWhereInput = {
      AND: [where, { status: { in: [PaymentStatus.SUCCESS, PaymentStatus.REFUNDED] } }],
    };
    const [total, items, collected, refunded, cash] = await Promise.all([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
        select: {
          id: true,
          provider: true,
          providerReference: true,
          amount: true,
          status: true,
          refundedAmount: true,
          refundPercent: true,
          paidAt: true,
          createdAt: true,
          order: {
            select: {
              id: true,
              orderNumber: true,
              paymentIntent: {
                select: { channel: true, collectionMethod: true, collectorWaiter: { select: actorSelect } },
              },
            },
          },
        },
      }),
      this.prisma.payment.aggregate({ where: captured, _sum: { amount: true } }),
      this.prisma.payment.aggregate({ where, _sum: { refundedAmount: true } }),
      this.prisma.payment.aggregate({
        where: { AND: [captured, { order: { paymentIntent: { is: { collectionMethod: CollectionMethod.CASH } } } }] },
        _sum: { amount: true },
      }),
    ]);
    const collectedAmount = collected._sum.amount ?? zero();
    const cashAmount = cash._sum.amount ?? zero();
    return {
      items: items.map(({ order, ...payment }) => ({
        ...payment,
        method: order.paymentIntent?.collectionMethod ?? null,
        channel: order.paymentIntent?.channel ?? null,
        collectorWaiter: order.paymentIntent?.collectorWaiter ?? null,
        order: { id: order.id, orderNumber: order.orderNumber },
      })),
      page,
      size,
      total,
      summary: {
        collected: collectedAmount.toDecimalPlaces(2),
        refunded: (refunded._sum.refundedAmount ?? zero()).toDecimalPlaces(2),
        cash: cashAmount.toDecimalPlaces(2),
        cardAndOnline: collectedAmount.sub(cashAmount).toDecimalPlaces(2),
      },
    };
  }

  async tips(actor: StaffActor, query: AdminTipsQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const where: Prisma.TipWhereInput = {
      ...(query.waiterId ? { waiterId: query.waiterId } : {}),
      ...(this.createdBetween(query) ?? {}),
      ...(branchIds ? { order: { diningSession: { branchId: { in: branchIds } } } } : {}),
    };
    const [total, aggregate, items] = await Promise.all([
      this.prisma.tip.count({ where }),
      this.prisma.tip.aggregate({ where, _sum: { amount: true }, _avg: { amount: true } }),
      this.prisma.tip.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
        select: {
          id: true,
          amount: true,
          createdAt: true,
          waiter: { select: actorSelect },
          order: { select: { id: true, orderNumber: true } },
        },
      }),
    ]);
    return {
      items,
      page,
      size,
      total,
      summary: {
        totalAmount: (aggregate._sum.amount ?? zero()).toDecimalPlaces(2),
        averageAmount: (aggregate._avg.amount ?? zero()).toDecimalPlaces(2),
      },
    };
  }

  /**
   * AuditLog has no branch column. Branch scope (a manager's branches, or an admin's
   * branch filter) keeps logs whose actor is assigned to one of those branches.
   */
  async auditLogs(actor: StaffActor, query: AdminAuditLogsQueryDto) {
    const branchIds = await this.branchScope(actor, query.branchId);
    const { page, size } = this.page(query);
    const filters: Prisma.AuditLogWhereInput[] = [];
    if (query.actorId) filters.push({ actorId: query.actorId });
    // The audit page filters are free-text boxes, so match exact values regardless of case.
    if (query.action) filters.push({ action: { equals: query.action, mode: 'insensitive' } });
    if (query.resourceType) filters.push({ resourceType: { equals: query.resourceType, mode: 'insensitive' } });
    const created = this.createdBetween(query);
    if (created) filters.push(created);
    if (branchIds) {
      if (!branchIds.length) return { items: [], page, size, total: 0 };
      const staff = await this.prisma.staffAssignment.findMany({
        where: { branchId: { in: branchIds } },
        select: { userId: true },
      });
      filters.push({ actorId: { in: staff.map((assignment) => assignment.userId) } });
    }
    const where: Prisma.AuditLogWhereInput = filters.length ? { AND: filters } : {};
    const [total, logs] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
      }),
    ]);
    return { items: await withAuditActors(this.prisma, logs), page, size, total };
  }

  async listCustomers(actor: StaffActor, query: AdminCustomersQueryDto) {
    const { page, size } = this.page(query);
    const branchIds = await this.branchScope(actor, query.branchId);
    if (actor.role === UserRole.MANAGER && branchIds && branchIds.length === 0) {
      return { items: [], page, size, total: 0 };
    }

    const search = query.search?.trim();
    const where: Prisma.CustomerWhereInput = {
      deletedAt: null,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { phone: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {}),
      // A table shares one dining session, and the session keeps only the guest who identified
      // last. Guests who ordered at a shared table are linked through their orders, not the
      // session, so a branch counts them when they have either one there.
      ...(branchIds
        ? {
            AND: [{
              OR: [
                { sessions: { some: { branchId: { in: branchIds } } } },
                { orders: { some: { diningSession: { branchId: { in: branchIds } } } } },
              ],
            }],
          }
        : {}),
    };

    const sessionWhere: Prisma.DiningSessionWhereInput | undefined = branchIds
      ? { branchId: { in: branchIds } }
      : undefined;
    const orderWhere: Prisma.OrderWhereInput | undefined = branchIds
      ? { diningSession: { branchId: { in: branchIds } } }
      : undefined;

    const [total, customers] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * size,
        take: size,
        include: {
          sessions: {
            where: sessionWhere,
            select: { id: true, startedAt: true },
            orderBy: { startedAt: 'desc' },
          },
          orders: {
            where: orderWhere,
            select: {
              status: true,
              diningSession: { select: { id: true, startedAt: true } },
              totalAmount: true,
              _count: { select: { complaints: true } },
            },
          },
        },
      }),
    ]);

    return {
      items: customers.map((customer) => {
        const lifetimeSpend = customer.orders.reduce((sum, order) => (
          order.status === OrderStatus.CANCELLED ? sum : sum.add(order.totalAmount)
        ), zero());
        const complaints = customer.orders.reduce((sum, order) => sum + order._count.complaints, 0);
        const visits = new Map<string, Date>();
        for (const session of customer.sessions) visits.set(session.id, session.startedAt);
        for (const order of customer.orders) visits.set(order.diningSession.id, order.diningSession.startedAt);
        const lastVisit = [...visits.values()].reduce<Date | null>(
          (latest, startedAt) => (!latest || startedAt > latest ? startedAt : latest),
          null,
        );
        return {
          id: customer.id,
          name: customer.name,
          phone: customer.phone,
          email: customer.email,
          isBlocked: customer.isBlocked,
          createdAt: customer.createdAt,
          visits: visits.size,
          orders: customer.orders.length,
          lifetimeSpend: lifetimeSpend.toString(),
          lastVisit,
          complaints,
        };
      }),
      page,
      size,
      total,
    };
  }

  async customerDetail(actor: StaffActor, customerId: string) {
    await this.requireManagedCustomer(actor, customerId);
    // Managers see this customer's history at their own branches only, like the list counts.
    const branchIds = actor.role === UserRole.ADMIN ? undefined : await this.branchScope(actor);
    const inBranches = branchIds ? { diningSession: { branchId: { in: branchIds } } } : {};
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        isBlocked: true,
        blockedAt: true,
        createdAt: true,
        orders: {
          where: { deletedAt: null, ...inBranches },
          orderBy: { createdAt: 'desc' },
          take: DETAIL_LIMIT,
          select: {
            id: true,
            orderNumber: true,
            status: true,
            totalAmount: true,
            createdAt: true,
            diningSession: { select: { table: { select: { tableNumber: true } } } },
          },
        },
      },
    });
    if (!customer) notFound('Customer not found');
    const orderScope: Prisma.OrderWhereInput = { customerId, deletedAt: null, ...inBranches };
    const [sessions, complaints, ratings] = await Promise.all([
      // Visits include shared-table sessions where this guest ordered but someone else identified last.
      this.prisma.diningSession.findMany({
        where: {
          ...(branchIds ? { branchId: { in: branchIds } } : {}),
          OR: [{ customerId }, { orders: { some: { customerId, deletedAt: null } } }],
        },
        orderBy: { startedAt: 'desc' },
        take: DETAIL_LIMIT,
        select: {
          id: true,
          startedAt: true,
          endedAt: true,
          status: true,
          totalSpend: true,
          branch: { select: branchSelect },
          table: { select: { tableNumber: true } },
          bill: { select: { id: true, billNumber: true } },
        },
      }),
      this.prisma.complaint.findMany({
        where: { order: orderScope },
        orderBy: { createdAt: 'desc' },
        take: DETAIL_LIMIT,
        select: {
          id: true,
          category: true,
          description: true,
          status: true,
          createdAt: true,
          order: { select: { orderNumber: true } },
        },
      }),
      this.prisma.rating.findMany({
        where: { order: orderScope },
        orderBy: { createdAt: 'desc' },
        take: DETAIL_LIMIT,
        select: {
          id: true,
          rating: true,
          feedback: true,
          createdAt: true,
          order: { select: { orderNumber: true } },
        },
      }),
    ]);
    return { ...customer, sessions, complaints, ratings };
  }

  async updateCustomer(actor: StaffActor, customerId: string, dto: UpdateCustomerDto) {
    await this.requireManagedCustomer(actor, customerId);
    const current = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { phone: true, email: true },
    });
    if (!current) notFound('Customer not found');

    const data: Prisma.CustomerUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name || null;
    if (dto.phone !== undefined) data.phone = normalizePhone(dto.phone) ?? null;
    if (dto.email !== undefined) data.email = dto.email.trim().toLowerCase() || null;

    const phone = data.phone !== undefined ? data.phone as string | null : current.phone;
    const email = data.email !== undefined ? data.email as string | null : current.email;
    if (!phone || !email) {
      throw new BadRequestException({
        code: 'CUSTOMER_CONTACT_REQUIRED',
        message: 'A customer needs both a phone number and an email',
      });
    }
    const clashes: Prisma.CustomerWhereInput[] = [];
    if (data.phone) clashes.push({ phone: data.phone as string });
    if (data.email) clashes.push({ email: data.email as string });
    if (clashes.length) {
      const taken = await this.prisma.customer.findFirst({
        where: { id: { not: customerId }, OR: clashes },
        select: { id: true },
      });
      if (taken) {
        throw new ConflictException({
          code: 'CUSTOMER_IDENTITY_CONFLICT',
          message: 'Another customer already uses this phone or email',
        });
      }
    }

    const updated = await this.prisma.customer.update({
      where: { id: customerId },
      data,
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        isBlocked: true,
        blockedAt: true,
        createdAt: true,
      },
    });
    await this.audit.record({
      actorId: actor.sub,
      action: 'CUSTOMER_UPDATED',
      resourceType: 'Customer',
      resourceId: customerId,
      metadata: { fields: Object.keys(data) },
    });
    return updated;
  }

  async setCustomerBlocked(actor: StaffActor, customerId: string, blocked: boolean) {
    const customer = await this.requireManagedCustomer(actor, customerId);
    const updated = await this.prisma.customer.update({
      where: { id: customer.id },
      data: blocked
        ? { isBlocked: true, blockedAt: new Date(), blockedByUserId: actor.sub }
        : { isBlocked: false, blockedAt: null, blockedByUserId: null },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        isBlocked: true,
        blockedAt: true,
        createdAt: true,
      },
    });
    await this.audit.record({
      actorId: actor.sub,
      action: blocked ? 'CUSTOMER_BLOCKED' : 'CUSTOMER_UNBLOCKED',
      resourceType: 'Customer',
      resourceId: customer.id,
    });
    return updated;
  }

  async softDeleteCustomer(actor: StaffActor, customerId: string) {
    if (actor.role !== UserRole.ADMIN) {
      throw new ForbiddenException({
        code: 'FORBIDDEN',
        message: 'Only platform admins can delete customers',
      });
    }
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, phone: true, email: true },
    });
    if (!customer) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Customer not found' });
    }
    const deletedAt = new Date();
    const updated = await this.prisma.customer.update({
      where: { id: customer.id },
      data: {
        deletedAt,
        deletedByUserId: actor.sub,
        isBlocked: false,
        blockedAt: null,
        blockedByUserId: null,
        phone: customer.phone ? `deleted:${customer.id}:phone` : null,
        email: customer.email ? `deleted:${customer.id}:email` : null,
      },
      select: { id: true, deletedAt: true },
    });
    await this.audit.record({
      actorId: actor.sub,
      action: 'CUSTOMER_DELETED',
      resourceType: 'Customer',
      resourceId: customer.id,
    });
    return updated;
  }

  private async requireManagedCustomer(actor: StaffActor, customerId: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Customer not found' });
    }
    if (actor.role === UserRole.MANAGER) {
      const assignments = await this.prisma.staffAssignment.findMany({
        where: { userId: actor.sub },
        select: { branchId: true },
      });
      const branchIds = assignments.map((assignment) => assignment.branchId);
      if (!branchIds.length) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You can only manage customers who visited your branch',
        });
      }
      const visited = await this.prisma.diningSession.findFirst({
        where: {
          branchId: { in: branchIds },
          OR: [{ customerId }, { orders: { some: { customerId } } }],
        },
        select: { id: true },
      });
      if (!visited) {
        throw new ForbiddenException({
          code: 'FORBIDDEN',
          message: 'You can only manage customers who visited your branch',
        });
      }
    }
    return customer;
  }

  private page(query: AdminPageQueryDto) {
    return { page: query.page ?? 1, size: query.size ?? 25 };
  }

  private dateRange(query: AdminDateRangeQueryDto) {
    const now = new Date();
    const from = query.from ? new Date(query.from) : new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
    ));
    return { from, to: query.to ? new Date(query.to) : now };
  }

  private createdBetween(query: AdminDateRangeQueryDto) {
    if (!query.from && !query.to) return undefined;
    return {
      createdAt: {
        gte: query.from ? new Date(query.from) : undefined,
        lte: query.to ? new Date(query.to) : undefined,
      },
    };
  }

  private revenueByHour(orders: { totalAmount: Decimal; refundedAmount: Decimal; createdAt: Date }[]) {
    const hourly = new Map<number, Decimal>();
    for (const order of orders) {
      const hour = order.createdAt.getUTCHours();
      hourly.set(hour, (hourly.get(hour) ?? zero()).add(order.totalAmount.sub(order.refundedAmount)));
    }
    return Array.from({ length: 24 }, (_, hour) => ({
      hour,
      revenue: (hourly.get(hour) ?? zero()).toDecimalPlaces(2),
    }));
  }

  private branchScope(actor: StaffActor, requested?: string) {
    return resolveBranchScope(this.prisma, actor, requested);
  }
}
