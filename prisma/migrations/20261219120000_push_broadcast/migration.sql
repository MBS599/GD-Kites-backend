-- Custom push to all customers (admin → Marketing).
ALTER TABLE "AppSettings" ADD COLUMN "lastBroadcastAt" TIMESTAMP(3);

CREATE TABLE "PushBroadcast" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "screen" TEXT,
    "url" TEXT,
    "sentById" TEXT,
    "sentByName" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'sending',
    "targetUsers" INTEGER NOT NULL DEFAULT 0,
    "targetDevices" INTEGER NOT NULL DEFAULT 0,
    "sentDevices" INTEGER NOT NULL DEFAULT 0,
    "failedDevices" INTEGER NOT NULL DEFAULT 0,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "PushBroadcast_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PushBroadcast_createdAt_idx" ON "PushBroadcast"("createdAt");
