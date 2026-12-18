-- Order-level READY: every item is ready or delivered and at least one still waits for the waiter.
ALTER TYPE "OrderStatus" ADD VALUE IF NOT EXISTS 'READY' AFTER 'PREPARING';
