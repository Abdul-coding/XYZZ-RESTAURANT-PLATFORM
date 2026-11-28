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
                { startedAt: new Date('2026-11-28T09:00:00.000Z') },
                { startedAt: new Date('2026-11-27T09:00:00.000Z') },
              ],
              orders: [
                { status: 'COMPLETED', totalAmount: new Decimal(500), _count: { complaints: 1 } },
                { status: 'CANCELLED', totalAmount: new Decimal(100), _count: { complaints: 0 } },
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
          sessions: { some: { branchId: { in: ['branch-1'] } } },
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
});
