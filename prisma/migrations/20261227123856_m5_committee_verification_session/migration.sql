-- AlterTable
ALTER TABLE "committee_approval_tokens" ADD COLUMN     "verifiedSessionExpiresAt" TIMESTAMP(3),
ADD COLUMN     "verifiedSessionHash" TEXT;
