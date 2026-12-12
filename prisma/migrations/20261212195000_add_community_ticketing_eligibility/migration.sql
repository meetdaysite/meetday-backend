-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "buyerPhone" TEXT,
ADD COLUMN     "communityEligibilityId" TEXT;

-- CreateTable
CREATE TABLE "community_event_eligibilities" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "hostProfileId" TEXT NOT NULL,
    "communityCode" TEXT NOT NULL,
    "maxTickets" INTEGER,
    "soldCount" INTEGER NOT NULL DEFAULT 0,
    "isActive" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "community_event_eligibilities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "community_coupon_eligibilities" (
    "id" TEXT NOT NULL,
    "couponId" TEXT NOT NULL,
    "hostProfileId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_coupon_eligibilities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "community_event_eligibilities_eventId_idx" ON "community_event_eligibilities"("eventId");

-- CreateIndex
CREATE UNIQUE INDEX "community_event_eligibilities_eventId_hostProfileId_key" ON "community_event_eligibilities"("eventId", "hostProfileId");

-- CreateIndex
CREATE UNIQUE INDEX "community_event_eligibilities_eventId_communityCode_key" ON "community_event_eligibilities"("eventId", "communityCode");

-- CreateIndex
CREATE UNIQUE INDEX "community_coupon_eligibilities_couponId_hostProfileId_key" ON "community_coupon_eligibilities"("couponId", "hostProfileId");

-- CreateIndex
CREATE INDEX "orders_communityEligibilityId_idx" ON "orders"("communityEligibilityId");

-- AddForeignKey
ALTER TABLE "orders" ADD CONSTRAINT "orders_communityEligibilityId_fkey" FOREIGN KEY ("communityEligibilityId") REFERENCES "community_event_eligibilities"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_event_eligibilities" ADD CONSTRAINT "community_event_eligibilities_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_event_eligibilities" ADD CONSTRAINT "community_event_eligibilities_hostProfileId_fkey" FOREIGN KEY ("hostProfileId") REFERENCES "host_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_coupon_eligibilities" ADD CONSTRAINT "community_coupon_eligibilities_couponId_fkey" FOREIGN KEY ("couponId") REFERENCES "coupons"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_coupon_eligibilities" ADD CONSTRAINT "community_coupon_eligibilities_hostProfileId_fkey" FOREIGN KEY ("hostProfileId") REFERENCES "host_profiles"("id") ON DELETE CASCADE ON UPDATE CASCADE;
