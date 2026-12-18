import { OrderItemStatus, OrderStatus } from '../generated/prisma/client';
import { rollupOrderStatus } from './order-status';

const items = (...statuses: OrderItemStatus[]) => statuses.map((status) => ({ status }));
const { ORDER_PLACED, PREPARING, READY, DELIVERED } = OrderItemStatus;

describe('rollupOrderStatus', () => {
  it('stays ORDER_PLACED until the kitchen starts', () => {
    expect(rollupOrderStatus(items(ORDER_PLACED, ORDER_PLACED))).toBe(OrderStatus.ORDER_PLACED);
  });

  it('stays PREPARING while any item is still cooking', () => {
    expect(rollupOrderStatus(items(READY, PREPARING, PREPARING, PREPARING))).toBe(OrderStatus.PREPARING);
    expect(rollupOrderStatus(items(DELIVERED, PREPARING))).toBe(OrderStatus.PREPARING);
  });

  it('is READY once every item is ready or delivered and one still waits', () => {
    expect(rollupOrderStatus(items(READY, READY))).toBe(OrderStatus.READY);
    expect(rollupOrderStatus(items(DELIVERED, READY))).toBe(OrderStatus.READY);
  });

  it('is COMPLETED once every item is delivered', () => {
    expect(rollupOrderStatus(items(DELIVERED, DELIVERED))).toBe(OrderStatus.COMPLETED);
  });
});
