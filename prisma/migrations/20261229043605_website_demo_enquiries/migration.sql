-- CreateEnum
CREATE TYPE "DemoEnquiryPortfolioSize" AS ENUM ('PORTFOLIO_1_10', 'PORTFOLIO_11_50', 'PORTFOLIO_51_200', 'PORTFOLIO_201_1000', 'PORTFOLIO_1000_PLUS');

-- CreateEnum
CREATE TYPE "DemoEnquiryNotificationStatus" AS ENUM ('PENDING', 'SENT', 'SUPPRESSED', 'NOT_CONFIGURED', 'FAILED');

-- CreateTable
CREATE TABLE "demo_enquiries" (
    "id" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "workEmail" TEXT NOT NULL,
    "companyName" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "portfolioSize" "DemoEnquiryPortfolioSize" NOT NULL,
    "requirements" TEXT,
    "privacyAcknowledgedAt" TIMESTAMP(3) NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "notificationStatus" "DemoEnquiryNotificationStatus" NOT NULL DEFAULT 'PENDING',
    "notificationError" TEXT,
    "notifiedAt" TIMESTAMP(3),
    "sourceIpHash" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "demo_enquiries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "demo_enquiries_reference_key" ON "demo_enquiries"("reference");

-- CreateIndex
CREATE UNIQUE INDEX "demo_enquiries_idempotencyKey_key" ON "demo_enquiries"("idempotencyKey");

-- CreateIndex
CREATE INDEX "demo_enquiries_dedupeKey_createdAt_idx" ON "demo_enquiries"("dedupeKey", "createdAt");

-- CreateIndex
CREATE INDEX "demo_enquiries_createdAt_idx" ON "demo_enquiries"("createdAt");
