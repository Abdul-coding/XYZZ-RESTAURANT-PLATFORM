import { Decimal } from '@prisma/client-runtime-utils';
import { UserRole } from '../generated/prisma/client';
import { SessionVisitService } from './session-visit.service';

describe('SessionVisitService', () => {
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };
  const visit = { id: 'session-1', branchId: 'branch-1', tableId: 'table-1' };

  function setup(options: { orders?: object[]; unpaid?: number; branchId?: string; visit?: object } = {}) {
    const prisma = {
      $queryRaw: jest.fn().mockResolvedValue([{ status: 'ACTIVE' }]),
      $transaction: jest.fn((fn: (tx: object) => Promise<unknown>): Promise<unknown> => fn(prisma)),
      staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: options.branchId ?? 'branch-1' }]) },
      diningSession: {
        findUnique: jest.fn().mockResolvedValue(options.visit ?? visit),
        update: jest.fn().mockResolvedValue({ id: 'session-1', status: 'COMPLETED' }),
        count: jest.fn().mockResolvedValue(0),
      },
      order: {
        findMany: jest.fn().mockResolvedValue(options.orders ?? []),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orderItem: { updateMany: jest.fn() },
      paymentIntent: { count: jest.fn().mockResolvedValue(options.unpaid ?? 0) },
      restaurantTable: { updateMany: jest.fn() },
    };
    const releaseWaiter = jest.fn();
    const audit = { record: jest.fn() };
    const service = new SessionVisitService(
      prisma as never, audit as never, { releaseWaiter } as never, { publish: jest.fn() } as never,
    );
    return { service, prisma, audit, releaseWaiter };
  }

  describe('closeVisit', () => {
    it('marks ready orders delivered, releases their waiter and frees the table', async () => {
      const { service, prisma, audit, releaseWaiter } = setup({
        orders: [{ id: 'order-1', orderNumber: 'ORD-1', status: 'READY', waiterId: 'waiter-1' }],
      });

      await expect(service.closeVisit(manager, 'session-1')).resolves.toEqual({
        id: 'session-1', status: 'COMPLETED', servedOrders: ['ORD-1'],
      });

      expect(prisma.orderItem.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        data: { status: 'DELIVERED', deliveredAt: expect.any(Date) },
      }));
      expect(releaseWaiter).toHaveBeenCalledWith('waiter-1', 'branch-1', prisma);
      expect(prisma.restaurantTable.updateMany).toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        actorId: 'manager-1', action: 'SESSION_COMPLETED', resourceId: 'session-1',
      }), prisma);
    });

    it.each(['ORDER_PLACED', 'PREPARING'])('refuses while an order is %s, naming it', async (status) => {
      const { service, prisma } = setup({ orders: [{ id: 'order-1', orderNumber: 'ORD-1', status }] });
      await expect(service.closeVisit(manager, 'session-1')).rejects.toMatchObject({
        status: 409,
        response: { code: 'VISIT_HAS_OPEN_ORDERS', message: expect.stringContaining('ORD-1') },
      });
      expect(prisma.diningSession.update).not.toHaveBeenCalled();
    });

    it('refuses while a payment is waiting', async () => {
      const { service, prisma } = setup({ unpaid: 1 });
      await expect(service.closeVisit(manager, 'session-1'))
        .rejects.toMatchObject({ response: { code: 'VISIT_HAS_UNPAID_BILL' } });
      expect(prisma.diningSession.update).not.toHaveBeenCalled();
    });

    it('refuses a manager from another branch', async () => {
      const { service, prisma } = setup({ branchId: 'branch-2' });
      await expect(service.closeVisit(manager, 'session-1')).rejects.toMatchObject({ status: 403 });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  it('returns saved ratings and tips with each order, so a reload does not ask again', async () => {
    const { service } = setup({
      visit: {
        id: 'session-1', status: 'ACTIVE', bill: null, paymentIntents: [],
        orders: [{
          id: 'order-1', status: 'COMPLETED', totalAmount: new Decimal(100), payments: [],
          ratings: [{ rating: 5 }], tips: [{ amount: new Decimal(20) }, { amount: new Decimal(5) }],
        }],
      },
    });

    const bill = await service.sessionBill('session-1');

    expect(bill).toMatchObject({ id: null, billNumber: null });
    expect(bill.orders[0].rating).toBe(5);
    expect(bill.orders[0].tipAmount.toString()).toBe('25');
    expect(bill.orders[0]).not.toHaveProperty('tips');
  });

  it.each([['PAY_AT_TABLE', '118'], ['ONLINE', '0']])('counts an unpaid %s checkout as %s due', async (channel, due) => {
    const { service } = setup({
      visit: {
        id: 'session-1', bill: null, orders: [],
        paymentIntents: [{ id: 'pi-1', channel, totalAmount: new Decimal(118) }],
      },
    });
    const bill = await service.sessionBill('session-1');
    expect(bill.unpaid?.id).toBe('pi-1');
    expect(bill.amounts.amountDue.toString()).toBe(due);
  });
});
