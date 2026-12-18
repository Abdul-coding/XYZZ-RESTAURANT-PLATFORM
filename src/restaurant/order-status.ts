import { OrderItemStatus, OrderStatus } from '../generated/prisma/client';

/** Order statuses that are still in service (kitchen or waiter has work left). */
export const OPEN_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.ORDER_PLACED,
  OrderStatus.PREPARING,
  OrderStatus.READY,
];

/**
 * Order-level status derived from its items:
 * - every item delivered → COMPLETED
 * - every item ready or delivered (at least one still ready) → READY
 * - any item started → PREPARING
 * - otherwise → ORDER_PLACED
 */
export function rollupOrderStatus(items: { status: OrderItemStatus }[]): OrderStatus {
  if (!items.length) return OrderStatus.ORDER_PLACED;
  const done = (status: OrderItemStatus) =>
    status === OrderItemStatus.READY || status === OrderItemStatus.DELIVERED;
  if (items.every((item) => item.status === OrderItemStatus.DELIVERED)) return OrderStatus.COMPLETED;
  if (items.every((item) => done(item.status))) return OrderStatus.READY;
  if (items.some((item) => item.status !== OrderItemStatus.ORDER_PLACED)) return OrderStatus.PREPARING;
  return OrderStatus.ORDER_PLACED;
}
