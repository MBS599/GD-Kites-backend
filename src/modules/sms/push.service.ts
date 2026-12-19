import { Injectable, Logger } from '@nestjs/common';
import { GoogleAuth } from 'google-auth-library';
import { readFileSync } from 'node:fs';
import { AppConfig } from '../../config/app-config.service';
import { PrismaService } from '../../prisma/prisma.service';
import type { SmsEvent } from './sms.templates';

export interface PushMessage {
  title: string;
  body: string;
  /** Delivered to the app for tap handling (e.g. open this order). */
  data: Record<string, string>;
}

/** Push text per event, from the same variables as the SMS/WhatsApp message. */
const PUSH: Partial<Record<SmsEvent, (v: string[]) => Omit<PushMessage, 'data'>>> = {
  orderPlaced: ([, code, , amount]) => ({ title: 'Order placed', body: `${code} · ₹${amount}. We will confirm it shortly.` }),
  orderConfirmed: ([, code]) => ({ title: 'Order confirmed', body: `${code} is confirmed and being packed.` }),
  driverAssigned: ([, code, , driver]) => ({ title: 'Driver assigned', body: `${driver} will deliver ${code}.` }),
  outForDelivery: ([, code, , driver, , otp]) => ({
    title: 'Out for delivery',
    body: `${code} is on the way with ${driver}. Delivery code: ${otp}`,
  }),
  deliveryOtp: ([otp, code]) => ({ title: 'Delivery code', body: `Code for ${code}: ${otp}. Share it only when you receive your order.` }),
  courierOnTheWay: ([, code, , courier]) => ({ title: 'On the way to the courier', body: `${code} is packed and going to ${courier}.` }),
  courierDropped: ([, code, , courier, docket]) => ({ title: 'Handed to the courier', body: `${code} is at ${courier}. Docket: ${docket}` }),
  orderDelivered: ([, code, , amount]) => ({ title: 'Delivered', body: `${code} delivered (₹${amount}). Thank you!` }),
  orderCancelled: ([, code, , reason]) => ({ title: 'Order cancelled', body: `${code}: ${reason}` }),
  deliveryAssigned: ([, code, name, area]) => ({ title: 'New delivery', body: `${code} for ${name}, ${area}` }),
  deliveryRemoved: ([code]) => ({ title: 'Delivery removed', body: `${code} is no longer assigned to you.` }),
  adminNewOrder: ([code, name, , amount]) => ({ title: 'New order', body: `${code} from ${name} · ₹${amount}` }),
};

const rupees = (v: { toString(): string } | number) => `₹${Math.round(Number(v.toString())).toLocaleString('en-IN')}`;

/** Customer: once, after their first delivery or shop bill. Tap opens the Google review page. */
export function reviewPush(url: string): PushMessage {
  return {
    title: 'How did we do?',
    body: 'Liked our kites and service? Rate GD Kite Center on Google. It takes a few seconds.',
    data: { type: 'review', url },
  };
}

/** Shop staff: a walk-in customer sent an order from the counter QR. */
export function shopRequestPush(requestId: string, name: string, lines: number, total: { toString(): string } | number): PushMessage {
  return {
    title: 'New counter order',
    body: `${name} · ${lines} ${lines === 1 ? 'item' : 'items'} · ${rupees(total)}. Waiting at the counter.`,
    data: { type: 'shopRequest', requestId },
  };
}

/** Customer: billed at the shop counter (paid in cash there). Tap opens the purchase. */
export function shopBillPush(orderId: string, number: number, total: { toString(): string } | number): PushMessage {
  return {
    title: 'Thank you for shopping',
    body: `GD${number} · ${rupees(total)} paid at the shop. Tap to see your bill.`,
    data: { type: 'shopBill', orderId },
  };
}

/** Customer: the shop turned down their counter QR order. */
export function shopRejectedPush(): PushMessage {
  return {
    title: 'Counter order not billed',
    body: 'The shop could not bill your QR order. Please ask at the counter.',
    data: { type: 'shopRejected' },
  };
}

