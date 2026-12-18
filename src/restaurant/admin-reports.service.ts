import { Injectable } from '@nestjs/common';
import {
  CancelSource, ComplaintStatus, OrderStatus, PaymentChannel, PaymentIntentStatus, Prisma, RefundStatus,
} from '../generated/prisma/client';
import { Decimal } from '@prisma/client-runtime-utils';
import { PrismaService } from '../database/prisma.service';
import {
  AdminDateRangeQueryDto, FeedbackReportQueryDto, ReportGrouping, ReportLimitQueryDto,
  ReportRangeQueryDto, SalesSummaryQueryDto,
} from './admin-dashboard.dto';
import {
  actorSelect, customerSelect, resolveBranchScope, StaffActor, withAuditActors,
} from './admin-scope';

const MINUTE_MS = 60 * 1000;
/** Upper bound on trend buckets, so a very long range with daily grouping stays small. */
const MAX_BUCKETS = 400;

const zero = () => new Decimal(0);
const money = (value: Decimal) => value.toDecimalPlaces(2);

type Actor = { id: string; firstName: string; lastName: string | null };

export type DurationStats = { count: number; averageSeconds: number | null; p90Seconds: number | null };

/** Average and 90th percentile (nearest rank) of durations in seconds. Negative values are ignored. */
export function durationStats(values: number[]): DurationStats {
  const sorted = values.filter((value) => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  if (!sorted.length) return { count: 0, averageSeconds: null, p90Seconds: null };
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const rank = Math.ceil(0.9 * sorted.length) - 1;
  return {
    count: sorted.length,
    averageSeconds: Math.round(total / sorted.length),
    p90Seconds: Math.round(sorted[rank]),
  };
}

const seconds = (from: Date | null | undefined, to: Date | null | undefined) =>
  (from && to ? (to.getTime() - from.getTime()) / 1000 : null);

function latest(dates: (Date | null)[]) {
  if (!dates.length || dates.some((date) => !date)) return null;
  return new Date(Math.max(...dates.map((date) => date!.getTime())));
}

/** Start of the day, Monday-based week, or month holding `date`, in the restaurant's offset, as YYYY-MM-DD. */
export function bucketKey(date: Date, grouping: ReportGrouping, tzOffset = 0) {
  const local = new Date(date.getTime() + tzOffset * MINUTE_MS);
  const start = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()));
  if (grouping === 'week') start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
  if (grouping === 'month') start.setUTCDate(1);
  return start.toISOString().slice(0, 10);
}

