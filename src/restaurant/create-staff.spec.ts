import { UserRole } from '../generated/prisma/client';
import { RestaurantService } from './restaurant.service';

jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('hashed') }));

describe('RestaurantService.createUser', () => {
  const admin = { sub: 'admin-1', role: UserRole.ADMIN };
  const manager = { sub: 'manager-1', role: UserRole.MANAGER };
  const dto = (role: UserRole, branchId?: string) => ({
    firstName: 'Asha', email: 'asha@xyzz.com', password: 'Temp-12345', role, branchId,
  });

  function setup() {
    const create = jest.fn().mockImplementation(({ data }: { data: { role: UserRole } }) =>
      Promise.resolve({ id: 'user-1', email: 'asha@xyzz.com', firstName: 'Asha', role: data.role }));
    const prisma = {
      user: { create },
      staffAssignment: { findMany: jest.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
      $transaction: jest.fn((fn: (tx: object) => Promise<unknown>): Promise<unknown> => fn(prisma)),
    };
    const audit = { record: jest.fn() };
    const service = new RestaurantService(
      prisma as never, {} as never, audit as never, {} as never, {} as never,
    );
    return { service, create, audit };
  }

  it.each([UserRole.CHEF, UserRole.WAITER])('lets a manager add a %s to their own branch and records it', async (role) => {
    const { service, create, audit } = setup();

    await expect(service.createUser(manager, dto(role, 'branch-1'))).resolves.toMatchObject({ role });

    expect(create).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith({
      actorId: 'manager-1',
      action: 'STAFF_CREATED',
      resourceType: 'User',
      resourceId: 'user-1',
      metadata: { role, branchId: 'branch-1' },
    }, expect.anything());
  });

  it.each([
    [UserRole.MANAGER, 'branch-1'],
    [UserRole.ADMIN, undefined],
  ])('refuses a manager adding a %s', async (role, branchId) => {
    const { service, create } = setup();
    await expect(service.createUser(manager, dto(role, branchId)))
      .rejects.toMatchObject({ status: 403, response: { code: 'ROLE_NOT_ALLOWED' } });
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a manager adding staff to another branch', async () => {
    const { service, create } = setup();
    await expect(service.createUser(manager, dto(UserRole.WAITER, 'branch-2'))).rejects.toMatchObject({
      status: 403, response: { message: 'You can only add staff to your own branch' },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('asks a manager for a branch', async () => {
    const { service } = setup();
    await expect(service.createUser(manager, dto(UserRole.WAITER)))
      .rejects.toMatchObject({ response: { code: 'BRANCH_REQUIRED' } });
  });

  it.each([
    [UserRole.ADMIN, undefined],
    [UserRole.MANAGER, 'branch-2'],
    [UserRole.WAITER, 'branch-2'],
  ])('still lets an admin add a %s anywhere, without an audit entry', async (role, branchId) => {
    const { service, create, audit } = setup();
    await service.createUser(admin, dto(role, branchId));
    expect(create).toHaveBeenCalledTimes(1);
    expect(audit.record).not.toHaveBeenCalled();
  });
});
