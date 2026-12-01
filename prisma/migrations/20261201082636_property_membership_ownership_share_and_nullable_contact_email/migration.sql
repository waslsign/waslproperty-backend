-- AlterTable
ALTER TABLE "property_contacts" ALTER COLUMN "email" DROP NOT NULL;

-- AlterTable
ALTER TABLE "property_memberships" ADD COLUMN     "ownershipSharePercent" DECIMAL(5,2);
