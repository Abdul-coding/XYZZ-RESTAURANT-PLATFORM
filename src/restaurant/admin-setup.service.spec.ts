import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { PaymentIntentStatus, UserRole } from '../generated/prisma/client';
import { AdminSetupService } from './admin-setup.service';

describe('AdminSetupService', () => {
  const admin = { sub: 'admin-1', role: UserRole.ADMIN };
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };

  const pendingBill = {
    id: 'bill-1',
    status: PaymentIntentStatus.PAYMENT_PENDING,
    collectorWaiterId: 'waiter-old',
    diningSessionId: 'session-1',
    diningSession: { branchId: 'branch-1' },
  };

  function setup(overrides: Record<string, unknown> = {}) {
    const tx = {
      paymentIntent: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'bill-1', collectorWaiter: { id: 'waiter-new' } }),
      },
    };
    const prisma = {
      paymentIntent: { findUnique: jest.fn().mockResolvedValue(pendingBill) },
      staffAssignment: {
        findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]),
        findUnique: jest.fn().mockResolvedValue({
          user: { role: UserRole.WAITER, isActive: true, deletedAt: null },
        }),
      },
      branch: {
        findFirst: jest.fn().mockResolvedValue({ id: 'branch-1' }),
        update: jest.fn().mockImplementation(({ data }) => ({ id: 'branch-1', ...data })),
      },
      taxConfiguration: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(({ data }) => ({ id: 'tax-1', ...data })),
      },
      offer: {
        findMany: jest.fn().mockResolvedValue([]),
        create: jest.fn().mockImplementation(({ data }) => ({ id: 'offer-1', ...data })),
      },
      $transaction: jest.fn().mockImplementation((fn: (client: typeof tx) => unknown) => fn(tx)),
      ...overrides,
    };
    const audit = { record: jest.fn() };
    const waiterAssignment = {
      releaseWaiter: jest.fn(),
      assignSpecificWaiter: jest.fn().mockResolvedValue({}),
    };
    const events = { publish: jest.fn() };
    const service = new AdminSetupService(
      prisma as never, audit as never, waiterAssignment as never, events as never,
    );
    return { service, prisma, tx, audit, waiterAssignment, events };
  }

  describe('cancelBill', () => {
    it('cancels a pending bill, frees the waiter, audits and notifies', async () => {
      const { service, tx, audit, waiterAssignment, events } = setup();

      const result = await service.cancelBill(manager, 'bill-1');

      expect(result).toEqual({ id: 'bill-1', status: PaymentIntentStatus.CANCELLED });
      expect(tx.paymentIntent.updateMany).toHaveBeenCalledWith({
        where: { id: 'bill-1', status: PaymentIntentStatus.PAYMENT_PENDING },
        data: { status: PaymentIntentStatus.CANCELLED },
      });
      expect(waiterAssignment.releaseWaiter).toHaveBeenCalledWith('waiter-old', 'branch-1', tx);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        actorId: 'manager-1', action: 'BILL_CANCELLED', resourceId: 'bill-1',
      }), tx);
      expect(events.publish).toHaveBeenCalledWith('waiter:waiter-old', 'bill.cancelled', result);
      expect(events.publish).toHaveBeenCalledWith('session:session-1', 'bill.cancelled', result);
    });

    it('refuses a bill that is already paid', async () => {
      const { service } = setup({
        paymentIntent: {
          findUnique: jest.fn().mockResolvedValue({ ...pendingBill, status: PaymentIntentStatus.PAYMENT_SUCCESS }),
        },
      });
      await expect(service.cancelBill(admin, 'bill-1')).rejects.toBeInstanceOf(ConflictException);
    });

    it('refuses a manager from another branch', async () => {
      const { service } = setup({
        staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-2' }]) },
      });
      await expect(service.cancelBill(manager, 'bill-1')).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('reports a conflict if the bill was collected in the meantime', async () => {
      const { service, tx, waiterAssignment } = setup();
      tx.paymentIntent.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.cancelBill(admin, 'bill-1')).rejects.toBeInstanceOf(ConflictException);
      expect(waiterAssignment.releaseWaiter).not.toHaveBeenCalled();
    });
  });

  describe('reassignBill', () => {
    it('moves the bill, releases the old waiter and engages the new one', async () => {
      const { service, tx, waiterAssignment, events, audit } = setup();

      const result = await service.reassignBill(admin, 'bill-1', 'waiter-new');

      expect(tx.paymentIntent.updateMany).toHaveBeenCalledWith({
        where: { id: 'bill-1', status: PaymentIntentStatus.PAYMENT_PENDING, collectorWaiterId: 'waiter-old' },
        data: { collectorWaiterId: 'waiter-new' },
      });
      expect(waiterAssignment.releaseWaiter).toHaveBeenCalledWith('waiter-old', 'branch-1', tx);
      expect(waiterAssignment.assignSpecificWaiter).toHaveBeenCalledWith('waiter-new', 'branch-1', tx);
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'BILL_REASSIGNED',
        metadata: expect.objectContaining({ from: 'waiter-old', to: 'waiter-new' }),
      }), tx);
      expect(events.publish).toHaveBeenCalledWith('waiter:waiter-new', 'bill.pending', result);
      expect(events.publish).toHaveBeenCalledWith('waiter:waiter-old', 'bill.reassigned', expect.anything());
    });

    it('refuses the same waiter', async () => {
      const { service } = setup();
      await expect(service.reassignBill(admin, 'bill-1', 'waiter-old')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('refuses a waiter who is not at the bill branch or is inactive', async () => {
      const { service, prisma } = setup();
      prisma.staffAssignment.findUnique.mockResolvedValueOnce(null);
      await expect(service.reassignBill(admin, 'bill-1', 'waiter-x')).rejects.toBeInstanceOf(BadRequestException);
      prisma.staffAssignment.findUnique.mockResolvedValueOnce({
        user: { role: UserRole.WAITER, isActive: false, deletedAt: null },
      });
      await expect(service.reassignBill(admin, 'bill-1', 'waiter-x')).rejects.toBeInstanceOf(BadRequestException);
      prisma.staffAssignment.findUnique.mockResolvedValueOnce({
        user: { role: UserRole.CHEF, isActive: true, deletedAt: null },
      });
      await expect(service.reassignBill(admin, 'bill-1', 'chef-1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('turns a locked waiter row into a retryable conflict', async () => {
      const { service, waiterAssignment } = setup();
      waiterAssignment.assignSpecificWaiter.mockRejectedValue(new Error('Waiter is not assigned to this branch'));
      await expect(service.reassignBill(admin, 'bill-1', 'waiter-new')).rejects.toMatchObject({
        response: { code: 'WAITER_BUSY' },
      });
    });
  });

  describe('taxes', () => {
    it('lists platform-wide taxes together with the manager branch taxes', async () => {
      const { service, prisma } = setup();
      await service.listTaxConfigurations(manager, {});
      expect(prisma.taxConfiguration.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { OR: [{ branchId: null }, { branchId: { in: ['branch-1'] } }] },
      }));
    });

    it('lists every tax for an admin without a branch filter', async () => {
      const { service, prisma } = setup();
      await service.listTaxConfigurations(admin, {});
      expect(prisma.taxConfiguration.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: undefined }));
    });

    it('creates a platform-wide tax and audits it', async () => {
      const { service, prisma, audit } = setup();
      const tax = await service.createTaxConfiguration(admin, { name: 'GST', percentage: 5 });
      expect(prisma.branch.findFirst).not.toHaveBeenCalled();
      expect(tax).toMatchObject({ name: 'GST', percentage: 5, branchId: null, isActive: true, validUntil: null });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'TAX_CONFIGURATION_CREATED' }));
    });

    it('rejects an end date before the start date', async () => {
      const { service } = setup();
      await expect(service.createTaxConfiguration(admin, {
        name: 'GST', percentage: 5, validFrom: '2026-12-10T00:00:00.000Z', validUntil: '2026-12-01T00:00:00.000Z',
      })).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('offers', () => {
    const offer = {
      branchId: 'branch-1',
      title: 'Lunch',
      discountPercentage: 10,
      validFrom: '2026-12-16T06:30:00.000Z',
      validTo: '2026-12-31T09:30:00.000Z',
    };

    it('lets a manager create an offer for their branch, storing the datetimes as sent', async () => {
      const { service } = setup();
      const created = await service.createOffer(manager, offer);
      expect(created).toMatchObject({
        branchId: 'branch-1',
        validFrom: new Date(offer.validFrom),
        validTo: new Date(offer.validTo),
        isActive: true,
        description: null,
      });
    });

    it('refuses a manager creating an offer for another branch', async () => {
      const { service } = setup();
      await expect(service.createOffer(manager, { ...offer, branchId: 'branch-2' }))
        .rejects.toBeInstanceOf(ForbiddenException);
    });

    it('rejects validTo before validFrom', async () => {
      const { service } = setup();
      await expect(service.createOffer(admin, { ...offer, validTo: '2026-12-01T00:00:00.000Z' }))
        .rejects.toBeInstanceOf(BadRequestException);
    });

    it('hides deleted offers and scopes managers to their branches', async () => {
      const { service, prisma } = setup();
      await service.listOffers(manager, {});
      expect(prisma.offer.findMany).toHaveBeenCalledWith(expect.objectContaining({
        where: { deletedAt: null, branchId: { in: ['branch-1'] } },
      }));
    });
  });

  describe('updateBranch', () => {
    it('updates only the fields sent, clears an empty address, and audits', async () => {
      const { service, prisma, audit } = setup();
      await service.updateBranch(admin, 'branch-1', { name: 'New name', address: '  ', latitude: null });
      expect(prisma.branch.update).toHaveBeenCalledWith({
        where: { id: 'branch-1' },
        data: { name: 'New name', address: null, latitude: null },
      });
      expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
        action: 'BRANCH_UPDATED',
        metadata: { fields: ['name', 'address', 'latitude'] },
      }));
    });

    it('rejects an empty update', async () => {
      const { service } = setup();
      await expect(service.updateBranch(admin, 'branch-1', {})).rejects.toBeInstanceOf(BadRequestException);
    });
  });
});
