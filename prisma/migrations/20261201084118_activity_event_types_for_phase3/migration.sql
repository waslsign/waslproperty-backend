-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'SPACE_REMOVED';
ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_SCHEME_CONFIRMED';
ALTER TYPE "ActivityEventType" ADD VALUE 'ONBOARDING_PEOPLE_CONFIRMED';
