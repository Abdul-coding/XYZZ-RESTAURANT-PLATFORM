import {
  BadRequestException, ConflictException, Inject, Injectable,
} from '@nestjs/common';
import { PaymentIntentStatus, Prisma, UserRole } from '../generated/prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AuditLogService } from './audit-log.service';
import { EVENT_PUBLISHER, EventPublisher } from './event-publisher';
import { WaiterAssignmentService } from './waiter-assignment.service';
import {
  CreateOfferDto, CreateTaxConfigurationDto, OffersQueryDto, TaxConfigurationsQueryDto,
  UpdateBranchDto,
} from './admin-dashboard.dto';
import {
  actorSelect, assertBranchInScope, branchSelect, customerSelect, notFound, resolveBranchScope,
  StaffActor,
} from './admin-scope';

/** Same row shape as GET /admin/bills, so the bills table can swap the row in place. */
const billSelect = {
  id: true,
  channel: true,
  collectionMethod: true,
  status: true,
  totalAmount: true,
  createdAt: true,
  customer: { select: customerSelect },
  collectorWaiter: { select: actorSelect },
  diningSession: {
    select: { branchId: true, table: { select: { id: true, tableNumber: true } } },
  },
} as const;

/** Branch setup, tax and offer configuration, and staff-side bill actions. */
@Injectable()
export class AdminSetupService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
    private readonly waiterAssignment: WaiterAssignmentService,
    @Inject(EVENT_PUBLISHER) private readonly events: EventPublisher,
  ) {}

  // ---- Branches -------------------------------------------------------------

  async updateBranch(actor: StaffActor, branchId: string, dto: UpdateBranchDto) {
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, deletedAt: null } });
    if (!branch) notFound('Branch not found');
    const data: Prisma.BranchUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.address !== undefined) data.address = dto.address?.trim() || null;
    if (dto.latitude !== undefined) data.latitude = dto.latitude;
    if (dto.longitude !== undefined) data.longitude = dto.longitude;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;
    if (!Object.keys(data).length) {
      throw new BadRequestException({ code: 'NOTHING_TO_UPDATE', message: 'Send at least one field to change' });
    }
    const updated = await this.prisma.branch.update({ where: { id: branchId }, data });
    await this.audit.record({
      actorId: actor.sub,
      action: 'BRANCH_UPDATED',
      resourceType: 'Branch',
      resourceId: branchId,
      metadata: { fields: Object.keys(data) },
    });
    return updated;
  }

  // ---- Taxes ----------------------------------------------------------------

  /** Platform-wide taxes (no branch) are always included alongside branch-specific ones. */
  async listTaxConfigurations(actor: StaffActor, query: TaxConfigurationsQueryDto) {
    const branchIds = await resolveBranchScope(this.prisma, actor, query.branchId);
    return this.prisma.taxConfiguration.findMany({
      where: branchIds
        ? { OR: [{ branchId: null }, { branchId: { in: branchIds } }] }
        : undefined,
      orderBy: [{ isActive: 'desc' }, { validFrom: 'desc' }],
      include: { branch: { select: branchSelect } },
    });
  }

  async createTaxConfiguration(actor: StaffActor, dto: CreateTaxConfigurationDto) {
    if (dto.branchId) await this.requireBranch(dto.branchId);
    const validFrom = dto.validFrom ? new Date(dto.validFrom) : new Date();
    const validUntil = dto.validUntil ? new Date(dto.validUntil) : null;
    if (validUntil && validUntil <= validFrom) {
      throw new BadRequestException({ code: 'INVALID_RANGE', message: 'validUntil must be after validFrom' });
    }
    const tax = await this.prisma.taxConfiguration.create({
      data: {
        name: dto.name,
        percentage: dto.percentage,
        branchId: dto.branchId ?? null,
        validFrom,
        validUntil,
        isActive: dto.isActive ?? true,
      },
      include: { branch: { select: branchSelect } },
    });
    await this.audit.record({
      actorId: actor.sub,
      action: 'TAX_CONFIGURATION_CREATED',
      resourceType: 'TaxConfiguration',
      resourceId: tax.id,
      metadata: { branchId: tax.branchId, percentage: dto.percentage },
    });
    return tax;
  }

  // ---- Offers ---------------------------------------------------------------

  async listOffers(actor: StaffActor, query: OffersQueryDto) {
    const branchIds = await resolveBranchScope(this.prisma, actor, query.branchId);
    return this.prisma.offer.findMany({
      where: { deletedAt: null, ...(branchIds ? { branchId: { in: branchIds } } : {}) },
      orderBy: [{ isActive: 'desc' }, { validFrom: 'desc' }],
      include: { branch: { select: branchSelect } },
    });
  }

  /** Datetimes are stored exactly as the client sends them (no branch timezone exists yet). */
  async createOffer(actor: StaffActor, dto: CreateOfferDto) {
    await assertBranchInScope(this.prisma, actor, dto.branchId, 'You can only create offers for your branch');
    await this.requireBranch(dto.branchId);
    const validFrom = new Date(dto.validFrom);
    const validTo = new Date(dto.validTo);
    if (validTo <= validFrom) {
      throw new BadRequestException({ code: 'INVALID_RANGE', message: 'validTo must be after validFrom' });
    }
    const offer = await this.prisma.offer.create({
      data: {
        branchId: dto.branchId,
        title: dto.title,
        description: dto.description || null,
        discountPercentage: dto.discountPercentage,
        validFrom,
        validTo,
        isActive: dto.isActive ?? true,
      },
      include: { branch: { select: branchSelect } },
    });
    await this.audit.record({
      actorId: actor.sub,
      action: 'OFFER_CREATED',
      resourceType: 'Offer',
      resourceId: offer.id,
      metadata: { branchId: dto.branchId, discountPercentage: dto.discountPercentage },
    });
    return offer;
  }

  // ---- Bills ----------------------------------------------------------------

  /** Admin/manager cancel of any unpaid table bill in their scope. Frees the collector waiter. */
  async cancelBill(actor: StaffActor, billId: string) {
    const bill = await this.requirePendingBill(actor, billId);
    const cancelled = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.paymentIntent.updateMany({
        where: { id: bill.id, status: PaymentIntentStatus.PAYMENT_PENDING },
        data: { status: PaymentIntentStatus.CANCELLED },
      });
      if (!count) this.billNoLongerPending();
      if (bill.collectorWaiterId) {
        await this.waiterAssignment.releaseWaiter(bill.collectorWaiterId, bill.diningSession.branchId, tx);
      }
      await this.audit.record({
        actorId: actor.sub,
        action: 'BILL_CANCELLED',
        resourceType: 'PaymentIntent',
        resourceId: bill.id,
        metadata: { diningSessionId: bill.diningSessionId, source: 'ADMIN' },
      }, tx);
      return { id: bill.id, status: PaymentIntentStatus.CANCELLED };
    });
    this.events.publish(`session:${bill.diningSessionId}`, 'bill.cancelled', cancelled);
    if (bill.collectorWaiterId) {
      this.events.publish(`waiter:${bill.collectorWaiterId}`, 'bill.cancelled', cancelled);
    }
    return cancelled;
  }

  /** Move an unpaid bill to another active waiter at the same branch. */
  async reassignBill(actor: StaffActor, billId: string, waiterId: string) {
    const bill = await this.requirePendingBill(actor, billId);
    const branchId = bill.diningSession.branchId;
    if (bill.collectorWaiterId === waiterId) {
      throw new BadRequestException({ code: 'SAME_WAITER', message: 'This waiter already holds the bill' });
    }
    const target = await this.prisma.staffAssignment.findUnique({
      where: { userId_branchId: { userId: waiterId, branchId } },
      select: { user: { select: { role: true, isActive: true, deletedAt: true } } },
    });
    if (!target || target.user.role !== UserRole.WAITER || !target.user.isActive || target.user.deletedAt) {
      throw new BadRequestException({
        code: 'WAITER_NOT_AVAILABLE',
        message: 'Choose an active waiter from the bill’s branch',
      });
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.paymentIntent.updateMany({
        where: {
          id: bill.id,
          status: PaymentIntentStatus.PAYMENT_PENDING,
          collectorWaiterId: bill.collectorWaiterId,
        },
        data: { collectorWaiterId: waiterId },
      });
      if (!count) this.billNoLongerPending();
      if (bill.collectorWaiterId) {
        await this.waiterAssignment.releaseWaiter(bill.collectorWaiterId, branchId, tx);
      }
      try {
        await this.waiterAssignment.assignSpecificWaiter(waiterId, branchId, tx);
      } catch {
        // The waiter's row is locked by another assignment right now; nothing was changed.
        throw new ConflictException({ code: 'WAITER_BUSY', message: 'That waiter is being assigned elsewhere. Try again.' });
      }
      await this.audit.record({
        actorId: actor.sub,
        action: 'BILL_REASSIGNED',
        resourceType: 'PaymentIntent',
        resourceId: bill.id,
        metadata: { diningSessionId: bill.diningSessionId, from: bill.collectorWaiterId, to: waiterId },
      }, tx);
      return tx.paymentIntent.findUniqueOrThrow({ where: { id: bill.id }, select: billSelect });
    });
    if (bill.collectorWaiterId) {
      this.events.publish(`waiter:${bill.collectorWaiterId}`, 'bill.reassigned', { id: bill.id, waiterId });
    }
    this.events.publish(`waiter:${waiterId}`, 'bill.pending', updated);
    this.events.publish(`session:${bill.diningSessionId}`, 'bill.reassigned', updated);
    return updated;
  }

  private async requirePendingBill(actor: StaffActor, billId: string) {
    const bill = await this.prisma.paymentIntent.findUnique({
      where: { id: billId },
      select: {
        id: true,
        status: true,
        collectorWaiterId: true,
        diningSessionId: true,
        diningSession: { select: { branchId: true } },
      },
    });
    if (!bill) notFound('Bill not found');
    await assertBranchInScope(this.prisma, actor, bill.diningSession.branchId, 'You can only manage bills in your branch');
    if (bill.status !== PaymentIntentStatus.PAYMENT_PENDING) this.billNoLongerPending();
    return bill;
  }

  private billNoLongerPending(): never {
    throw new ConflictException({ code: 'BILL_NOT_PENDING', message: 'Only unpaid bills can be changed' });
  }

  private async requireBranch(branchId: string) {
    const branch = await this.prisma.branch.findFirst({ where: { id: branchId, deletedAt: null }, select: { id: true } });
    if (!branch) notFound('Branch not found');
    return branch;
  }
}
