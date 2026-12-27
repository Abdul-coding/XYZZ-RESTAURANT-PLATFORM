import { Injectable } from '@nestjs/common';
import { ComplaintStatus, PaymentStatus, UserRole } from '../generated/prisma/client';
import { PrismaService } from '../database/prisma.service';
import { AuditLogService } from './audit-log.service';
import {
  actorSelect, assertBranchInScope, branchSelect, customerSelect, notFound, StaffActor,
  withAuditActors,
} from './admin-scope';
import { refundableAmount, refundSelect } from './refund.service';

const AUDIT_LIMIT = 50;
const REFUNDABLE: PaymentStatus[] = [PaymentStatus.SUCCESS, PaymentStatus.REFUNDED];

/** Read-only detail pages (order, complaint, staff) plus complaint status changes. */
@Injectable()
export class AdminRecordsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditLogService,
  ) {}

  async orderDetail(actor: StaffActor, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, deletedAt: null },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        refundStatus: true,
        refundedAmount: true,
        subtotalAmount: true,
        taxPercentage: true,
        taxAmount: true,
        totalAmount: true,
        preparingStartedAt: true,
        completedAt: true,
        cancelledAt: true,
        createdAt: true,
        customer: { select: customerSelect },
        waiter: { select: actorSelect },
        diningSession: {
          select: {
            id: true,
            branchId: true,
            table: { select: { id: true, tableNumber: true } },
            branch: { select: branchSelect },
            bill: { select: { id: true, billNumber: true } },
          },
        },
        items: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            itemName: true,
            variantName: true,
            quantity: true,
            unitPrice: true,
            lineTotal: true,
            status: true,
            readyAt: true,
            deliveredAt: true,
          },
        },
        paymentIntent: {
          select: {
            id: true,
            channel: true,
            collectionMethod: true,
            status: true,
            totalAmount: true,
            provider: true,
            providerReference: true,
            createdAt: true,
          },
        },
        payments: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            provider: true,
            providerReference: true,
            amount: true,
            status: true,
            refundedAmount: true,
            refundPercent: true,
            paidAt: true,
            refundedAt: true,
          },
        },
        refunds: { orderBy: { createdAt: 'desc' }, select: refundSelect },
        ratings: { take: 1, select: { id: true, rating: true, feedback: true, createdAt: true } },
        complaints: {
          orderBy: { createdAt: 'desc' },
          select: { id: true, category: true, description: true, status: true, createdAt: true },
        },
        tips: {
          orderBy: { createdAt: 'asc' },
          select: { id: true, amount: true, createdAt: true, waiter: { select: actorSelect } },
        },
      },
    });
    if (!order) notFound('Order not found');
    await assertBranchInScope(
      this.prisma, actor, order.diningSession?.branchId,
      'You can only view orders in your branch',
    );

    const resources = [{ resourceType: 'Order', resourceId: order.id }];
    if (order.paymentIntent) {
      resources.push({ resourceType: 'PaymentIntent', resourceId: order.paymentIntent.id });
    }
    const logs = await this.prisma.auditLog.findMany({
      where: { OR: resources },
      orderBy: { createdAt: 'asc' },
      take: AUDIT_LIMIT,
    });

    const { ratings, diningSession, ...rest } = order;
    const { bill, ...visit } = diningSession;
    const captured = order.payments.filter((payment) => REFUNDABLE.includes(payment.status));
    return {
      ...rest,
      diningSession: visit,
      bill,
      refundableAmount: refundableAmount(captured).toDecimalPlaces(2),
      rating: ratings[0] ?? null,
      audit: await withAuditActors(this.prisma, logs),
    };
  }

  async complaintDetail(actor: StaffActor, complaintId: string) {
    const complaint = await this.prisma.complaint.findUnique({
      where: { id: complaintId },
      select: {
        id: true,
        category: true,
        description: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            totalAmount: true,
            status: true,
            createdAt: true,
            customer: { select: customerSelect },
            diningSession: {
              select: {
                branchId: true,
                table: { select: { id: true, tableNumber: true } },
                branch: { select: branchSelect },
              },
            },
          },
        },
      },
    });
    if (!complaint) notFound('Complaint not found');
    await assertBranchInScope(
      this.prisma, actor, complaint.order.diningSession?.branchId,
      'You can only view complaints from your branch',
    );
    return complaint;
  }

  async updateComplaintStatus(actor: StaffActor, complaintId: string, status: ComplaintStatus) {
    const current = await this.complaintDetail(actor, complaintId);
    if (current.status === status) return current;
    await this.prisma.complaint.update({ where: { id: complaintId }, data: { status } });
    await this.audit.record({
      actorId: actor.sub,
      action: 'COMPLAINT_STATUS_CHANGED',
      resourceType: 'Complaint',
      resourceId: complaintId,
      metadata: { from: current.status, to: status, orderId: current.order.id },
    });
    return this.complaintDetail(actor, complaintId);
  }

  /** Same shape as one row of GET /admin/users, plus assignments and recent audit activity. */
  async staffDetail(actor: StaffActor, userId: string) {
    const user = await this.prisma.user.findFirst({
      where: { id: userId, deletedAt: null },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        lastLoginAt: true,
        temporaryPassword: true,
        createdAt: true,
        assignments: {
          select: {
            id: true,
            branchId: true,
            waiterStatus: true,
            activeOrders: true,
            lastAssignedAt: true,
            lastIdleAt: true,
            branch: { select: branchSelect },
          },
        },
      },
    });
    if (!user) notFound('Staff member not found');
    if (actor.role !== UserRole.ADMIN) {
      const ownBranches = await this.prisma.staffAssignment.findMany({
        where: { userId: actor.sub },
        select: { branchId: true },
      });
      const allowed = new Set(ownBranches.map((assignment) => assignment.branchId));
      if (!user.assignments.some((assignment) => allowed.has(assignment.branchId))) {
        // Same answer as a missing user, so managers cannot probe other branches' staff.
        notFound('Staff member not found');
      }
    }

    const logs = await this.prisma.auditLog.findMany({
      where: {
        OR: [
          { actorId: user.id },
          { resourceType: 'User', resourceId: user.id },
          ...user.assignments.map((assignment) => ({
            resourceType: 'StaffAssignment',
            resourceId: assignment.id,
          })),
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: AUDIT_LIMIT,
    });

    return {
      id: user.id,
      firstName: user.firstName,
      lastName: user.lastName,
      email: user.email,
      phone: user.phone,
      role: user.role,
      isActive: user.isActive,
      lastLoginAt: user.lastLoginAt,
      temporaryPassword: actor.role === UserRole.ADMIN ? user.temporaryPassword : null,
      createdAt: user.createdAt,
      branches: user.assignments.map((assignment) => assignment.branch),
      assignments: user.assignments.map(({ branchId: _branchId, ...assignment }) => assignment),
      audit: await withAuditActors(this.prisma, logs),
    };
  }
}
