-- AlterTable
ALTER TABLE "space_deals"
ADD COLUMN "paymentStatus" "SponsorshipDealPaymentStatus" NOT NULL DEFAULT 'UNPAID',
ADD COLUMN "paymentMode" "SponsorshipDealPaymentMode",
ADD COLUMN "platformFeeAmount" DECIMAL(65,30),
ADD COLUMN "transactionFeeAmount" DECIMAL(65,30),
ADD COLUMN "taxAmount" DECIMAL(65,30),
ADD COLUMN "totalAmount" DECIMAL(65,30),
ADD COLUMN "paymentExpiresAt" TIMESTAMP(3),
ADD COLUMN "razorpayOrderId" TEXT,
ADD COLUMN "razorpayPaymentId" TEXT,
ADD COLUMN "paidAt" TIMESTAMP(3),
ADD COLUMN "invoicePdfKey" TEXT;

-- AlterTable
ALTER TABLE "brand_community_collaboration_deals"
ADD COLUMN "paymentStatus" "SponsorshipDealPaymentStatus" NOT NULL DEFAULT 'UNPAID',
ADD COLUMN "paymentMode" "SponsorshipDealPaymentMode",
ADD COLUMN "platformFeeAmount" DECIMAL(65,30),
ADD COLUMN "transactionFeeAmount" DECIMAL(65,30),
ADD COLUMN "taxAmount" DECIMAL(65,30),
ADD COLUMN "totalAmount" DECIMAL(65,30),
ADD COLUMN "paymentExpiresAt" TIMESTAMP(3),
ADD COLUMN "razorpayOrderId" TEXT,
ADD COLUMN "razorpayPaymentId" TEXT,
ADD COLUMN "paidAt" TIMESTAMP(3),
ADD COLUMN "invoicePdfKey" TEXT;
