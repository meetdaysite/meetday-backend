-- AlterTable: make hostProfileId nullable for standalone partner pass allocations
-- Strictly additive: existing rows retain hostProfileId, isPartner = false, isComplimentary = false
ALTER TABLE "community_event_eligibilities"
  ALTER COLUMN "hostProfileId" DROP NOT NULL,
  ADD COLUMN "partnerName" TEXT,
  ADD COLUMN "isPartner" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "isComplimentary" BOOLEAN NOT NULL DEFAULT false;
