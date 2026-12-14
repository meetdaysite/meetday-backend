-- AlterTable
ALTER TABLE "orders" ADD COLUMN "communityEmailSentAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "orders_status_createdAt_idx" ON "orders"("status", "createdAt");
