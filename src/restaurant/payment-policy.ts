import { NotImplementedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export const DEMO_PROVIDER = 'DEMO';
const DEMO_REFERENCE_PREFIX = 'demo_pay_';

/** Controlled by PAYMENT_DEMO_MODE. Anything other than "true" means off. */
export function isDemoPaymentEnabled(config: ConfigService) {
  return String(config.get('PAYMENT_DEMO_MODE') ?? '').trim().toLowerCase() === 'true';
}

/** What a guest can use to pay online right now. A real gateway will add its own way here. */
export function onlinePaymentOptions(config: ConfigService) {
  const demo = isDemoPaymentEnabled(config);
  return { online: demo, demo };
}

export function assertOnlinePaymentAvailable(config: ConfigService) {
  if (onlinePaymentOptions(config).online) return;
  throw new NotImplementedException({
    code: 'ONLINE_PAYMENT_UNAVAILABLE',
    message: 'Online payment is not available. Please pay at the table.',
  });
}

/**
 * Accepts a payment reference sent by the client and returns the provider to record.
 * Demo references count only in demo mode. Every other reference needs a gateway to verify it,
 * and none is connected yet, so it is refused.
 */
export function verifyPaymentReference(config: ConfigService, reference: string) {
  if (isDemoPaymentEnabled(config) && reference.startsWith(DEMO_REFERENCE_PREFIX)) return DEMO_PROVIDER;
  throw new NotImplementedException({
    code: 'PAYMENT_NOT_VERIFIED',
    message: 'This payment could not be verified, so no order was placed.',
  });
}
