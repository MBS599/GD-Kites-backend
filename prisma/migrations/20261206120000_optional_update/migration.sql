-- Optional (skippable) app update, next to the force update.
ALTER TABLE "AppSettings" ADD COLUMN "androidOptionalBuild" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "AppSettings" ADD COLUMN "newBuildsRequired" BOOLEAN NOT NULL DEFAULT true;
