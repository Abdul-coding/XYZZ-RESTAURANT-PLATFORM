import { Decimal } from '@prisma/client-runtime-utils';
import { OrderStatus, PaymentStatus } from '../generated/prisma/client';
import { calculateBillAmounts, ensureSessionBill, mergeBillItems } from './session-bill';

describe('session bill merge', () => {
  it('appends new lines onto an unpaid bill', () => {
    const merged = mergeBillItems(
      [{ menuItemId: 'burger', quantity: 1, variantId: undefined, addonIds: [] }],
      [{ menuItemId: 'fries', quantity: 2, variantId: undefined, addonIds: [] }],
    );
    expect(merged).toEqual([
      { menuItemId: 'burger', quantity: 1, variantId: undefined, addonIds: [] },
      { menuItemId: 'fries', quantity: 2, variantId: undefined, addonIds: [] },
    ]);
  });

  it('increases quantity when the same line is added again', () => {
    const merged = mergeBillItems(
      [{ menuItemId: 'burger', quantity: 1, variantId: 'large', addonIds: ['cheese'] }],
      [{ menuItemId: 'burger', quantity: 2, variantId: 'large', addonIds: ['cheese'] }],
    );
    expect(merged).toEqual([
      { menuItemId: 'burger', quantity: 3, variantId: 'large', addonIds: ['cheese'] },
    ]);
  });
});

describe('calculateBillAmounts', () => {
  const order = (total: number, status: OrderStatus = OrderStatus.COMPLETED, refunded = 0) => ({
    status,
    totalAmount: new Decimal(total),
    payments: [{
      status: refunded ? PaymentStatus.REFUNDED : PaymentStatus.SUCCESS,
      amount: new Decimal(total),
      refundedAmount: new Decimal(refunded),
    }],
  });
  const cancelled = (total: number, refunded = 0) => order(total, OrderStatus.CANCELLED, refunded);

  it.each([
    ['no orders', [], {}],
    ['one order', [order(250)], { ordersTotal: 250, billTotal: 250, paid: 250 }],
    ['several orders', [order(250), order(350)], { ordersTotal: 600, billTotal: 600, paid: 600 }],
    ['a cancelled order', [order(250), order(350), cancelled(150)],
      { ordersTotal: 600, billTotal: 600, paid: 750, refundDue: 150 }],
    ['a cancelled order refunded in full', [order(600), cancelled(150, 150)],
      { ordersTotal: 600, billTotal: 600, paid: 750, refunded: 150 }],
    ['a cancelled order refunded in part', [order(600), cancelled(150, 105)],
      { ordersTotal: 600, keptAfterCancellation: 45, billTotal: 645, paid: 750, refunded: 105 }],
    ['a refund on a served order', [order(500, OrderStatus.COMPLETED, 350)],
      { ordersTotal: 500, adjustments: 350, billTotal: 150, paid: 500, refunded: 350 }],
  ])('balances for %s', (_name, orders, expected) => {
    const amounts = calculateBillAmounts(orders);
    const numbers = Object.fromEntries(Object.entries(amounts).map(([key, value]) => [key, value.toNumber()]));
    expect(numbers).toEqual({
      ordersTotal: 0, keptAfterCancellation: 0, adjustments: 0, billTotal: 0,
      paid: 0, refunded: 0, refundDue: 0, amountDue: 0, ...expected,
    });
    expect(numbers.paid).toBe(numbers.billTotal + numbers.refunded + numbers.refundDue);
  });

  it('keeps an amount still to be collected out of the bill total', () => {
    const amounts = calculateBillAmounts([order(250)], 118);
    expect(amounts.amountDue.toNumber()).toBe(118);
    expect(amounts.billTotal.toNumber()).toBe(250);
  });

  it('ignores failed payments', () => {
    const failed = { ...order(250), payments: [{ ...order(250).payments[0], status: PaymentStatus.FAILED }] };
    expect(calculateBillAmounts([failed]).paid.toNumber()).toBe(0);
  });
});

describe('ensureSessionBill', () => {
  it('reuses the visit’s bill', async () => {
    const tx = { bill: { findUnique: jest.fn().mockResolvedValue({ id: 'bill-1' }), create: jest.fn() } };
    await expect(ensureSessionBill(tx as never, 'session-1')).resolves.toEqual({ id: 'bill-1' });
    expect(tx.bill.create).not.toHaveBeenCalled();
  });

  it('numbers a new bill from the sequence', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ value: 7n }]),
      bill: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    };
    await ensureSessionBill(tx as never, 'session-1');
    expect(tx.bill.create).toHaveBeenCalledWith({
      data: { diningSessionId: 'session-1', billNumber: 'BILL-000007' },
    });
  });
});
