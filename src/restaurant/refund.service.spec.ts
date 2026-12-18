import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Decimal } from '@prisma/client-runtime-utils';
import { UserRole } from '../generated/prisma/client';
import { refundableAmount, RefundService } from './refund.service';

describe('RefundService', () => {
  const admin = { sub: 'admin-1', role: UserRole.ADMIN };
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };

  const baseOrder = (overrides: Record<string, unknown> = {}) => ({
    id: 'order-1',
    orderNumber: 'ORD-1',
    diningSessionId: 'session-1',
    diningSession: { branchId: 'branch-1' },
    payments: [{ id: 'pay-1', amount: new Decimal(1000), refundedAmount: new Decimal(0) }],
    ...overrides,
  });

  function setup(order: unknown = baseOrder(), claimedCount = 1) {
    const prisma = {
      order: {
        findFirst: jest.fn().mockResolvedValue(order),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({
          id: 'order-1', orderNumber: 'ORD-1', totalAmount: new Decimal(1000), ...data,
        })),
      },
      payment: {
        updateMany: jest.fn().mockResolvedValue({ count: claimedCount }),
        findMany: jest.fn(),
      },
      refund: {
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'refund-1', ...data })),
      },
      staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation((work: (tx: typeof prisma) => unknown) => work(prisma));
    // After the payment update, the order's payments reflect the new running total.
    prisma.payment.findMany.mockImplementation(() => Promise.resolve(
      prisma.payment.updateMany.mock.calls.map(([args]) => ({
        id: args.where.id, amount: new Decimal(1000), refundedAmount: args.data.refundedAmount,
      })),
    ));
    const audit = { record: jest.fn() };
    const events = { publish: jest.fn() };
    return { service: new RefundService(prisma as never, audit as never, events), prisma, audit, events };
  }

  it('refunds 70% as a partial refund and records reason, ledger row and audit entry', async () => {
    const { service, prisma, audit, events } = setup();

    const result = await service.refundOrder(manager, 'order-1', { percent: 70, reason: 'Long wait' }, '10.0.0.1');

    expect(prisma.payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'pay-1', refundedAmount: new Decimal(0) },
      data: expect.objectContaining({ status: 'REFUNDED', refundedByUserId: 'manager-1' }),
    }));
    const paymentData = prisma.payment.updateMany.mock.calls[0][0].data;
    expect(paymentData.refundedAmount.toString()).toBe('700');
    expect(paymentData.refundPercent.toString()).toBe('70');
    expect(prisma.order.update.mock.calls[0][0].data.refundStatus).toBe('PARTIAL');
    const refundData = prisma.refund.create.mock.calls[0][0].data;
    expect(refundData).toMatchObject({ orderId: 'order-1', paymentId: 'pay-1', kind: 'PARTIAL', reason: 'Long wait' });
    expect(refundData.amount.toString()).toBe('700');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'ORDER_REFUNDED',
      resourceId: 'order-1',
      ipAddress: '10.0.0.1',
      metadata: expect.objectContaining({ amount: '700.00', percent: '70.00', reason: 'Long wait', settlement: 'RECORDED_ONLY' }),
    }), prisma);
    expect(result.settlement).toBe('RECORDED_ONLY');
    expect(result.order.refundableAmount.toString()).toBe('300');
    expect(events.publish).toHaveBeenCalledWith('session:session-1', 'order.refunded', expect.anything());
  });

  it('marks the order FULL when the rest of a partly refunded payment is returned', async () => {
    const { service, prisma } = setup(baseOrder({
      payments: [{ id: 'pay-1', amount: new Decimal(1000), refundedAmount: new Decimal(700) }],
    }));

    await service.refundOrder(admin, 'order-1', { amount: 300, reason: 'Goodwill gesture' });

    expect(prisma.refund.create.mock.calls[0][0].data.kind).toBe('FULL');
    expect(prisma.refund.create.mock.calls[0][0].data.percent.toString()).toBe('30');
    expect(prisma.order.update.mock.calls[0][0].data.refundStatus).toBe('FULL');
    expect(prisma.order.update.mock.calls[0][0].data.refundedAmount.toString()).toBe('1000');
  });

  it('refuses more than what is left to refund', async () => {
    const { service, prisma } = setup(baseOrder({
      payments: [{ id: 'pay-1', amount: new Decimal(1000), refundedAmount: new Decimal(700) }],
    }));
    await expect(service.refundOrder(admin, 'order-1', { percent: 70, reason: 'Long wait' }))
      .rejects.toMatchObject({ response: { code: 'REFUND_EXCEEDS_PAID' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('refuses an order that is already fully refunded', async () => {
    const { service } = setup(baseOrder({
      payments: [{ id: 'pay-1', amount: new Decimal(1000), refundedAmount: new Decimal(1000) }],
    }));
    await expect(service.refundOrder(admin, 'order-1', { percent: 10, reason: 'Long wait' }))
      .rejects.toMatchObject({ response: { code: 'ALREADY_REFUNDED' } });
  });

  it('refuses an order with no captured payment', async () => {
    const { service } = setup(baseOrder({ payments: [] }));
    await expect(service.refundOrder(admin, 'order-1', { percent: 70, reason: 'Long wait' }))
      .rejects.toMatchObject({ response: { code: 'NO_PAYMENT' } });
  });

  it('needs exactly one of percent or amount', async () => {
    const { service } = setup();
    await expect(service.refundOrder(admin, 'order-1', { reason: 'Long wait' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(service.refundOrder(admin, 'order-1', { percent: 70, amount: 10, reason: 'Long wait' }))
      .rejects.toMatchObject({ response: { code: 'AMOUNT_REQUIRED' } });
  });

  it('needs a note when the reason is Other', async () => {
    const { service } = setup();
    await expect(service.refundOrder(admin, 'order-1', { percent: 70, reason: 'Other', note: '  ' }))
      .rejects.toMatchObject({ response: { code: 'NOTE_REQUIRED' } });
  });

  it('refuses a manager refunding another branch order', async () => {
    const { service, prisma } = setup(baseOrder({ diningSession: { branchId: 'branch-2' } }));
    await expect(service.refundOrder(manager, 'order-1', { percent: 70, reason: 'Long wait' }))
      .rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('returns 404 for an unknown order', async () => {
    const { service } = setup(null);
    await expect(service.refundOrder(admin, 'missing', { percent: 70, reason: 'Long wait' }))
      .rejects.toBeInstanceOf(NotFoundException);
  });

  it('reports a conflict when another refund moved the payment first', async () => {
    const { service, prisma } = setup(baseOrder(), 0);
    await expect(service.refundOrder(admin, 'order-1', { percent: 70, reason: 'Long wait' }))
      .rejects.toBeInstanceOf(ConflictException);
    expect(prisma.refund.create).not.toHaveBeenCalled();
  });

  it('sums only what is left on each payment', () => {
    expect(refundableAmount([
      { id: 'a', amount: new Decimal(100), refundedAmount: new Decimal(40) },
      { id: 'b', amount: new Decimal(50), refundedAmount: new Decimal(50) },
    ]).toString()).toBe('60');
  });
});
