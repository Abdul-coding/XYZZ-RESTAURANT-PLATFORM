import { ConflictException, ForbiddenException } from '@nestjs/common';
import { CustomerService } from './customer.service';

describe('CustomerService.identify', () => {
  const session = {
    id: 'session-1',
    branchId: 'branch-1',
    sessionToken: 'DST_token',
    status: 'ACTIVE',
  };

  function service(prisma: object) {
    const client = {
      $queryRaw: jest.fn().mockResolvedValue([{ status: 'ACTIVE' }]),
      $transaction: jest.fn((fn: (tx: object) => Promise<unknown>): Promise<unknown> => fn(client)),
      ...prisma,
    };
    return new CustomerService(client as never, { publish: jest.fn() } as never);
  }

  it('creates a customer and attaches them to the session', async () => {
    const prisma = {
      diningSession: {
        findUnique: jest.fn().mockResolvedValue(session),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ customerId: null }),
        update: jest.fn()
          .mockResolvedValueOnce(session)
          .mockResolvedValueOnce({ ...session, customerId: 'cust-1' }),
      },
      customer: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'cust-1', phone: '+919876543210', email: 'alex@xyzz.com', name: null, isBlocked: false,
        }),
      },
    };
    const customers = service(prisma);

    const result = await customers.identify('session-1', {
      phone: '+91 98765 43210',
      email: 'Alex@XYZZ.com',
    }, 'DST_token');

    expect(prisma.customer.create).toHaveBeenCalledWith({
      data: { phone: '+919876543210', email: 'alex@xyzz.com', name: undefined },
    });
    expect(prisma.diningSession.update).toHaveBeenCalledWith({
      where: { id: 'session-1' },
      data: { customerId: 'cust-1' },
    });
    expect(result.customer.id).toBe('cust-1');
  });

  it('reuses an existing customer by phone', async () => {
    const existing = {
      id: 'cust-1', phone: '+919876543210', email: null, name: null, isBlocked: false,
    };
    const prisma = {
      diningSession: {
        findUnique: jest.fn().mockResolvedValue(session),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ customerId: null }),
        update: jest.fn()
          .mockResolvedValueOnce(session)
          .mockResolvedValueOnce({ ...session, customerId: 'cust-1' }),
      },
      customer: {
        findFirst: jest.fn()
          .mockResolvedValueOnce(existing)
          .mockResolvedValueOnce(null),
        update: jest.fn().mockResolvedValue({ ...existing, email: 'alex@xyzz.com' }),
      },
    };

    await service(prisma).identify('session-1', {
      phone: '+919876543210',
      email: 'alex@xyzz.com',
    }, 'DST_token');

    expect(prisma.customer.findFirst).toHaveBeenCalledWith({
      where: { phone: '+919876543210', deletedAt: null },
    });
    expect(prisma.customer.update).toHaveBeenCalledWith({
      where: { id: 'cust-1' },
      data: { phone: '+919876543210', email: 'alex@xyzz.com', name: undefined },
    });
  });

  it('rejects a blocked customer', async () => {
    const prisma = {
      diningSession: {
        findUnique: jest.fn().mockResolvedValue(session),
        update: jest.fn().mockResolvedValue(session),
      },
      customer: {
        findFirst: jest.fn()
          .mockResolvedValueOnce({
            id: 'cust-1', phone: '+919876543210', email: null, isBlocked: true,
          })
          .mockResolvedValueOnce(null),
        create: jest.fn(),
        update: jest.fn(),
      },
    };

    await expect(service(prisma).identify('session-1', {
      phone: '+919876543210',
      email: 'alex@xyzz.com',
    }, 'DST_token')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.customer.update).not.toHaveBeenCalled();
  });

  it('rejects mismatched phone and email owners', async () => {
    const prisma = {
      diningSession: {
        findUnique: jest.fn().mockResolvedValue(session),
        update: jest.fn().mockResolvedValue(session),
      },
      customer: {
        findFirst: jest.fn()
          .mockResolvedValueOnce({ id: 'a', phone: '+919876543210', email: null, isBlocked: false })
          .mockResolvedValueOnce({ id: 'b', phone: null, email: 'alex@xyzz.com', isBlocked: false }),
      },
    };

    await expect(service(prisma).identify('session-1', {
      phone: '+919876543210',
      email: 'alex@xyzz.com',
    }, 'DST_token')).rejects.toBeInstanceOf(ConflictException);
  });

  describe('when the visit already belongs to a customer', () => {
    const owner = { id: 'cust-1', phone: '+919876543210', email: 'alex@xyzz.com', isBlocked: false };
    const owned = { ...session, customerId: 'cust-1' };

    function visit(match: object | null, orders: number, pendingPayments = 0) {
      return {
        diningSession: {
          findUnique: jest.fn().mockResolvedValue(owned),
          findUniqueOrThrow: jest.fn().mockResolvedValue({ customerId: 'cust-1' }),
          update: jest.fn().mockResolvedValue(owned),
        },
        customer: {
          findFirst: jest.fn().mockResolvedValue(match),
          create: jest.fn().mockResolvedValue({ id: 'cust-2' }),
          update: jest.fn().mockResolvedValue(match),
        },
        order: { count: jest.fn().mockResolvedValue(orders) },
        paymentIntent: { count: jest.fn().mockResolvedValue(pendingPayments) },
      };
    }
    const someoneElse = { phone: '+911111111111', email: 'sam@xyzz.com' };

    it.each([[1, 0], [0, 1]])('refuses another customer with %i orders and %i pending payments', async (orders, pending) => {
      const prisma = visit(null, orders, pending);
      await expect(service(prisma).identify('session-1', someoneElse, 'DST_token'))
        .rejects.toMatchObject({ status: 409, response: { code: 'SESSION_CUSTOMER_LOCKED' } });
      expect(prisma.customer.create).not.toHaveBeenCalled();
    });

    it('lets the same customer enter their details again', async () => {
      const prisma = visit(owner, 2);
      await expect(service(prisma).identify('session-1', owner, 'DST_token')).resolves.toBeDefined();
    });

    it('allows a different customer before anything is ordered', async () => {
      const prisma = visit(null, 0);
      await service(prisma).identify('session-1', someoneElse, 'DST_token');
      expect(prisma.diningSession.update).toHaveBeenLastCalledWith({
        where: { id: 'session-1' }, data: { customerId: 'cust-2' },
      });
    });
  });
});
