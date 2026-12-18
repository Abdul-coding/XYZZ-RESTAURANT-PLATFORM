import { Decimal } from '@prisma/client-runtime-utils';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { ComplaintStatus, UserRole } from '../generated/prisma/client';
import { AdminRecordsService } from './admin-records.service';

describe('AdminRecordsService', () => {
  const admin = { sub: 'admin-1', role: UserRole.ADMIN };
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };

  function setup(overrides: Record<string, unknown> = {}) {
    const prisma = {
      order: { findFirst: jest.fn() },
      complaint: { findUnique: jest.fn(), update: jest.fn() },
      user: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([
          { id: 'manager-1', firstName: 'Mia', lastName: null, email: 'mia@x', role: UserRole.MANAGER },
        ]),
      },
      auditLog: { findMany: jest.fn().mockResolvedValue([]) },
      staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
      ...overrides,
    };
    const audit = { record: jest.fn() };
    return { service: new AdminRecordsService(prisma as never, audit as never), prisma, audit };
  }

  describe('orderDetail', () => {
    const order = {
      id: 'order-1',
      diningSession: { id: 's-1', branchId: 'branch-1', table: null, branch: { id: 'branch-1' } },
      paymentIntent: { id: 'pi-1' },
      payments: [
        { id: 'pay-1', status: 'REFUNDED', amount: new Decimal(500), refundedAmount: new Decimal(350) },
        { id: 'pay-2', status: 'FAILED', amount: new Decimal(500), refundedAmount: new Decimal(0) },
      ],
      ratings: [{ id: 'rating-1', rating: 5 }],
    };

    it('returns the order with a single rating and its audit trail with actors', async () => {
      const { service, prisma } = setup();
      prisma.order.findFirst.mockResolvedValue(order);
      prisma.auditLog.findMany.mockResolvedValue([
        { id: 'log-1', actorId: 'manager-1', action: 'ORDER_CANCELLED' },
        { id: 'log-2', actorId: null, action: 'BILL_PENDING' },
      ]);

      const result = await service.orderDetail(manager, 'order-1');

      expect(result.rating).toEqual({ id: 'rating-1', rating: 5 });
      expect(result).not.toHaveProperty('ratings');
      expect(result.refundableAmount.toString()).toBe('150');
      expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          OR: [
            { resourceType: 'Order', resourceId: 'order-1' },
            { resourceType: 'PaymentIntent', resourceId: 'pi-1' },
          ],
        },
      }));
      expect(result.audit[0].actor).toMatchObject({ id: 'manager-1', firstName: 'Mia' });
      expect(result.audit[1].actor).toBeNull();
    });

    it('returns 404 for an unknown order', async () => {
      const { service, prisma } = setup();
      prisma.order.findFirst.mockResolvedValue(null);
      await expect(service.orderDetail(admin, 'missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses a manager looking at another branch order', async () => {
      const { service, prisma } = setup();
      prisma.order.findFirst.mockResolvedValue({ ...order, diningSession: { ...order.diningSession, branchId: 'branch-2' } });
      await expect(service.orderDetail(manager, 'order-1')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('complaints', () => {
    const complaint = {
      id: 'c-1',
      status: ComplaintStatus.OPEN,
      order: { id: 'order-1', diningSession: { branchId: 'branch-1' } },
    };

    it('changes the status and records who changed it', async () => {
      const { service, prisma, audit } = setup();
      prisma.complaint.findUnique
        .mockResolvedValueOnce(complaint)
        .mockResolvedValueOnce({ ...complaint, status: ComplaintStatus.RESOLVED });

      const result = await service.updateComplaintStatus(manager, 'c-1', ComplaintStatus.RESOLVED);

      expect(prisma.complaint.update).toHaveBeenCalledWith({
        where: { id: 'c-1' },
        data: { status: ComplaintStatus.RESOLVED },
      });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'COMPLAINT_STATUS_CHANGED',
        metadata: { from: ComplaintStatus.OPEN, to: ComplaintStatus.RESOLVED, orderId: 'order-1' },
      }));
      expect(result.status).toBe(ComplaintStatus.RESOLVED);
    });

    it('does nothing when the status is unchanged', async () => {
      const { service, prisma, audit } = setup();
      prisma.complaint.findUnique.mockResolvedValue(complaint);
      await service.updateComplaintStatus(admin, 'c-1', ComplaintStatus.OPEN);
      expect(prisma.complaint.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('refuses a manager from another branch', async () => {
      const { service, prisma } = setup();
      prisma.complaint.findUnique.mockResolvedValue({
        ...complaint, order: { ...complaint.order, diningSession: { branchId: 'branch-2' } },
      });
      await expect(service.complaintDetail(manager, 'c-1')).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('staffDetail', () => {
    const user = {
      id: 'waiter-1',
      firstName: 'Wes',
      lastName: null,
      email: 'w@x',
      phone: null,
      role: UserRole.WAITER,
      isActive: true,
      lastLoginAt: null,
      temporaryPassword: 'Temp-123',
      createdAt: new Date(),
      assignments: [{
        id: 'sa-1',
        branchId: 'branch-1',
        waiterStatus: 'IDLE',
        activeOrders: 0,
        lastAssignedAt: null,
        lastIdleAt: null,
        branch: { id: 'branch-1', code: 'B1', name: 'One' },
      }],
    };

    it('returns the staff list shape plus assignments; admins see the temporary password', async () => {
      const { service, prisma } = setup();
      prisma.user.findFirst.mockResolvedValue(user);
      const result = await service.staffDetail(admin, 'waiter-1');
      expect(result.temporaryPassword).toBe('Temp-123');
      expect(result.branches).toEqual([{ id: 'branch-1', code: 'B1', name: 'One' }]);
      expect(result.assignments[0]).not.toHaveProperty('branchId');
      expect(prisma.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: {
          OR: [
            { actorId: 'waiter-1' },
            { resourceType: 'User', resourceId: 'waiter-1' },
            { resourceType: 'StaffAssignment', resourceId: 'sa-1' },
          ],
        },
      }));
    });

    it('hides the password from managers', async () => {
      const { service, prisma } = setup();
      prisma.user.findFirst.mockResolvedValue(user);
      const result = await service.staffDetail(manager, 'waiter-1');
      expect(result.temporaryPassword).toBeNull();
    });

    it('answers 404 for staff outside the manager branch', async () => {
      const { service, prisma } = setup({
        staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-2' }]) },
      });
      prisma.user.findFirst.mockResolvedValue(user);
      await expect(service.staffDetail(manager, 'waiter-1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
