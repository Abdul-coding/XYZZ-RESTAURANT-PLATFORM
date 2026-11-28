-- Items on orders the chef has not started yet were created as PREPARING.
-- Move them to ORDER_PLACED so item status matches order status until the chef starts the order.
UPDATE "order_items" AS oi
SET "status" = 'ORDER_PLACED'
FROM "orders" AS o
WHERE o."id" = oi."orderId"
  AND o."status" = 'ORDER_PLACED'
  AND oi."status" = 'PREPARING';
