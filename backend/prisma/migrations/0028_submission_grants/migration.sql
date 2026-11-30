-- Record what each approval actually granted, so withdrawing one never takes away access another grant still gives,
-- and still removes books that were later unlinked from the task. Additive only: no existing row loses anything.
ALTER TABLE "TaskSubmission" ADD COLUMN "grantedBookIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "TaskSubmission" ADD COLUMN "grantedExpiresAt" TIMESTAMP(3);

-- Backfill approved requests: the task's books for which this reader has an access row.
UPDATE "TaskSubmission" s SET "grantedBookIds" = ARRAY(
  SELECT tb."bookId" FROM "TaskBook" tb
  JOIN "ReadingAccess" a ON a."bookId" = tb."bookId" AND a."userId" = s."userId"
  WHERE tb."taskId" = s."taskId"
)
WHERE s."status" = 'APPROVED';

-- NULL means "no expiry". An approval gets an end date only when every task-granted row it covers has one.
UPDATE "TaskSubmission" s SET "grantedExpiresAt" = (
  SELECT CASE WHEN bool_or(a."expiresAt" IS NULL) THEN NULL ELSE max(a."expiresAt") END
  FROM "ReadingAccess" a
  WHERE a."userId" = s."userId" AND a."bookId" = ANY(s."grantedBookIds") AND a."source" = 'TASK'
)
WHERE s."status" = 'APPROVED';
