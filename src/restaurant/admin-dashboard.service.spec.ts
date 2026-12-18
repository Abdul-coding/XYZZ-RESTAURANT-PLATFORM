import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Decimal } from '@prisma/client-runtime-utils';
import { PaymentIntentStatus, UserRole } from '../generated/prisma/client';
import { AdminDashboardService } from './admin-dashboard.service';

describe('AdminDashboardService', () => {
  const admin = { sub: 'admin-1', role: UserRole.ADMIN };
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };

  it('returns overview totals, net revenue, hourly revenue, and payment channels', async () => {
    const prisma = {
      order: {
        findMany: jest.fn().mockResolvedValue([
          {
            totalAmount: new Decimal(100),
            refundedAmount: new Decimal(30),
            createdAt: new Date('2026-10-17T06:15:00.000Z'),
          },
          {
            totalAmount: new Decimal(200),
            refundedAmount: new Decimal(0),
            createdAt: new Date('2026-10-17T06:30:00.000Z'),
          },
        ]),
      },
      complaint: { count: jest.fn().mockResolvedValue(2) },
      rating: {
        aggregate: jest.fn().mockResolvedValue({ _avg: { rating: 4.5 }, _count: 4 }),
      },
      paymentIntent: {
        groupBy: jest.fn().mockResolvedValue([
          {
            channel: 'ONLINE',
            _count: { _all: 2 },
            _sum: { totalAmount: new Decimal(300) },
          },
        ]),
      },
    };
    const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

    const result = await service.overview(admin, {
      branchId: 'branch-1',
      from: '2026-10-17T00:00:00.000Z',
      to: '2026-10-17T23:59:59.999Z',
    });

    expect(result.orders).toBe(2);
    expect(result.revenue.gross.toString()).toBe('300');
    expect(result.revenue.refunded.toString()).toBe('30');
    expect(result.revenue.net.toString()).toBe('270');
    expect(result.averageOrderValue.toString()).toBe('150');
    expect(result.openComplaints).toBe(2);
    expect(result.averageRating).toBe(4.5);
    expect(result.revenueByHour[6].revenue.toString()).toBe('270');
    expect(result.paymentChannels[0]).toMatchObject({ channel: 'ONLINE', count: 2 });
  });

  it('lists pending bills for the selected branch', async () => {
    const prisma = {
      paymentIntent: {
        count: jest.fn().mockResolvedValue(1),
        findMany: jest.fn().mockResolvedValue([{ id: 'bill-1' }]),
      },
    };
    const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

    const result = await service.bills(admin, { branchId: 'branch-1' });

    expect(result).toEqual({ items: [{ id: 'bill-1' }], page: 1, size: 25, total: 1 });
    expect(prisma.paymentIntent.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: PaymentIntentStatus.PAYMENT_PENDING,
        diningSession: { branchId: { in: ['branch-1'] } },
      }),
    }));
  });

  it('rejects a manager requesting another branch', async () => {
    const prisma = {
      staffAssignment: {
        findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]),
      },
      complaint: { count: jest.fn(), findMany: jest.fn() },
    };
    const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

    await expect(service.complaints(manager, { branchId: 'branch-2' }))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.complaint.findMany).not.toHaveBeenCalled();
  });

  describe('listCustomers', () => {
    it('lists customers newest first with visit stats', async () => {
      const prisma = {
        customer: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([
            {
              id: 'cust-1',
              name: 'Alex',
              phone: '+919876543210',
              email: 'alex@xyzz.com',
              isBlocked: false,
              createdAt: new Date('2026-11-28T10:00:00.000Z'),
              sessions: [
                { id: 'session-1', startedAt: new Date('2026-11-28T09:00:00.000Z') },
                { id: 'session-2', startedAt: new Date('2026-11-27T09:00:00.000Z') },
              ],
              orders: [
                {
                  status: 'COMPLETED',
                  totalAmount: new Decimal(500),
                  _count: { complaints: 1 },
                  diningSession: { id: 'session-1', startedAt: new Date('2026-11-28T09:00:00.000Z') },
                },
                {
                  status: 'CANCELLED',
                  totalAmount: new Decimal(100),
                  _count: { complaints: 0 },
                  diningSession: { id: 'session-2', startedAt: new Date('2026-11-27T09:00:00.000Z') },
                },
              ],
            },
          ]),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.listCustomers(admin, { page: 1, size: 25 });

      expect(result).toEqual({
        items: [{
          id: 'cust-1',
          name: 'Alex',
          phone: '+919876543210',
          email: 'alex@xyzz.com',
          isBlocked: false,
          createdAt: new Date('2026-11-28T10:00:00.000Z'),
          visits: 2,
          orders: 2,
          lifetimeSpend: '500',
          lastVisit: new Date('2026-11-28T09:00:00.000Z'),
          complaints: 1,
        }],
        page: 1,
        size: 25,
        total: 1,
      });
      expect(prisma.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ deletedAt: null }),
        orderBy: { createdAt: 'desc' },
      }));
    });

    it('applies a partial search across name, phone, and email', async () => {
      const prisma = {
        customer: {
          count: jest.fn().mockResolvedValue(0),
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await service.listCustomers(admin, { search: 'alex' });

      expect(prisma.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { name: { contains: 'alex', mode: 'insensitive' } },
            { phone: { contains: 'alex', mode: 'insensitive' } },
            { email: { contains: 'alex', mode: 'insensitive' } },
          ],
        }),
      }));
    });

    it('counts a guest who only ordered at a table someone else identified at', async () => {
      const shared = { id: 'shared-session', startedAt: new Date('2026-12-17T19:00:00.000Z') };
      const prisma = {
        customer: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([{
            id: 'cust-2',
            name: 'Ashutosh',
            phone: '+919935712665',
            email: null,
            isBlocked: false,
            createdAt: new Date('2026-12-17T19:03:00.000Z'),
            sessions: [],
            orders: [
              { status: 'COMPLETED', totalAmount: new Decimal(200), _count: { complaints: 0 }, diningSession: shared },
              { status: 'COMPLETED', totalAmount: new Decimal(50), _count: { complaints: 0 }, diningSession: shared },
            ],
          }]),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.listCustomers(admin, {});

      expect(result.items[0]).toMatchObject({
        visits: 1,
        orders: 2,
        lifetimeSpend: '250',
        lastVisit: shared.startedAt,
      });
    });

    it('scopes a manager to customers who visited their branch', async () => {
      const prisma = {
        staffAssignment: {
          findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]),
        },
        customer: {
          count: jest.fn().mockResolvedValue(0),
          findMany: jest.fn().mockResolvedValue([]),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await service.listCustomers(manager, {});

      expect(prisma.customer.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          AND: [{
            OR: [
              { sessions: { some: { branchId: { in: ['branch-1'] } } } },
              { orders: { some: { diningSession: { branchId: { in: ['branch-1'] } } } } },
            ],
          }],
        }),
        include: expect.objectContaining({
          sessions: expect.objectContaining({
            where: { branchId: { in: ['branch-1'] } },
          }),
          orders: expect.objectContaining({
            where: { diningSession: { branchId: { in: ['branch-1'] } } },
          }),
        }),
      }));
    });

    it('rejects a manager requesting another branch', async () => {
      const prisma = {
        staffAssignment: {
          findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]),
        },
        customer: { count: jest.fn(), findMany: jest.fn() },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await expect(service.listCustomers(manager, { branchId: 'branch-2' }))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.customer.findMany).not.toHaveBeenCalled();
    });
  });

  describe('setCustomerBlocked / softDeleteCustomer', () => {
    it('blocks a customer as admin', async () => {
      const audit = { record: jest.fn() };
      const prisma = {
        customer: {
          findFirst: jest.fn().mockResolvedValue({ id: 'cust-1' }),
          update: jest.fn().mockResolvedValue({
            id: 'cust-1', name: 'Alex', phone: '+91', email: null, isBlocked: true,
            blockedAt: new Date('2026-11-29T00:00:00.000Z'), createdAt: new Date(),
          }),
        },
      };
      const service = new AdminDashboardService(prisma as never, audit as never);

      const result = await service.setCustomerBlocked(admin, 'cust-1', true);

      expect(result.isBlocked).toBe(true);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'CUSTOMER_BLOCKED',
        resourceId: 'cust-1',
      }));
    });

    it('rejects a manager blocking a customer who never visited their branch', async () => {
      const prisma = {
        customer: { findFirst: jest.fn().mockResolvedValue({ id: 'cust-1' }), update: jest.fn() },
        staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
        diningSession: { findFirst: jest.fn().mockResolvedValue(null) },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await expect(service.setCustomerBlocked(manager, 'cust-1', true))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('soft-deletes a customer as admin and frees identity fields', async () => {
      const audit = { record: jest.fn() };
      const prisma = {
        customer: {
          findFirst: jest.fn().mockResolvedValue({
            id: 'cust-1', phone: '+919876543210', email: 'alex@xyzz.com',
          }),
          update: jest.fn().mockResolvedValue({
            id: 'cust-1', deletedAt: new Date('2026-11-29T00:00:00.000Z'),
          }),
        },
      };
      const service = new AdminDashboardService(prisma as never, audit as never);

      await service.softDeleteCustomer(admin, 'cust-1');

      expect(prisma.customer.update).toHaveBeenCalledWith(expect.objectContaining({
        data: expect.objectContaining({
          phone: 'deleted:cust-1:phone',
          email: 'deleted:cust-1:email',
          deletedByUserId: 'admin-1',
        }),
      }));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'CUSTOMER_DELETED' }));
    });

    it('rejects manager soft-delete', async () => {
      const prisma = { customer: { findFirst: jest.fn(), update: jest.fn() } };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await expect(service.softDeleteCustomer(manager, 'cust-1'))
        .rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.customer.findFirst).not.toHaveBeenCalled();
    });

    it('returns not found when soft-deleting a missing customer', async () => {
      const prisma = {
        customer: { findFirst: jest.fn().mockResolvedValue(null), update: jest.fn() },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await expect(service.softDeleteCustomer(admin, 'missing'))
        .rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('overview comparison', () => {
    it('returns last week as previousRange and previousRevenueByHour', async () => {
      const current = [{ totalAmount: new Decimal(100), refundedAmount: new Decimal(0), createdAt: new Date('2026-10-17T06:00:00.000Z') }];
      const previous = [{ totalAmount: new Decimal(40), refundedAmount: new Decimal(0), createdAt: new Date('2026-10-10T09:00:00.000Z') }];
      const prisma = {
        order: { findMany: jest.fn().mockResolvedValueOnce(current).mockResolvedValueOnce(previous) },
        complaint: { count: jest.fn().mockResolvedValue(0) },
        rating: { aggregate: jest.fn().mockResolvedValue({ _avg: { rating: null }, _count: 0 }) },
        paymentIntent: { groupBy: jest.fn().mockResolvedValue([]) },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.overview(admin, {
        from: '2026-10-17T00:00:00.000Z',
        to: '2026-10-17T23:59:59.999Z',
      });

      expect(result.previousRange.from.toISOString()).toBe('2026-10-10T00:00:00.000Z');
      expect(result.previousRange.to.toISOString()).toBe('2026-10-10T23:59:59.999Z');
      expect(result.revenueByHour[6].revenue.toString()).toBe('100');
      expect(result.previousRevenueByHour[9].revenue.toString()).toBe('40');
      expect(result.previousRevenueByHour).toHaveLength(24);
    });
  });

  describe('payments', () => {
    it('flattens method, channel and collector from the bill and summarises every match', async () => {
      const prisma = {
        payment: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([{
            id: 'pay-1',
            amount: new Decimal(500),
            status: 'SUCCESS',
            order: {
              id: 'order-1',
              orderNumber: 'ORD-1',
              paymentIntent: { channel: 'PAY_AT_TABLE', collectionMethod: 'CASH', collectorWaiter: { id: 'w-1' } },
            },
          }]),
          aggregate: jest.fn()
            .mockResolvedValueOnce({ _sum: { amount: new Decimal(800) } })
            .mockResolvedValueOnce({ _sum: { refundedAmount: new Decimal(50) } })
            .mockResolvedValueOnce({ _sum: { amount: new Decimal(500) } }),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.payments(admin, { branchId: 'branch-1', method: 'CASH' as never });

      expect(result.items[0]).toEqual(expect.objectContaining({
        id: 'pay-1',
        method: 'CASH',
        channel: 'PAY_AT_TABLE',
        collectorWaiter: { id: 'w-1' },
        order: { id: 'order-1', orderNumber: 'ORD-1' },
      }));
      expect(result.summary.collected.toString()).toBe('800');
      expect(result.summary.refunded.toString()).toBe('50');
      expect(result.summary.cash.toString()).toBe('500');
      expect(result.summary.cardAndOnline.toString()).toBe('300');
      expect(prisma.payment.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({
          order: {
            diningSession: { branchId: { in: ['branch-1'] } },
            paymentIntent: { is: { collectionMethod: 'CASH' } },
          },
        }),
      }));
    });
  });

  describe('tips', () => {
    it('lists tips with total and average for a waiter', async () => {
      const prisma = {
        tip: {
          count: jest.fn().mockResolvedValue(2),
          aggregate: jest.fn().mockResolvedValue({ _sum: { amount: new Decimal(90) }, _avg: { amount: new Decimal(45) } }),
          findMany: jest.fn().mockResolvedValue([{ id: 't-1' }, { id: 't-2' }]),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.tips(admin, { waiterId: 'w-1' });

      expect(result.total).toBe(2);
      expect(result.summary.totalAmount.toString()).toBe('90');
      expect(result.summary.averageAmount.toString()).toBe('45');
      expect(prisma.tip.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { waiterId: 'w-1' } }));
    });
  });

  describe('auditLogs', () => {
    it('limits a manager to actions by staff of their branch and attaches actors', async () => {
      const prisma = {
        staffAssignment: {
          findMany: jest.fn()
            .mockResolvedValueOnce([{ branchId: 'branch-1' }])
            .mockResolvedValueOnce([{ userId: 'manager-1' }, { userId: 'waiter-1' }]),
        },
        auditLog: {
          count: jest.fn().mockResolvedValue(1),
          findMany: jest.fn().mockResolvedValue([{ id: 'log-1', actorId: 'waiter-1', action: 'BILL_CANCELLED' }]),
        },
        user: {
          findMany: jest.fn().mockResolvedValue([{ id: 'waiter-1', firstName: 'Wes', lastName: null, email: null, role: 'WAITER' }]),
        },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.auditLogs(manager, { action: 'bill_cancelled' });

      expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          AND: [
            { action: { equals: 'bill_cancelled', mode: 'insensitive' } },
            { actorId: { in: ['manager-1', 'waiter-1'] } },
          ],
        },
      }));
      expect(result.items[0].actor).toMatchObject({ id: 'waiter-1', firstName: 'Wes' });
    });

    it('returns everything to an admin with no filters', async () => {
      const prisma = {
        auditLog: { count: jest.fn().mockResolvedValue(0), findMany: jest.fn().mockResolvedValue([]) },
        user: { findMany: jest.fn() },
      };
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.auditLogs(admin, {});

      expect(result).toEqual({ items: [], page: 1, size: 25, total: 0 });
      expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: {} }));
      expect(prisma.user.findMany).not.toHaveBeenCalled();
    });
  });

  describe('customer detail and edit', () => {
    function customerPrisma(overrides: Record<string, unknown> = {}) {
      return {
        customer: {
          findFirst: jest.fn().mockResolvedValue({ id: 'cust-1', phone: '9876543210', email: null }),
          update: jest.fn().mockImplementation(({ data }) => ({ id: 'cust-1', ...data })),
        },
        complaint: { findMany: jest.fn().mockResolvedValue([]) },
        rating: { findMany: jest.fn().mockResolvedValue([]) },
        staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
        diningSession: {
          findFirst: jest.fn().mockResolvedValue({ id: 'session-1' }),
          findMany: jest.fn().mockResolvedValue([]),
        },
        ...overrides,
      };
    }

    it('returns detail with complaints and ratings, scoped to the manager branch', async () => {
      const prisma = customerPrisma();
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      const result = await service.customerDetail(manager, 'cust-1');

      expect(result).toMatchObject({ id: 'cust-1', sessions: [], complaints: [], ratings: [] });
      expect(prisma.diningSession.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          branchId: { in: ['branch-1'] },
          OR: [{ customerId: 'cust-1' }, { orders: { some: { customerId: 'cust-1', deletedAt: null } } }],
        },
      }));
      expect(prisma.complaint.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          order: { customerId: 'cust-1', deletedAt: null, diningSession: { branchId: { in: ['branch-1'] } } },
        },
      }));
    });

    it('normalises phone and email and audits the change', async () => {
      const prisma = customerPrisma();
      prisma.customer.findFirst
        .mockResolvedValueOnce({ id: 'cust-1' })
        .mockResolvedValueOnce({ phone: '9876543210', email: null })
        .mockResolvedValueOnce(null);
      const audit = { record: jest.fn() };
      const service = new AdminDashboardService(prisma as never, audit as never);

      await service.updateCustomer(admin, 'cust-1', { phone: ' +91 98765 43210 ', email: ' Alex@Example.COM ' });

      expect(prisma.customer.update).toHaveBeenCalledWith(expect.objectContaining({
        data: { phone: '+919876543210', email: 'alex@example.com' },
      }));
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'CUSTOMER_UPDATED',
        metadata: { fields: ['phone', 'email'] },
      }));
    });

    it('refuses a save that leaves the customer without an email', async () => {
      const prisma = customerPrisma();
      prisma.customer.findFirst
        .mockResolvedValueOnce({ id: 'cust-1' })
        .mockResolvedValueOnce({ phone: '9876543210', email: null });
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await expect(service.updateCustomer(admin, 'cust-1', { name: 'Alex' }))
        .rejects.toMatchObject({ response: { code: 'CUSTOMER_CONTACT_REQUIRED' } });
      expect(prisma.customer.update).not.toHaveBeenCalled();
    });

    it('refuses a phone or email used by another customer', async () => {
      const prisma = customerPrisma();
      prisma.customer.findFirst
        .mockResolvedValueOnce({ id: 'cust-1' })
        .mockResolvedValueOnce({ phone: '9876543210', email: null })
        .mockResolvedValueOnce({ id: 'cust-2' });
      const service = new AdminDashboardService(prisma as never, { record: jest.fn() } as never);

      await expect(service.updateCustomer(admin, 'cust-1', { phone: '9876543210', email: 'taken@example.com' }))
        .rejects.toMatchObject({ response: { code: 'CUSTOMER_IDENTITY_CONFLICT' } });
    });
  });
});

