-- AlterEnum
-- Postgres cannot use a newly-added enum value inside the same
-- transaction that added it (needed by the next migration's CHECK
-- constraint), so this migration only adds the two enum values —
-- everything that references them (columns, FK, CHECK constraint) lives
-- in the following migration, 20261225142501_committee_variation_decisions_columns.
ALTER TYPE "CommitteeApprovalOutcome" ADD VALUE 'VARIATION_APPROVED';
ALTER TYPE "CommitteeApprovalOutcome" ADD VALUE 'VARIATION_REJECTED';

ALTER TYPE "CommitteeDecisionType" ADD VALUE 'APPROVE_VARIATION';
ALTER TYPE "CommitteeDecisionType" ADD VALUE 'REJECT_VARIATION';
