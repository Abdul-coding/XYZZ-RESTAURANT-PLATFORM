import {
  ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
} from '@nestjs/common';
import { PaymentIntentStatus, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../database/prisma.service';
import { EVENT_PUBLISHER, EventPublisher } from './event-publisher';
import { IdentityInput, normalizeIdentity, resolveCustomerMatch } from './customer-identity';
import { assertActiveSession, lockActiveDiningSession } from './session-access';

@Injectable()
export class CustomerService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  async identify(sessionId: string, dto: IdentityInput, token?: string) {
    const session = await this.requireSession(sessionId, token);
    const identity = normalizeIdentity(dto);
    const match = await this.findExisting(dto);
    if (session.customerId && match?.id !== session.customerId) {
      await this.assertCustomerCanChange(this.prisma, session.id);
    }
    const customer = match
      ? await this.prisma.customer.update({
          where: { id: match.id },
          data: {
            phone: identity.phone ?? match.phone,
            email: identity.email ?? match.email,
            name: identity.name,
          },
        })
      : await this.prisma.customer.create({
          data: { phone: identity.phone, email: identity.email, name: identity.name },
        });
    const attached = await this.prisma.$transaction(async (tx) => {
      await lockActiveDiningSession(tx, session.id);
      const current = await tx.diningSession.findUniqueOrThrow({
        where: { id: session.id }, select: { customerId: true },
      });
      // Checked again under the lock: an order may have been placed in the meantime.
      if (current.customerId && current.customerId !== customer.id) {
        await this.assertCustomerCanChange(tx, session.id);
      }
      return tx.diningSession.update({
        where: { id: session.id },
        data: { customerId: customer.id },
      });
    });
    this.events.publish(`session:${session.id}`, 'customer.identified', { customerId: customer.id });
    return { customer, session: attached };
  }

  /** The customer these details belong to, or null for a new guest. Refuses a blocked customer. */
  async findExisting(dto: IdentityInput) {
    const identity = normalizeIdentity(dto);
    const byPhone = await this.prisma.customer.findFirst({
      where: { phone: identity.phone, deletedAt: null },
    });
    const byEmail = await this.prisma.customer.findFirst({
      where: { email: identity.email, deletedAt: null },
    });
    const match = resolveCustomerMatch(byPhone, byEmail);
    if (match?.isBlocked) {
      throw new ForbiddenException({
        code: 'CUSTOMER_BLOCKED',
        message: 'This customer is blocked and cannot place orders',
      });
    }
    return match;
  }

  async assertCustomerCanCheckout(customerId: string) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, deletedAt: null },
      select: { id: true, isBlocked: true },
    });
    if (!customer) {
      throw new NotFoundException({ code: 'NOT_FOUND', message: 'Customer not found' });
    }
    if (customer.isBlocked) {
      throw new ForbiddenException({
        code: 'CUSTOMER_BLOCKED',
        message: 'This customer is blocked and cannot place orders',
      });
    }
    return customer;
  }

  /** A visit belongs to one customer once it has an order or a payment in progress. */
  private async assertCustomerCanChange(client: Prisma.TransactionClient, sessionId: string) {
    const [orders, pendingPayments] = await Promise.all([
      client.order.count({ where: { diningSessionId: sessionId } }),
      client.paymentIntent.count({
        where: { diningSessionId: sessionId, status: PaymentIntentStatus.PAYMENT_PENDING },
      }),
    ]);
    if (orders || pendingPayments) {
      throw new ConflictException({
        code: 'SESSION_CUSTOMER_LOCKED',
        message: 'This visit already has orders for another customer. Scan the QR code on your own phone to start your own visit.',
      });
    }
  }

  private async requireSession(sessionId: string, token?: string) {
    const session = await this.prisma.diningSession.findUnique({ where: { id: sessionId } });
    assertActiveSession(session, token);
    await this.prisma.diningSession.update({
      where: { id: session.id }, data: { lastActiveAt: new Date() },
    });
    return session;
  }
}
