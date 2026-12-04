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

/**
 * Opens books because a task request was approved. Never narrows access the reader already has.
 * A fixed number of queries however many books there are: one round trip per book overran the transaction's
 * 5 second limit on tasks that unlock many books.
 */
export async function grantFromTask(tx: Prisma.TransactionClient, userId: string, bookIds: string[], expiresAt: Date | null, now: Date) {
  if (!bookIds.length) return;
  const mentorship = await tx.mentorshipAccess.findUnique({ where: { userId }, select: { status: true } });
  const rows = await tx.readingAccess.findMany({ where: { userId, bookId: { in: bookIds } } });
  const member = mentorship?.status === 'ACTIVE';
  const grant = {
    status: 'ACTIVE' as const,
    grantedAt: now,
    source: member ? ('MENTORSHIP' as const) : ('TASK' as const),
    expiresAt: member ? null : expiresAt, // a member's access has no end date
  };

  // Books already open for longer than this approval gives keep their own end date.
  const keep = member
    ? []
    : rows
        .filter((r) => r.status === 'ACTIVE' && (r.expiresAt === null || r.expiresAt > now) && longestExpiry(r.expiresAt, expiresAt) === r.expiresAt)
        .map((r) => r.id);
  const replace = rows.map((r) => r.id).filter((id) => !keep.includes(id));

  if (keep.length) await tx.readingAccess.updateMany({ where: { id: { in: keep } }, data: { status: grant.status, grantedAt: now, source: grant.source } });
  if (replace.length) await tx.readingAccess.updateMany({ where: { id: { in: replace } }, data: grant });
  const held = new Set(rows.map((r) => r.bookId));
  const missing = bookIds.filter((bookId) => !held.has(bookId));
  if (missing.length) await tx.readingAccess.createMany({ data: missing.map((bookId) => ({ userId, bookId, ...grant })), skipDuplicates: true });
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