/** Every bucket key from `from` to `to`, so periods with no activity still show as zero. */
export function bucketKeys(from: Date, to: Date, grouping: ReportGrouping, tzOffset = 0) {
  const keys: string[] = [];
  const last = bucketKey(to, grouping, tzOffset);
  const cursor = new Date(`${bucketKey(from, grouping, tzOffset)}T00:00:00.000Z`);
  while (keys.length < MAX_BUCKETS) {
    const key = cursor.toISOString().slice(0, 10);
    if (key > last) break;
    keys.push(key);
    if (grouping === 'day') cursor.setUTCDate(cursor.getUTCDate() + 1);
    else if (grouping === 'week') cursor.setUTCDate(cursor.getUTCDate() + 7);
    else cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return keys;
}

function share(part: Decimal, total: Decimal) {
  return total.isZero() ? 0 : Number(part.div(total).mul(100).toFixed(1));
}

type SalesBucket = { gross: Decimal; refunds: Decimal; tax: Decimal; orders: number; cancelledOrders: number };

const emptySales = (): SalesBucket => ({ gross: zero(), refunds: zero(), tax: zero(), orders: 0, cancelledOrders: 0 });

function salesFigures(bucket: SalesBucket) {
  return {
    gross: money(bucket.gross),
    refunds: money(bucket.refunds),
    net: money(bucket.gross.sub(bucket.refunds)),
    tax: money(bucket.tax),
    orders: bucket.orders,
    averageOrderValue: bucket.orders ? money(bucket.gross.div(bucket.orders)) : zero(),
    cancelledOrders: bucket.cancelledOrders,
  };
}

/**
 * Report builders for the admin Reports screen. Every report honours the same branch scope as
 * the other admin endpoints: admins see every branch unless they pick one, managers only see
 * branches they are assigned to.
 */
@Injectable()
export class AdminReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Gross, refunds, net, tax, order count, and AOV per day, week, or month. Cancelled orders are counted apart. */
  async salesSummary(actor: StaffActor, query: SalesSummaryQueryDto) {
    const { range, orderScope } = await this.scope(actor, query);
    const grouping = query.groupBy ?? 'day';
    const tzOffset = query.tzOffset ?? 0;
    const orders = await this.prisma.order.findMany({
      where: { ...orderScope, createdAt: { gte: range.from, lte: range.to } },
      select: { status: true, totalAmount: true, refundedAmount: true, taxAmount: true, createdAt: true },
    });
    const keys = bucketKeys(range.from, range.to, grouping, tzOffset);
    const buckets = new Map(keys.map((key) => [key, emptySales()]));
    const totals = emptySales();
    for (const order of orders) {
      const bucket = buckets.get(bucketKey(order.createdAt, grouping, tzOffset));
      for (const target of bucket ? [totals, bucket] : [totals]) {
        if (order.status === OrderStatus.CANCELLED) {
          target.cancelledOrders += 1;
          continue;
        }
        target.gross = target.gross.add(order.totalAmount);
        target.refunds = target.refunds.add(order.refundedAmount);
        target.tax = target.tax.add(order.taxAmount);
        target.orders += 1;
      }
    }
    return {
      range,
      groupBy: grouping,
      tzOffset,
      totals: salesFigures(totals),
      buckets: keys.map((period) => ({ period, ...salesFigures(buckets.get(period)!) })),
    };
  }

  /** Collected bills by channel and collection method, and cash, card, and UPI collected per waiter. */
  async payments(actor: StaffActor, query: ReportRangeQueryDto) {
    const { range, orderScope } = await this.scope(actor, query);
    const intents = await this.prisma.paymentIntent.findMany({
      where: {
        status: PaymentIntentStatus.PAYMENT_SUCCESS,
        orderId: { not: null },
        order: { ...orderScope, createdAt: { gte: range.from, lte: range.to } },
      },
      select: {
        channel: true,
        collectionMethod: true,
        totalAmount: true,
        collectorWaiter: { select: actorSelect },
        order: { select: { refundedAmount: true } },
      },
    });

    let amount = zero();
    let refunded = zero();
    const byChannel = new Map<string, { count: number; amount: Decimal }>();
    const byMethod = new Map<string, { count: number; amount: Decimal }>();
    const byWaiter = new Map<string, {
      waiter: Actor; bills: number; cash: Decimal; card: Decimal; upi: Decimal; total: Decimal;
    }>();
    const add = (map: Map<string, { count: number; amount: Decimal }>, key: string, value: Decimal) => {
      const entry = map.get(key) ?? { count: 0, amount: zero() };
      map.set(key, { count: entry.count + 1, amount: entry.amount.add(value) });
    };

    for (const intent of intents) {
      amount = amount.add(intent.totalAmount);
      refunded = refunded.add(intent.order?.refundedAmount ?? zero());
      add(byChannel, intent.channel, intent.totalAmount);
      // Online payments have no collection method: they are paid through the gateway.
      add(byMethod, intent.collectionMethod ?? 'ONLINE', intent.totalAmount);
      if (intent.collectorWaiter) {
        const row = byWaiter.get(intent.collectorWaiter.id) ?? {
          waiter: intent.collectorWaiter, bills: 0, cash: zero(), card: zero(), upi: zero(), total: zero(),
        };
        row.bills += 1;
        row.total = row.total.add(intent.totalAmount);
        if (intent.collectionMethod === 'CASH') row.cash = row.cash.add(intent.totalAmount);
        if (intent.collectionMethod === 'CARD') row.card = row.card.add(intent.totalAmount);
        if (intent.collectionMethod === 'UPI') row.upi = row.upi.add(intent.totalAmount);
        byWaiter.set(intent.collectorWaiter.id, row);
      }
    }

    const breakdown = (map: Map<string, { count: number; amount: Decimal }>) =>
      [...map.entries()]
        .map(([key, entry]) => ({ key, count: entry.count, amount: money(entry.amount), share: share(entry.amount, amount) }))
        .sort((a, b) => b.amount.comparedTo(a.amount));

    return {
      range,
      totals: { count: intents.length, amount: money(amount), refunded: money(refunded), net: money(amount.sub(refunded)) },
      byChannel: breakdown(byChannel).map(({ key, ...entry }) => ({ channel: key, ...entry })),
      byMethod: breakdown(byMethod).map(({ key, ...entry }) => ({ method: key, ...entry })),
      byWaiter: [...byWaiter.values()]
        .sort((a, b) => b.total.comparedTo(a.total))
        .map((row) => ({
          waiter: row.waiter,
          bills: row.bills,
          cash: money(row.cash),
          card: money(row.card),
          upi: money(row.upi),
          total: money(row.total),
        })),
    };
  }

  /**
   * Refunds (by refund date, from the refund ledger) and cancellations (by cancel date). Refund
   * reasons come from the ledger; cancellation reasons from the cancel audit log.
   */
  async refunds(actor: StaffActor, query: ReportRangeQueryDto) {
    const { range, orderScope } = await this.scope(actor, query);
    const [refunds, cancelled] = await Promise.all([
      this.prisma.refund.findMany({
        where: { createdAt: { gte: range.from, lte: range.to }, order: orderScope },
        select: { amount: true, kind: true, reason: true, refundedBy: { select: actorSelect } },
      }),
      this.prisma.order.findMany({
        where: { ...orderScope, status: OrderStatus.CANCELLED, cancelledAt: { gte: range.from, lte: range.to } },
        select: { id: true, totalAmount: true, cancelSource: true },
      }),
    ]);
    const logs = cancelled.length
      ? await withAuditActors(this.prisma, await this.prisma.auditLog.findMany({
          where: { action: 'ORDER_CANCELLED', resourceType: 'Order', resourceId: { in: cancelled.map((order) => order.id) } },
          orderBy: { createdAt: 'desc' },
          select: { resourceId: true, actorId: true, metadata: true },
        }))
      : [];
    const logByOrder = new Map<string, (typeof logs)[number]>();
    for (const log of logs) if (!logByOrder.has(log.resourceId)) logByOrder.set(log.resourceId, log);

    type Tally<T> = T & { count: number; amount: Decimal };
    const tally = <T extends object>(map: Map<string, Tally<T>>, key: string, value: Decimal, extra: T) => {
      const entry = map.get(key) ?? { ...extra, count: 0, amount: zero() };
      entry.count += 1;
      entry.amount = entry.amount.add(value);
      map.set(key, entry);
    };
    const rows = <T extends object>(map: Map<string, Tally<T>>) =>
      [...map.values()]
        .sort((a, b) => b.count - a.count || b.amount.comparedTo(a.amount))
        .map((entry) => ({ ...entry, amount: money(entry.amount) }));
    type Staff = { staff: Actor | null };

    let refundAmount = zero();
    let full = 0;
    const refundsByStaff = new Map<string, Tally<Staff>>();
    const refundsByReason = new Map<string, Tally<{ reason: string }>>();
    for (const refund of refunds) {
      refundAmount = refundAmount.add(refund.amount);
      if (refund.kind === RefundStatus.FULL) full += 1;
      tally(refundsByStaff, refund.refundedBy?.id ?? 'unknown', refund.amount, { staff: refund.refundedBy ?? null });
      const reason = refund.reason || 'No reason recorded';
      tally(refundsByReason, reason, refund.amount, { reason });
    }

    let cancelledAmount = zero();
    const bySource = new Map<string, Tally<{ source: CancelSource }>>();
    const byReason = new Map<string, Tally<{ reason: string }>>();
    const cancelsByStaff = new Map<string, Tally<Staff>>();
    for (const order of cancelled) {
      cancelledAmount = cancelledAmount.add(order.totalAmount);
      const source = order.cancelSource ?? CancelSource.STAFF;
      tally(bySource, source, order.totalAmount, { source });
      const log = logByOrder.get(order.id);
      const metadata = (log?.metadata ?? {}) as { reason?: unknown };
      const reason = typeof metadata.reason === 'string' && metadata.reason
        ? metadata.reason
        : source === CancelSource.CUSTOMER ? 'Cancelled by customer' : 'No reason recorded';
      tally(byReason, reason, order.totalAmount, { reason });
      if (source === CancelSource.STAFF) {
        const staff = log?.actor ? { id: log.actor.id, firstName: log.actor.firstName, lastName: log.actor.lastName } : null;
        tally(cancelsByStaff, staff?.id ?? 'unknown', order.totalAmount, { staff });
      }
    }

    return {
      range,
      refunds: {
        count: refunds.length,
        amount: money(refundAmount),
        full,
        partial: refunds.length - full,
        byReason: rows(refundsByReason),
        byStaff: rows(refundsByStaff),
      },
      cancellations: {
        count: cancelled.length,
        amount: money(cancelledAmount),
        bySource: rows(bySource),
        byReason: rows(byReason),
        byStaff: rows(cancelsByStaff),
      },
    };
  }

  /**
   * Service stages for orders placed in the range, in seconds:
   * bill wait (table bill raised until a waiter collects it), time to start (order until the
   * kitchen starts), prep (start until the last item is ready), delivery (last item ready until
   * the last item is delivered), and total (order until completed).
   */
  async serviceTimes(actor: StaffActor, query: ReportRangeQueryDto) {
    const { range, orderScope } = await this.scope(actor, query);
    const orders = await this.prisma.order.findMany({
      where: { ...orderScope, status: { not: OrderStatus.CANCELLED }, createdAt: { gte: range.from, lte: range.to } },
      select: {
        createdAt: true,
        preparingStartedAt: true,
        completedAt: true,
        paymentIntent: { select: { channel: true, createdAt: true } },
        items: { select: { readyAt: true, deliveredAt: true } },
      },
    });
    const stages = { billWait: [] as number[], timeToStart: [] as number[], prep: [] as number[], delivery: [] as number[], total: [] as number[] };
    const push = (list: number[], value: number | null) => { if (value !== null) list.push(value); };
    for (const order of orders) {
      if (order.paymentIntent && order.paymentIntent.channel !== PaymentChannel.ONLINE) {
        push(stages.billWait, seconds(order.paymentIntent.createdAt, order.createdAt));
      }
      push(stages.timeToStart, seconds(order.createdAt, order.preparingStartedAt));
      const ready = latest(order.items.map((item) => item.readyAt));
      const delivered = latest(order.items.map((item) => item.deliveredAt));
      push(stages.prep, seconds(order.preparingStartedAt, ready));
      push(stages.delivery, seconds(ready, delivered));
      push(stages.total, seconds(order.createdAt, order.completedAt));
    }
    return {
      range,
      orders: orders.length,
      billWait: durationStats(stages.billWait),
      timeToStart: durationStats(stages.timeToStart),
      prep: durationStats(stages.prep),
      delivery: durationStats(stages.delivery),
      total: durationStats(stages.total),
    };
  }

  /** Per waiter: orders assigned and served, bills collected, delivery time, tips, and ratings. */
  async staffPerformance(actor: StaffActor, query: ReportRangeQueryDto) {
    const { range, orderScope } = await this.scope(actor, query);
    const inRange = { ...orderScope, createdAt: { gte: range.from, lte: range.to } };
    const [orders, bills, tips] = await Promise.all([
      this.prisma.order.findMany({
        where: { ...inRange, waiterId: { not: null }, status: { not: OrderStatus.CANCELLED } },
        select: {
          waiterId: true,
          status: true,
          items: { select: { readyAt: true, deliveredAt: true } },
          ratings: { select: { rating: true } },
        },
      }),
      this.prisma.paymentIntent.groupBy({
        by: ['collectorWaiterId'],
        where: { status: PaymentIntentStatus.PAYMENT_SUCCESS, collectorWaiterId: { not: null }, order: inRange },
        _count: { _all: true },
        _sum: { totalAmount: true },
      }),
      this.prisma.tip.groupBy({
        by: ['waiterId'],
        where: { order: inRange },
        _count: { _all: true },
        _sum: { amount: true },
      }),
    ]);

    type Row = { assigned: number; served: number; delivery: number[]; ratings: number[] };
    const perWaiter = new Map<string, Row>();
    const row = (id: string) => {
      const entry = perWaiter.get(id) ?? { assigned: 0, served: 0, delivery: [], ratings: [] };
      perWaiter.set(id, entry);
      return entry;
    };
    for (const order of orders) {
      const entry = row(order.waiterId!);
      entry.assigned += 1;
      if (order.status === OrderStatus.COMPLETED) entry.served += 1;
      const delivery = seconds(latest(order.items.map((item) => item.readyAt)), latest(order.items.map((item) => item.deliveredAt)));
      if (delivery !== null) entry.delivery.push(delivery);
      entry.ratings.push(...order.ratings.map((rating) => rating.rating));
    }
    const billsBy = new Map(bills.map((bill) => [bill.collectorWaiterId!, bill]));
    const tipsBy = new Map(tips.map((tip) => [tip.waiterId, tip]));
    for (const id of [...billsBy.keys(), ...tipsBy.keys()]) row(id);

    const ids = [...perWaiter.keys()];
    const users = ids.length
      ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: actorSelect })
      : [];
    const userBy = new Map(users.map((user) => [user.id, user]));

    return {
      range,
      waiters: ids
        .map((id) => {
          const entry = perWaiter.get(id)!;
          const bill = billsBy.get(id);
          const tip = tipsBy.get(id);
          const delivery = durationStats(entry.delivery);
          return {
            waiter: userBy.get(id) ?? { id, firstName: 'Unknown', lastName: null },
            ordersAssigned: entry.assigned,
            ordersServed: entry.served,
            billsCollected: bill?._count._all ?? 0,
            amountCollected: money(bill?._sum.totalAmount ?? zero()),
            averageDeliverySeconds: delivery.averageSeconds,
            tips: tip?._count._all ?? 0,
            tipAmount: money(tip?._sum.amount ?? zero()),
            ratings: entry.ratings.length,
            averageRating: entry.ratings.length
              ? Number((entry.ratings.reduce((sum, value) => sum + value, 0) / entry.ratings.length).toFixed(2))
              : null,
          };
        })
        .sort((a, b) => b.ordersServed - a.ordersServed || b.ordersAssigned - a.ordersAssigned),
    };
  }

  /**
   * Customers who visited in the range. A customer is new when their first visit to the scoped
   * branches falls inside the range, and returning otherwise.
   */
  async customers(actor: StaffActor, query: ReportLimitQueryDto) {
    const { range, branchIds, orderScope } = await this.scope(actor, query);
    const sessionScope: Prisma.DiningSessionWhereInput = branchIds ? { branchId: { in: branchIds } } : {};
    const visits = await this.prisma.diningSession.groupBy({
      by: ['customerId'],
      where: {
        ...sessionScope,
        customerId: { not: null },
        customer: { deletedAt: null },
        startedAt: { gte: range.from, lte: range.to },
      },
      _count: { _all: true },
    });
    const customerIds = visits.map((visit) => visit.customerId!);
    const [firstVisits, top] = await Promise.all([
      customerIds.length
        ? this.prisma.diningSession.groupBy({
            by: ['customerId'],
            where: { ...sessionScope, customerId: { in: customerIds } },
            _min: { startedAt: true },
          })
        : Promise.resolve([]),
      this.prisma.order.groupBy({
        by: ['customerId'],
        where: {
          ...orderScope,
          status: { not: OrderStatus.CANCELLED },
          createdAt: { gte: range.from, lte: range.to },
          customerId: { not: null },
          customer: { deletedAt: null },
        },
        _sum: { totalAmount: true },
        _count: { _all: true },
        orderBy: { _sum: { totalAmount: 'desc' } },
        take: query.limit ?? 10,
      }),
    ]);
    const newCustomers = firstVisits.filter((visit) => visit._min.startedAt && visit._min.startedAt >= range.from).length;
    const totalVisits = visits.reduce((sum, visit) => sum + visit._count._all, 0);
    const visitsBy = new Map(visits.map((visit) => [visit.customerId!, visit._count._all]));
    const distribution = [
      { label: '1 visit', min: 1, max: 1 },
      { label: '2 visits', min: 2, max: 2 },
      { label: '3–5 visits', min: 3, max: 5 },
      { label: '6+ visits', min: 6, max: Infinity },
    ].map(({ label, min, max }) => ({
      label,
      customers: visits.filter((visit) => visit._count._all >= min && visit._count._all <= max).length,
    }));

    const topIds = top.map((entry) => entry.customerId!);
    const people = topIds.length
      ? await this.prisma.customer.findMany({ where: { id: { in: topIds } }, select: customerSelect })
      : [];
    const personBy = new Map(people.map((person) => [person.id, person]));

    return {
      range,
      customers: visits.length,
      newCustomers,
      returningCustomers: visits.length - newCustomers,
      visits: totalVisits,
      visitsPerCustomer: visits.length ? Number((totalVisits / visits.length).toFixed(2)) : 0,
      visitDistribution: distribution,
      topCustomers: top.map((entry) => ({
        customer: personBy.get(entry.customerId!) ?? { id: entry.customerId!, name: null, phone: null, email: null },
        orders: entry._count._all,
        spend: money(entry._sum.totalAmount ?? zero()),
        visits: visitsBy.get(entry.customerId!) ?? 0,
      })),
    };
  }

  /**
   * Rating trend, rating distribution, complaint categories, and resolution time. Complaints have
   * no resolved-at column, so resolution time is measured to the last update of complaints that
   * are now resolved or closed.
   */
  async feedback(actor: StaffActor, query: FeedbackReportQueryDto) {
    const { range, branchIds } = await this.scope(actor, query);
    const grouping = query.groupBy ?? 'day';
    const tzOffset = query.tzOffset ?? 0;
    const inBranches = branchIds ? { order: { diningSession: { branchId: { in: branchIds } } } } : {};
    const createdAt = { gte: range.from, lte: range.to };
    const [ratings, complaints] = await Promise.all([
      this.prisma.rating.findMany({ where: { createdAt, ...inBranches }, select: { rating: true, createdAt: true } }),
      this.prisma.complaint.findMany({
        where: { createdAt, ...inBranches },
        select: { category: true, status: true, createdAt: true, updatedAt: true },
      }),
    ]);

    const keys = bucketKeys(range.from, range.to, grouping, tzOffset);
    const trend = new Map(keys.map((key) => [key, { sum: 0, count: 0 }]));
    const distribution = new Map([1, 2, 3, 4, 5].map((stars) => [stars, 0]));
    let ratingSum = 0;
    for (const rating of ratings) {
      ratingSum += rating.rating;
      distribution.set(rating.rating, (distribution.get(rating.rating) ?? 0) + 1);
      const bucket = trend.get(bucketKey(rating.createdAt, grouping, tzOffset));
      if (bucket) {
        bucket.sum += rating.rating;
        bucket.count += 1;
      }
    }

    const resolvedStatuses: ComplaintStatus[] = [ComplaintStatus.RESOLVED, ComplaintStatus.CLOSED];
    const categories = new Map<string, { category: string; count: number; open: number; resolved: number }>();
    const resolution: number[] = [];
    for (const complaint of complaints) {
      const entry = categories.get(complaint.category) ?? { category: complaint.category, count: 0, open: 0, resolved: 0 };
      entry.count += 1;
      if (resolvedStatuses.includes(complaint.status)) {
        entry.resolved += 1;
        resolution.push((complaint.updatedAt.getTime() - complaint.createdAt.getTime()) / 1000);
      } else {
        entry.open += 1;
      }
      categories.set(complaint.category, entry);
    }

    return {
      range,
      groupBy: grouping,
      tzOffset,
      ratings: {
        count: ratings.length,
        average: ratings.length ? Number((ratingSum / ratings.length).toFixed(2)) : null,
        distribution: [...distribution.entries()].map(([rating, count]) => ({ rating, count })),
        trend: keys.map((period) => {
          const bucket = trend.get(period)!;
          return { period, count: bucket.count, average: bucket.count ? Number((bucket.sum / bucket.count).toFixed(2)) : null };
        }),
      },
      complaints: {
        count: complaints.length,
        open: complaints.length - resolution.length,
        categories: [...categories.values()].sort((a, b) => b.count - a.count),
        resolution: durationStats(resolution),
      },
    };
  }

  private async scope(actor: StaffActor, query: ReportRangeQueryDto | AdminDateRangeQueryDto) {
    const branchIds = await resolveBranchScope(this.prisma, actor, query.branchId);
    const orderScope: Prisma.OrderWhereInput = {
      deletedAt: null,
      ...(branchIds ? { diningSession: { branchId: { in: branchIds } } } : {}),
    };
    return { range: this.dateRange(query), branchIds, orderScope };
  }

  /** Same default as the other reports: from today's start (UTC) until now. */
  private dateRange(query: AdminDateRangeQueryDto) {
    const now = new Date();
    const from = query.from ? new Date(query.from) : new Date(Date.UTC(
      now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(),
    ));
    return { from, to: query.to ? new Date(query.to) : now };
  }
}
