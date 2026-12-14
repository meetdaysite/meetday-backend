-- CreateTable
CREATE TABLE "community_event_ticket_caps" (
    "id" TEXT NOT NULL,
    "eligibilityId" TEXT NOT NULL,
    "ticketId" TEXT NOT NULL,
    "maxTickets" INTEGER,
    "soldCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_event_ticket_caps_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "community_event_ticket_caps_ticketId_idx" ON "community_event_ticket_caps"("ticketId");

-- CreateIndex
CREATE UNIQUE INDEX "community_event_ticket_caps_eligibilityId_ticketId_key" ON "community_event_ticket_caps"("eligibilityId", "ticketId");

-- AddForeignKey
ALTER TABLE "community_event_ticket_caps" ADD CONSTRAINT "community_event_ticket_caps_eligibilityId_fkey" FOREIGN KEY ("eligibilityId") REFERENCES "community_event_eligibilities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "community_event_ticket_caps" ADD CONSTRAINT "community_event_ticket_caps_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "event_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Backfill one cap tracking row per existing (eligibility, ticket tier) pair
INSERT INTO "community_event_ticket_caps" ("id", "eligibilityId", "ticketId", "maxTickets", "soldCount", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  e."id",
  t."id",
  NULL,
  COALESCE((
    SELECT SUM(oi."quantity" - oi."cancelledCount")
    FROM "order_items" oi
    INNER JOIN "orders" o ON o."id" = oi."orderId"
    WHERE o."communityEligibilityId" = e."id"
      AND oi."ticketId" = t."id"
      AND o."status"::text IN ('PENDING_PAYMENT', 'CONFIRMED', 'PARTIALLY_REFUNDED')
  ), 0)::integer,
  NOW(),
  NOW()
FROM "community_event_eligibilities" e
INNER JOIN "event_tickets" t ON t."eventId" = e."eventId"
ON CONFLICT ("eligibilityId", "ticketId") DO NOTHING;
