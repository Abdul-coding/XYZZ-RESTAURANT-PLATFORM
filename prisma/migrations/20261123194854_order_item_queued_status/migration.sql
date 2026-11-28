-- AlterEnum
ALTER TYPE "OrderItemStatus" ADD VALUE 'ORDER_PLACED';

-- AlterTable
ALTER TABLE "order_items" ALTER COLUMN "status" SET DEFAULT 'ORDER_PLACED';
