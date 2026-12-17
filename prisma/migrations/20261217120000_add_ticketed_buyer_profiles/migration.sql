CREATE TABLE IF NOT EXISTS "ticketed_buyer_profiles" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "verifiedEmail" TEXT,
    "verifiedPhone" TEXT,
    "fullName" TEXT,
    "emailVerifiedAt" TIMESTAMP(3),
    "phoneVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ticketed_buyer_profiles_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ticketed_buyer_profiles_userId_key" ON "ticketed_buyer_profiles"("userId");
CREATE UNIQUE INDEX IF NOT EXISTS "ticketed_buyer_profiles_verifiedEmail_key" ON "ticketed_buyer_profiles"("verifiedEmail");
CREATE UNIQUE INDEX IF NOT EXISTS "ticketed_buyer_profiles_verifiedPhone_key" ON "ticketed_buyer_profiles"("verifiedPhone");

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'ticketed_buyer_profiles_userId_fkey'
    ) THEN
        ALTER TABLE "ticketed_buyer_profiles"
        ADD CONSTRAINT "ticketed_buyer_profiles_userId_fkey"
        FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
