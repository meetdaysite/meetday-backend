-- CreateEnum
CREATE TYPE "EventKind" AS ENUM ('HOST_EVENT', 'TICKETED_ONLY');

-- DropForeignKey
ALTER TABLE "events" DROP CONSTRAINT "events_hostProfileId_fkey";

-- AlterTable
ALTER TABLE "events" ADD COLUMN     "kind" "EventKind" NOT NULL DEFAULT 'HOST_EVENT',
ADD COLUMN     "slug" TEXT,
ALTER COLUMN "hostProfileId" DROP NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "events_slug_key" ON "events"("slug");

-- CreateIndex
CREATE INDEX "events_kind_idx" ON "events"("kind");

-- AddForeignKey
ALTER TABLE "events" ADD CONSTRAINT "events_hostProfileId_fkey" FOREIGN KEY ("hostProfileId") REFERENCES "host_profiles"("id") ON DELETE SET NULL ON UPDATE CASCADE;