export function pushFor(event: SmsEvent, vars: string[], orderId?: string): PushMessage | null {
  const make = PUSH[event];
  if (!make) return null;
  return { ...make(vars), data: { type: event, ...(orderId ? { orderId } : {}) } };
}

/**
 * Firebase Cloud Messaging (HTTP v1). Free, no per-message cost. Sends to
 * every registered install of a user and forgets tokens Firebase reports as
 * gone (app uninstalled / token rotated). Off when no service account is set.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly auth: GoogleAuth | null = null;
  private readonly projectId: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    config: AppConfig,
  ) {
    const raw = config.get('FIREBASE_SERVICE_ACCOUNT').trim();
    if (!raw) return;
    try {
      const creds = JSON.parse(raw.startsWith('{') ? raw : readFileSync(raw, 'utf8')) as { project_id: string };
      this.projectId = creds.project_id;
      this.auth = new GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });
    } catch (e) {
      this.logger.error(`FIREBASE_SERVICE_ACCOUNT could not be read: ${String(e)} — push notifications are off.`);
    }
  }

  get enabled() {
    return this.auth !== null;
  }

  /** Remember this install for the user (a token moves to whoever signed in last). */
  register(userId: string, token: string, platform: string) {
    return this.prisma.deviceToken.upsert({
      where: { token },
      create: { userId, token, platform },
      update: { userId, platform, lastSeenAt: new Date() },
    });
  }

  unregister(userId: string, token: string) {
    return this.prisma.deviceToken.deleteMany({ where: { userId, token } });
  }

  /** Fire-and-forget: never throws. */
  notifyUser(userId: string, message: PushMessage | null) {
    if (!message || !this.enabled) return;
    void this.sendToUser(userId, message).catch((e) => this.logger.warn(`push: ${String(e)}`));
  }

  /**
   * The same message to many users (e.g. a new offer). Waits until all are sent, a few at a
   * time; returns how many of them have the app with notifications on.
   */
  async notifyUsers(userIds: string[], message: PushMessage) {
    const users = await this.prisma.deviceToken.groupBy({ by: ['userId'], where: { userId: { in: userIds } } });
    if (!this.enabled) return { reachable: users.length, sent: 0 };
    const queue = users.map((u) => u.userId);
    const worker = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        await this.sendToUser(id, message).catch((e) => this.logger.warn(`push: ${String(e)}`));
      }
    };
    await Promise.all(Array.from({ length: 5 }, worker));
    return { reachable: users.length, sent: users.length };
  }

  /**
   * Sends to every install of one user and says how it went: devices tried and how many
   * Firebase accepted. Throws only when no access token can be had (then none were sent).
   */
  async sendCounted(userId: string, message: PushMessage): Promise<{ devices: number; ok: number }> {
    if (!this.enabled) return { devices: 0, ok: 0 };
    return this.sendToUser(userId, message);
  }

  private async sendToUser(userId: string, message: PushMessage) {
    const devices = await this.prisma.deviceToken.findMany({ where: { userId } });
    let ok = 0;
    if (!devices.length) return { devices: 0, ok };
    const client = await this.auth!.getClient();
    const { token: accessToken } = await client.getAccessToken();
    for (const d of devices) {
      const res = await fetch(`https://fcm.googleapis.com/v1/projects/${this.projectId}/messages:send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          message: {
            token: d.token,
            notification: { title: message.title, body: message.body },
            data: message.data,
            android: { priority: 'high', notification: { channel_id: 'orders', sound: 'default' } },
            apns: { payload: { aps: { sound: 'default' } } },
          },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        ok++;
        continue;
      }
      const text = await res.text();
      // App uninstalled or token replaced: stop sending to it.
      if (res.status === 404 || text.includes('UNREGISTERED') || text.includes('registration-token-not-registered')) {
        await this.prisma.deviceToken.delete({ where: { id: d.id } }).catch(() => undefined);
      } else {
        this.logger.warn(`push to ${userId} failed: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
    }
    return { devices: devices.length, ok };
  }
}
