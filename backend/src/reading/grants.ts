import type { Prisma } from '@prisma/client';

/**
 * A reader has ONE access row per book, but several things can grant it: an ACTIVE mentorship and any number of
 * approved task requests (TaskSubmission.grantedBookIds). Whenever a grant is withdrawn, the row is worked out
 * again from the grants that remain.
 */

/** The later of two expiry dates; null means "never expires" and always wins. */
export const longestExpiry = (a: Date | null, b: Date | null) => (a === null || b === null ? null : a > b ? a : b);

/**
 * Take this FIRST in any transaction that changes what one reader can open. Changes for the same reader then run one
 * at a time: two approvals cannot deadlock on each other's rows, and a withdrawal never decides from stale grants.
 * Released automatically when the transaction ends; other readers are not blocked.
 */
export async function lockReaderGrants(tx: Prisma.TransactionClient, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`grants:${userId}`}))`;
}

/** Opens one book because a task request was approved. Never narrows access the reader already has. */
export async function grantFromTask(tx: Prisma.TransactionClient, userId: string, bookId: string, expiresAt: Date | null, now: Date) {
  const key = { userId_bookId: { userId, bookId } };
  const [mentorship, row] = await Promise.all([
    tx.mentorshipAccess.findUnique({ where: { userId }, select: { status: true } }),
    tx.readingAccess.findUnique({ where: key }),
  ]);
  const open = row?.status === 'ACTIVE' && (row.expiresAt === null || row.expiresAt > now);
  const grant =
    mentorship?.status === 'ACTIVE'
      ? { source: 'MENTORSHIP' as const, expiresAt: null } // a member's access has no end date
      : { source: 'TASK' as const, expiresAt: open ? longestExpiry(row.expiresAt, expiresAt) : expiresAt };
  const data = { status: 'ACTIVE' as const, grantedAt: now, ...grant };
  await tx.readingAccess.upsert({ where: key, update: data, create: { userId, bookId, ...data } });
}

/**
 * Call after withdrawing a grant (and after marking it withdrawn in the same transaction). Only rows that are
 * currently ACTIVE are touched: this never re-opens something that was already closed.
 */
export async function reconcileAccess(tx: Prisma.TransactionClient, userId: string, bookIds: string[]) {
  if (!bookIds.length) return;
  const mentorship = await tx.mentorshipAccess.findUnique({ where: { userId }, select: { status: true } });
  const rows = await tx.readingAccess.findMany({ where: { userId, bookId: { in: bookIds }, status: 'ACTIVE' }, orderBy: { bookId: 'asc' } });
  const approvals = await tx.taskSubmission.findMany({
    where: { userId, status: 'APPROVED', grantedBookIds: { hasSome: bookIds } },
    select: { grantedBookIds: true, grantedExpiresAt: true },
  });

  for (const row of rows) {
    if (mentorship?.status === 'ACTIVE') {
      await tx.readingAccess.update({ where: { id: row.id }, data: { source: 'MENTORSHIP', expiresAt: null } });
      continue;
    }
    const covering = approvals.filter((a) => a.grantedBookIds.includes(row.bookId));
    if (!covering.length) {
      await tx.readingAccess.update({ where: { id: row.id }, data: { status: 'REVOKED' } });
      continue;
    }
    const expiresAt = covering.map((a) => a.grantedExpiresAt).reduce(longestExpiry);
    await tx.readingAccess.update({ where: { id: row.id }, data: { source: 'TASK', expiresAt } });
  }
}
