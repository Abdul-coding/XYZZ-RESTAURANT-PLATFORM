import { ForbiddenException } from '@nestjs/common';
import { Decimal } from '@prisma/client-runtime-utils';
import { UserRole } from '../generated/prisma/client';
import { AdminReportsService, bucketKey, bucketKeys, durationStats } from './admin-reports.service';

describe('AdminReportsService', () => {
  const admin = { sub: 'admin-1', role: UserRole.ADMIN };
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };
  const range = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-03T23:59:59.999Z' };
  const waiter = { id: 'waiter-1', firstName: 'Asha', lastName: null };

  describe('helpers', () => {
    it('computes average and nearest-rank 90th percentile, ignoring negatives', () => {
      expect(durationStats([])).toEqual({ count: 0, averageSeconds: null, p90Seconds: null });
      const stats = durationStats([10, 20, 30, 40, 50, 60, 70, 80, 90, 100, -5]);
      expect(stats).toEqual({ count: 10, averageSeconds: 55, p90Seconds: 90 });
    });

    it('cuts buckets in the restaurant offset, with Monday weeks and calendar months', () => {
      // 20:00 UTC on 1 Dec is 01:30 on 2 Dec in India.
      const late = new Date('2026-12-01T20:00:00.000Z');
      expect(bucketKey(late, 'day')).toBe('2026-12-01');
      expect(bucketKey(late, 'day', 330)).toBe('2026-12-02');
      expect(bucketKey(new Date('2026-12-17T10:00:00.000Z'), 'week')).toBe('2026-12-14');
      expect(bucketKey(new Date('2026-12-17T10:00:00.000Z'), 'month')).toBe('2026-12-01');
    });

    it('lists every bucket in the range', () => {
      expect(bucketKeys(new Date(range.from), new Date(range.to), 'day')).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
      expect(bucketKeys(new Date('2026-10-15T00:00:00Z'), new Date('2026-12-02T00:00:00Z'), 'month'))
        .toEqual(['2026-10-01', '2026-11-01', '2026-12-01']);
    });
  });

  it('summarises sales per day, keeping cancelled orders out of revenue', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { status: 'COMPLETED', totalAmount: new Decimal(100), refundedAmount: new Decimal(20), taxAmount: new Decimal(5), createdAt: new Date('2026-12-01T10:00:00Z') },
      { status: 'COMPLETED', totalAmount: new Decimal(300), refundedAmount: new Decimal(0), taxAmount: new Decimal(15), createdAt: new Date('2026-12-03T10:00:00Z') },
      { status: 'CANCELLED', totalAmount: new Decimal(999), refundedAmount: new Decimal(0), taxAmount: new Decimal(0), createdAt: new Date('2026-12-03T11:00:00Z') },
    ]);
    const service = new AdminReportsService({ order: { findMany } } as never);

    const result = await service.salesSummary(admin, { ...range, branchId: 'branch-1' });

    expect(findMany.mock.calls[0][0].where).toMatchObject({
      deletedAt: null,
      diningSession: { branchId: { in: ['branch-1'] } },
    });
    expect(result.totals.gross.toString()).toBe('400');
    expect(result.totals.net.toString()).toBe('380');
    expect(result.totals.tax.toString()).toBe('20');
    expect(result.totals.orders).toBe(2);
    expect(result.totals.averageOrderValue.toString()).toBe('200');
    expect(result.totals.cancelledOrders).toBe(1);
    expect(result.buckets.map((bucket) => bucket.period)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03']);
    expect(result.buckets[1].orders).toBe(0);
    expect(result.buckets[2]).toMatchObject({ orders: 1, cancelledOrders: 1 });
  });

  it('refuses a manager asking for a branch they are not assigned to', async () => {
    const prisma = { staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) } };
    const service = new AdminReportsService(prisma as never);
    await expect(service.payments(manager, { branchId: 'branch-2' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('breaks payments down by channel, method, and collecting waiter', async () => {
    const findMany = jest.fn().mockResolvedValue([
      { channel: 'ONLINE', collectionMethod: null, totalAmount: new Decimal(150), collectorWaiter: null, order: { refundedAmount: new Decimal(50) } },
      { channel: 'PAY_AT_TABLE', collectionMethod: 'CASH', totalAmount: new Decimal(100), collectorWaiter: waiter, order: { refundedAmount: new Decimal(0) } },
      { channel: 'PAY_AT_TABLE', collectionMethod: 'CARD', totalAmount: new Decimal(100), collectorWaiter: waiter, order: { refundedAmount: new Decimal(0) } },
    ]);
    const prisma = {
      staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
      paymentIntent: { findMany },
    };
    const service = new AdminReportsService(prisma as never);

    const result = await service.payments(manager, range);

    expect(findMany.mock.calls[0][0].where.order.diningSession).toEqual({ branchId: { in: ['branch-1'] } });
    expect(result.totals.amount.toString()).toBe('350');
    expect(result.totals.net.toString()).toBe('300');
    expect(result.byChannel[0]).toMatchObject({ channel: 'PAY_AT_TABLE', count: 2, share: 57.1 });
    expect(result.byMethod.map((entry) => entry.method).sort()).toEqual(['CARD', 'CASH', 'ONLINE']);
    expect(result.byWaiter).toHaveLength(1);
    expect(result.byWaiter[0]).toMatchObject({ waiter, bills: 2 });
    expect(result.byWaiter[0].cash.toString()).toBe('100');
    expect(result.byWaiter[0].card.toString()).toBe('100');
  });

  it('reports refunds by staff and reason, and cancellations by reason from the audit log', async () => {
    const staff = { id: 'manager-9', firstName: 'Ravi', lastName: 'K', email: null, role: UserRole.MANAGER };
    const prisma = {
      refund: {
        findMany: jest.fn().mockResolvedValue([
          { amount: new Decimal(100), kind: 'FULL', reason: 'Wrong item served', refundedBy: waiter },
          { amount: new Decimal(30), kind: 'PARTIAL', reason: 'Long wait', refundedBy: waiter },
        ]),
      },
      order: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'o-1', totalAmount: new Decimal(50), cancelSource: 'STAFF' },
          { id: 'o-2', totalAmount: new Decimal(70), cancelSource: 'CUSTOMER' },
        ]),
      },
      auditLog: {
        findMany: jest.fn().mockResolvedValue([
          { resourceId: 'o-1', actorId: staff.id, metadata: { reason: 'Kitchen issue' } },
          { resourceId: 'o-2', actorId: null, metadata: {} },
        ]),
      },
      user: { findMany: jest.fn().mockResolvedValue([staff]) },
    };
    const service = new AdminReportsService(prisma as never);

    const result = await service.refunds(admin, range);

    expect(result.refunds).toMatchObject({ count: 2, full: 1, partial: 1 });
    expect(result.refunds.amount.toString()).toBe('130');
    expect(result.refunds.byStaff[0]).toMatchObject({ staff: waiter, count: 2 });
    expect(result.refunds.byReason.map((entry) => entry.reason)).toEqual(['Wrong item served', 'Long wait']);
    expect(result.cancellations.count).toBe(2);
    expect(result.cancellations.byReason.map((entry) => entry.reason).sort())
      .toEqual(['Cancelled by customer', 'Kitchen issue']);
    expect(result.cancellations.byStaff).toEqual([
      { staff: { id: staff.id, firstName: 'Ravi', lastName: 'K' }, count: 1, amount: new Decimal(50) },
    ]);
  });

  it('measures each service stage', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
    const prisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([
          {
            createdAt: at(5),
            preparingStartedAt: at(7),
            completedAt: at(30),
            paymentIntent: { channel: 'PAY_AT_TABLE', createdAt: at(0) },
            items: [{ readyAt: at(20), deliveredAt: at(25) }, { readyAt: at(22), deliveredAt: at(30) }],
          },
          {
            createdAt: at(0),
            preparingStartedAt: null,
            completedAt: null,
            paymentIntent: { channel: 'ONLINE', createdAt: at(0) },
            items: [{ readyAt: null, deliveredAt: null }],
          },
        ]),
      },
    };
    const service = new AdminReportsService(prisma as never);

    const result = await service.serviceTimes(admin, range);

    expect(result.orders).toBe(2);
    expect(result.billWait).toEqual({ count: 1, averageSeconds: 300, p90Seconds: 300 });
    expect(result.timeToStart.averageSeconds).toBe(120);
    expect(result.prep.averageSeconds).toBe(15 * 60);
    expect(result.delivery.averageSeconds).toBe(8 * 60);
    expect(result.total.averageSeconds).toBe(25 * 60);
  });

  it('scores each waiter on orders, bills, delivery, tips, and ratings', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));
    const prisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([
          { waiterId: 'waiter-1', status: 'COMPLETED', items: [{ readyAt: at(0), deliveredAt: at(4) }], ratings: [{ rating: 5 }] },
          { waiterId: 'waiter-1', status: 'PREPARING', items: [{ readyAt: null, deliveredAt: null }], ratings: [] },
        ]),
      },
      paymentIntent: {
        groupBy: jest.fn().mockResolvedValue([
          { collectorWaiterId: 'waiter-2', _count: { _all: 3 }, _sum: { totalAmount: new Decimal(900) } },
        ]),
      },
      tip: {
        groupBy: jest.fn().mockResolvedValue([{ waiterId: 'waiter-1', _count: { _all: 1 }, _sum: { amount: new Decimal(40) } }]),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([waiter, { id: 'waiter-2', firstName: 'Bina', lastName: null }]),
      },
    };
    const service = new AdminReportsService(prisma as never);

    const result = await service.staffPerformance(admin, range);

    expect(result.waiters).toHaveLength(2);
    expect(result.waiters[0]).toMatchObject({
      waiter,
      ordersAssigned: 2,
      ordersServed: 1,
      averageDeliverySeconds: 240,
      tips: 1,
      averageRating: 5,
    });
    expect(result.waiters[1]).toMatchObject({ billsCollected: 3, ordersServed: 0 });
    expect(result.waiters[1].amountCollected.toString()).toBe('900');
  });

  it('splits new and returning customers and ranks top spenders', async () => {
    const groupBy = jest.fn()
      .mockResolvedValueOnce([
        { customerId: 'c-1', _count: { _all: 3 } },
        { customerId: 'c-2', _count: { _all: 1 } },
      ])
      .mockResolvedValueOnce([
        { customerId: 'c-1', _min: { startedAt: new Date('2026-11-01T00:00:00Z') } },
        { customerId: 'c-2', _min: { startedAt: new Date('2026-12-02T00:00:00Z') } },
      ]);
    const prisma = {
      diningSession: { groupBy },
      order: {
        groupBy: jest.fn().mockResolvedValue([
          { customerId: 'c-1', _count: { _all: 3 }, _sum: { totalAmount: new Decimal(1500) } },
        ]),
      },
      customer: {
        findMany: jest.fn().mockResolvedValue([{ id: 'c-1', name: 'Meera', phone: '+919999999999', email: null }]),
      },
    };
    const service = new AdminReportsService(prisma as never);

    const result = await service.customers(admin, { ...range, limit: 5 });

    expect(result).toMatchObject({
      customers: 2,
      newCustomers: 1,
      returningCustomers: 1,
      visits: 4,
      visitsPerCustomer: 2,
    });
    expect(result.visitDistribution.find((entry) => entry.label === '1 visit')?.customers).toBe(1);
    expect(result.topCustomers[0]).toMatchObject({ customer: { name: 'Meera' }, orders: 3, visits: 3 });
    expect(prisma.order.groupBy.mock.calls[0][0].take).toBe(5);
  });

  it('builds the rating trend, complaint categories, and resolution time', async () => {
    const prisma = {
      rating: {
        findMany: jest.fn().mockResolvedValue([
          { rating: 5, createdAt: new Date('2026-12-01T10:00:00Z') },
          { rating: 3, createdAt: new Date('2026-12-01T12:00:00Z') },
          { rating: 4, createdAt: new Date('2026-12-03T12:00:00Z') },
        ]),
      },
      complaint: {
        findMany: jest.fn().mockResolvedValue([
          { category: 'Food quality', status: 'RESOLVED', createdAt: new Date('2026-12-01T10:00:00Z'), updatedAt: new Date('2026-12-01T11:00:00Z') },
          { category: 'Food quality', status: 'OPEN', createdAt: new Date('2026-12-02T10:00:00Z'), updatedAt: new Date('2026-12-02T10:00:00Z') },
          { category: 'Service', status: 'CLOSED', createdAt: new Date('2026-12-02T10:00:00Z'), updatedAt: new Date('2026-12-02T13:00:00Z') },
        ]),
      },
    };
    const service = new AdminReportsService(prisma as never);

    const result = await service.feedback(admin, range);

    expect(result.ratings.average).toBe(4);
    expect(result.ratings.trend).toEqual([
      { period: '2026-12-01', count: 2, average: 4 },
      { period: '2026-12-02', count: 0, average: null },
      { period: '2026-12-03', count: 1, average: 4 },
    ]);
    expect(result.ratings.distribution.find((entry) => entry.rating === 5)?.count).toBe(1);
    expect(result.complaints).toMatchObject({ count: 3, open: 1 });
    expect(result.complaints.categories[0]).toEqual({ category: 'Food quality', count: 2, open: 1, resolved: 1 });
    expect(result.complaints.resolution).toEqual({ count: 2, averageSeconds: 7200, p90Seconds: 10800 });
  });
});
