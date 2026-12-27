import { NotImplementedException } from '@nestjs/common';
import { PaymentChannel } from '../generated/prisma/client';
import { CheckoutService } from './checkout.service';
import { onlinePaymentOptions, verifyPaymentReference } from './payment-policy';
import { RestaurantService } from './restaurant.service';

const config = (value?: string) => ({ get: (key: string) => (key === 'PAYMENT_DEMO_MODE' ? value : undefined) }) as never;

const session = {
  id: 'session-1', branchId: 'branch-1', customerId: 'cust-1', sessionToken: 'DST_token', status: 'ACTIVE',
};

function setup(demoMode?: string) {
  const prisma = {
    diningSession: { findUnique: jest.fn().mockResolvedValue(session), update: jest.fn() },
    customer: { findFirst: jest.fn().mockResolvedValue({ isBlocked: false }) },
    paymentIntent: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn() },
    restaurantTable: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'table-1', tableNumber: 3, deletedAt: null, branch: { id: 'branch-1', name: 'Main', isActive: true },
      }),
    },
    $transaction: jest.fn(),
  };
  const restaurant = new RestaurantService(prisma as never, config(demoMode), {} as never, {} as never, {} as never);
  jest.spyOn(restaurant, 'calculateCart').mockResolvedValue({ lines: [], subtotal: 0, taxPercentage: 0, taxAmount: 0, total: 0 } as never);
  const checkout = new CheckoutService(prisma as never, {} as never, restaurant, {} as never, {} as never, config(demoMode));
  return { prisma, restaurant, checkout };
}

const items = [{ menuItemId: 'item-1', quantity: 1 }];

describe('payment policy', () => {
  it.each(['true', ' TRUE '])('accepts demo references when PAYMENT_DEMO_MODE is "%s"', (value) => {
    expect(verifyPaymentReference(config(value), 'demo_pay_1')).toBe('DEMO');
    expect(onlinePaymentOptions(config(value))).toEqual({ online: true, demo: true });
  });

  it.each(['false', '', '1', undefined])('refuses demo references when PAYMENT_DEMO_MODE is %p', (value) => {
    expect(() => verifyPaymentReference(config(value), 'demo_pay_1')).toThrow(NotImplementedException);
    expect(onlinePaymentOptions(config(value))).toEqual({ online: false, demo: false });
  });

  it('refuses an unverified real reference even in demo mode', () => {
    expect(() => verifyPaymentReference(config('true'), 'pay_real123')).toThrow(NotImplementedException);
  });
});

describe('with demo mode off', () => {
  it('does not confirm an online checkout with a demo reference', async () => {
    const { prisma, checkout } = setup('false');
    await expect(checkout.confirmOnline('intent-1', 'demo_pay_1', 'DST_token'))
      .rejects.toMatchObject({ response: { code: 'PAYMENT_NOT_VERIFIED' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('does not create an order with a demo reference', async () => {
    const { prisma, restaurant } = setup('false');
    await expect(restaurant.createOrder({
      branchId: 'branch-1', diningSessionId: 'session-1', items, paymentReference: 'demo_pay_1',
    }, 'DST_token')).rejects.toMatchObject({ response: { code: 'PAYMENT_NOT_VERIFIED' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('does not start an online checkout that could never be finished', async () => {
    const { prisma, checkout } = setup('false');
    await expect(checkout.createIntent({
      branchId: 'branch-1', diningSessionId: 'session-1', items, channel: PaymentChannel.ONLINE,
    }, 'DST_token')).rejects.toMatchObject({ response: { code: 'ONLINE_PAYMENT_UNAVAILABLE' } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

it.each([['true', true], ['false', false]])('tells the customer app what it can offer when demo mode is %s', async (value, on) => {
  const { restaurant } = setup(value);
  await expect(restaurant.scanQr('TBL_1')).resolves.toMatchObject({ payments: { online: on, demo: on } });
});
