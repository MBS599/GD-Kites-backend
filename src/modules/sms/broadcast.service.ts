import { HttpException, HttpStatus, Injectable, Logger, ServiceUnavailableException, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService, type PushMessage } from './push.service';

/** In-app screens a broadcast can open on tap (the customer app knows these). */
export const BROADCAST_SCREENS = ['home', 'cart', 'orders'] as const;
export type BroadcastScreen = (typeof BROADCAST_SCREENS)[number];

/** Least time between two broadcasts: a double tap, a retry or a second admin can't send it twice. */
export const BROADCAST_COOLDOWN_MS = 5 * 60_000;
/** Customers sent to at a time; progress is saved after each batch. */
export const BROADCAST_BATCH = 200;
/** Parallel sends within a batch. */
const WORKERS = 5;

export interface BroadcastInput {
  title: string;
  body: string;
  screen?: BroadcastScreen | null;
  url?: string | null;
}

/** Customers a broadcast goes to: active, with the app installed (a registered device). */
export const BROADCAST_AUDIENCE = { role: 'CUSTOMER', isActive: true, devices: { some: {} } } as const;

export function broadcastMessage(id: string, b: BroadcastInput): PushMessage {
  const data: Record<string, string> = { type: 'broadcast', broadcastId: id, screen: b.screen || 'home' };
  if (b.url) data.url = b.url;
  return { title: b.title, body: b.body, data };
}

/** Admin → Marketing: a custom push to every customer, sent in the background in batches. */
@Injectable()
export class BroadcastService implements OnModuleInit {
  private readonly log = new Logger('Broadcast');
  /** The running send, for tests (await it to see the end state). */
  running: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
  ) {}

  /** A send cut short by a restart never finishes: say so instead of "sending" forever. */
  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    await this.prisma.pushBroadcast
      .updateMany({
        where: { status: 'sending' },
        data: { status: 'failed', error: 'Stopped by a server restart', finishedAt: new Date() },
      })
      .catch((e) => this.log.error(e));
  }

  /** How many customers and devices a broadcast would reach now, and when the next one is allowed. */
  async audience(now = new Date()) {
    const [customers, devices, s] = await Promise.all([
      this.prisma.user.count({ where: BROADCAST_AUDIENCE }),
      this.prisma.deviceToken.count({ where: { user: BROADCAST_AUDIENCE } }),
      this.prisma.appSettings.findUnique({ where: { id: 1 }, select: { lastBroadcastAt: true } }),
    ]);
    return { customers, devices, enabled: this.push.enabled, nextAllowedAt: this.nextAllowed(s?.lastBroadcastAt ?? null, now) };
  }

  list(take = 30) {
    return this.prisma.pushBroadcast.findMany({ orderBy: { createdAt: 'desc' }, take });
  }

  /** Records the broadcast and starts sending; returns at once with the new record. */
  async send(input: BroadcastInput, by: { id: string; name: string }, now = new Date()) {
    if (!this.push.enabled) throw new ServiceUnavailableException('Push notifications are not set up on the server.');
    await this.prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
    // Claim the slot first, so only one sender goes ahead.
    const claimed = await this.prisma.appSettings.updateMany({
      where: { id: 1, OR: [{ lastBroadcastAt: null }, { lastBroadcastAt: { lte: new Date(now.getTime() - BROADCAST_COOLDOWN_MS) } }] },
      data: { lastBroadcastAt: now },
    });
    if (!claimed.count) {
      const s = await this.prisma.appSettings.findUnique({ where: { id: 1 }, select: { lastBroadcastAt: true } });
      const next = this.nextAllowed(s?.lastBroadcastAt ?? now, now);
      const mins = next ? Math.max(1, Math.ceil((next.getTime() - now.getTime()) / 60_000)) : 1;
      throw new HttpException(
        { message: `A notification was just sent. You can send another in ${mins} min.`, code: 'broadcast_cooldown', nextAllowedAt: next },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const users = await this.prisma.deviceToken.groupBy({ by: ['userId'], where: { user: BROADCAST_AUDIENCE }, _count: { _all: true } });
    const record = await this.prisma.pushBroadcast.create({
      data: {
        title: input.title,
        body: input.body,
        screen: input.screen ?? null,
        url: input.url ?? null,
        sentById: by.id,
        sentByName: by.name,
        targetUsers: users.length,
        targetDevices: users.reduce((n, u) => n + u._count._all, 0),
        ...(users.length ? {} : { status: 'done', finishedAt: now }),
      },
    });
    if (users.length) {
      const message = broadcastMessage(record.id, input);
      const targets = users.map((u) => ({ userId: u.userId, devices: u._count._all }));
      this.running = this.deliver(record.id, targets, message).catch(async (e) => {
        this.log.error(e);
        await this.prisma.pushBroadcast
          .update({ where: { id: record.id }, data: { status: 'failed', error: String(e).slice(0, 300), finishedAt: new Date() } })
          .catch(() => undefined);
      });
    }
    return record;
  }

  private nextAllowed(last: Date | null, now: Date) {
    if (!last) return null;
    const next = new Date(last.getTime() + BROADCAST_COOLDOWN_MS);
    return next > now ? next : null;
  }

  private async deliver(id: string, targets: { userId: string; devices: number }[], message: PushMessage) {
    let sent = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i += BROADCAST_BATCH) {
      const queue = targets.slice(i, i + BROADCAST_BATCH);
      const worker = async () => {
        for (let t = queue.shift(); t; t = queue.shift()) {
          try {
            const r = await this.push.sendCounted(t.userId, message);
            sent += r.ok;
            failed += r.devices - r.ok;
          } catch (e) {
            failed += t.devices;
            this.log.warn(`broadcast to ${t.userId}: ${String(e)}`);
          }
        }
      };
      await Promise.all(Array.from({ length: WORKERS }, worker));
      await this.prisma.pushBroadcast.update({ where: { id }, data: { sentDevices: sent, failedDevices: failed } });
    }
    await this.prisma.pushBroadcast.update({ where: { id }, data: { status: 'done', finishedAt: new Date() } });
    this.log.log(`Broadcast ${id}: ${sent} device(s) reached, ${failed} failed`);
  }
}
