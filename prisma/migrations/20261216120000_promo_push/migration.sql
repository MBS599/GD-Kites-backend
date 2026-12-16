-- Reminder pushes to customers, 3 times a day.
ALTER TABLE "AppSettings" ADD COLUMN "promoPushEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "AppSettings" ADD COLUMN "promoPushSentSlot" TEXT;
