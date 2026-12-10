-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_CREATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_UPDATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_INVOICE_CREATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_INVOICE_APPROVED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_INVOICE_VOIDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_PAYMENT_RECORDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_PAYMENT_ALLOCATION_CREATED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_PAYMENT_ALLOCATION_REVERSED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_OPENING_POSITION_RECORDED';
ALTER TYPE "ActivityEventType" ADD VALUE 'SUPPLIER_OPENING_JOURNAL_GENERATED';
