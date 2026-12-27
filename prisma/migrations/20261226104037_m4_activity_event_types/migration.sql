-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_REVISED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_CLARIFICATION_ASKED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_CLARIFICATION_REPLIED';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_ROUND_REMINDER_SENT';
ALTER TYPE "ActivityEventType" ADD VALUE 'QUOTE_ROUND_FOLLOW_UP_CREATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'MAINTENANCE_REQUEST_REJECTED';

