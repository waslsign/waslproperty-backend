-- AlterTable
ALTER TABLE "maintenance_requests" ADD COLUMN     "assignedToUserId" TEXT,
ADD COLUMN     "reportedOnBehalfOfContact" TEXT,
ADD COLUMN     "reportedOnBehalfOfName" TEXT;

-- CreateIndex
CREATE INDEX "maintenance_requests_assignedToUserId_idx" ON "maintenance_requests"("assignedToUserId");

-- AddForeignKey
ALTER TABLE "maintenance_requests" ADD CONSTRAINT "maintenance_requests_assignedToUserId_fkey" FOREIGN KEY ("assignedToUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
