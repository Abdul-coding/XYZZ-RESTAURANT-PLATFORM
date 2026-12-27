import { OrderStatus, PaymentStatus, Prisma } from '../generated/prisma/client';
import { Decimal } from '@prisma/client-runtime-utils';

export type BillLine = {
  menuItemId: string;
  quantity: number;
  variantId?: string;
  addonIds?: string[];
};

function lineKey(line: BillLine) {
  const addons = [...(line.addonIds ?? [])].sort().join(',');
  return `${line.menuItemId}|${line.variantId ?? ''}|${addons}`;
}

export function mergeBillItems(existing: BillLine[], incoming: BillLine[]): BillLine[] {
  const merged = existing.map((line) => ({
    ...line,
    addonIds: line.addonIds ? [...line.addonIds] : [],
  }));
  const index = new Map(merged.map((line, i) => [lineKey(line), i]));
  for (const line of incoming) {
    const key = lineKey(line);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, merged.length);
      merged.push({
        menuItemId: line.menuItemId,
        quantity: line.quantity,
        variantId: line.variantId,
        addonIds: line.addonIds ? [...line.addonIds] : [],
      });
    } else {
      merged[at].quantity += line.quantity;
    }
  }
  return merged;
}

/**
 * The visit's one bill, created with its first order. Call it inside the order's transaction, after
 * lockActiveDiningSession: that lock is what stops two orders paid at once from creating two bills.
 */
export async function ensureSessionBill(tx: Prisma.TransactionClient, diningSessionId: string) {
  const existing = await tx.bill.findUnique({ where: { diningSessionId } });
  if (existing) return existing;
  const [next] = await tx.$queryRaw<Array<{ value: bigint }>>`SELECT nextval('bill_number_seq') AS value`;
  return tx.bill.create({
    data: { diningSessionId, billNumber: `BILL-${String(next.value).padStart(6, '0')}` },
  });
}

const CAPTURED: PaymentStatus[] = [PaymentStatus.SUCCESS, PaymentStatus.REFUNDED];

type BilledOrder = {
  status: OrderStatus;
  totalAmount: Decimal;
  payments: { status: PaymentStatus; amount: Decimal; refundedAmount: Decimal }[];
};

/**
 * Bill totals for a visit. This always holds: paid = billTotal + refunded + refundDue.
 * `amountDue` is still to be collected at the table, so it is not part of the bill total yet.
 */
export function calculateBillAmounts(orders: BilledOrder[], amountDue: Decimal.Value = 0) {
  const zero = new Decimal(0);
  const amounts = {
    ordersTotal: zero,
    keptAfterCancellation: zero,
    adjustments: zero,
    paid: zero,
    refunded: zero,
    refundDue: zero,
  };
  for (const order of orders) {
    const captured = order.payments.filter((payment) => CAPTURED.includes(payment.status));
    const paid = captured.reduce((sum, payment) => sum.add(payment.amount), zero);
    const refunded = captured.reduce((sum, payment) => sum.add(payment.refundedAmount), zero);
    amounts.paid = amounts.paid.add(paid);
    amounts.refunded = amounts.refunded.add(refunded);
    if (order.status !== OrderStatus.CANCELLED) {
      amounts.ordersTotal = amounts.ordersTotal.add(order.totalAmount);
      amounts.adjustments = amounts.adjustments.add(refunded);
    } else if (refunded.gt(0)) {
      // The first recorded refund settles a cancelled order; whatever was not returned was kept.
      amounts.keptAfterCancellation = amounts.keptAfterCancellation.add(paid.sub(refunded));
    } else {
      amounts.refundDue = amounts.refundDue.add(paid);
    }
  }
  return {
    ...amounts,
    billTotal: amounts.ordersTotal.add(amounts.keptAfterCancellation).sub(amounts.adjustments),
    amountDue: new Decimal(amountDue),
  };
}
