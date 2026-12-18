import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { UserRole } from '../generated/prisma/client';
import { PrismaService } from '../database/prisma.service';

export type StaffActor = { sub: string; role: UserRole };

export const actorSelect = { id: true, firstName: true, lastName: true } as const;
export const branchSelect = { id: true, code: true, name: true } as const;
export const customerSelect = { id: true, name: true, phone: true, email: true } as const;

export function notFound(message: string): never {
  throw new NotFoundException({ code: 'NOT_FOUND', message });
}

/**
 * Branch ids a staff member may see.
 * Admin: `undefined` (every branch) unless a branch was requested.
 * Manager: their assigned branches, or the requested one if they hold it.
 */
export async function resolveBranchScope(
  prisma: PrismaService,
  actor: StaffActor,
  requested?: string,
): Promise<string[] | undefined> {
  if (actor.role === UserRole.ADMIN) return requested ? [requested] : undefined;
  const allowed = await assignedBranchIds(prisma, actor.sub);
  if (requested && !allowed.includes(requested)) {
    throw new ForbiddenException({
      code: 'FORBIDDEN',
      message: 'You can only view data from your assigned branches',
    });
  }
  return requested ? [requested] : allowed;
}

/** Throws unless the actor may act on the given branch. Admins may act on any branch. */
export async function assertBranchInScope(
  prisma: PrismaService,
  actor: StaffActor,
  branchId: string | null | undefined,
  message = 'You can only manage your own branch',
) {
  if (actor.role === UserRole.ADMIN) return;
  const allowed = await assignedBranchIds(prisma, actor.sub);
  if (!branchId || !allowed.includes(branchId)) {
    throw new ForbiddenException({ code: 'FORBIDDEN', message });
  }
}

export async function assignedBranchIds(prisma: PrismaService, userId: string) {
  const assignments = await prisma.staffAssignment.findMany({
    where: { userId },
    select: { branchId: true },
  });
  return assignments.map((assignment) => assignment.branchId);
}

type RawAuditLog = { actorId: string | null };

/** AuditLog has no relation to User, so actors are looked up and attached by id. */
export async function withAuditActors<T extends RawAuditLog>(prisma: PrismaService, logs: T[]) {
  const actorIds = [...new Set(logs.flatMap((log) => (log.actorId ? [log.actorId] : [])))];
  const actors = actorIds.length
    ? await prisma.user.findMany({
        where: { id: { in: actorIds } },
        select: { id: true, firstName: true, lastName: true, email: true, role: true },
      })
    : [];
  const byId = new Map(actors.map((actor) => [actor.id, actor]));
  return logs.map((log) => ({ ...log, actor: log.actorId ? byId.get(log.actorId) ?? null : null }));
}
