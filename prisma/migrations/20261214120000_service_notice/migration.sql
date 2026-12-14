-- Service notice: an admin message shown at the top of the app (and on the sign-in screen).
ALTER TABLE "AppSettings" ADD COLUMN "noticeText" TEXT;
ALTER TABLE "AppSettings" ADD COLUMN "noticeLevel" TEXT NOT NULL DEFAULT 'WARNING';
ALTER TABLE "AppSettings" ADD COLUMN "noticeAudience" TEXT NOT NULL DEFAULT 'ALL';
ALTER TABLE "AppSettings" ADD COLUMN "noticeUntil" TIMESTAMP(3);
ALTER TABLE "AppSettings" ADD COLUMN "noticeUpdatedAt" TIMESTAMP(3);
