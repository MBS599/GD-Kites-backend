-- Cart reminder push.
ALTER TABLE "AppSettings" ADD COLUMN "cartReminderEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AppSettings" ADD COLUMN "cartReminderHours" INTEGER NOT NULL DEFAULT 2;
ALTER TABLE "Cart" ADD COLUMN "remindedAt" TIMESTAMP(3);

-- Festival countdown.
ALTER TABLE "AppSettings" ADD COLUMN "festivalName" TEXT;
ALTER TABLE "AppSettings" ADD COLUMN "festivalDate" TEXT;
ALTER TABLE "AppSettings" ADD COLUMN "festivalText" TEXT;
ALTER TABLE "AppSettings" ADD COLUMN "festivalDays" INTEGER NOT NULL DEFAULT 10;
