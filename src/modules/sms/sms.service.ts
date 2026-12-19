import { Injectable, Logger } from '@nestjs/common';
import type { Product, User } from '@prisma/client';
import { AppConfig } from '../../config/app-config.service';
import { orderCode, type FullOrder } from '../../common/serializers';
import { PrismaService } from '../../prisma/prisma.service';
import {
  LogSmsProvider,
  SmsProviderError,
  WhatsAppProvider,
  WhatsAppWebProvider,
  type SmsDocument,
  type SmsProvider,
} from './sms.providers';
import { WhatsAppWebSession } from './whatsapp-web.session';
import { clipVars, maskSecret, PLAY_STORE_URL, renderSms, secretVarOf, SMS_EVENTS, type SmsEvent } from './sms.templates';
import { renderWhatsApp } from './whatsapp.templates';
import { pushFor, PushService, reviewPush } from './push.service';

interface Job {
  event: SmsEvent;
  to: string;
  vars: (string | number)[];
  userId?: string;
  orderId?: string;
  /** Sent with the message (the bill PDF); never stored. */
  document?: SmsDocument;
}

/** Same text to the same number within this window is sent once (retries, double taps). */
const DEDUPE_MS = 10 * 60_000;
const RETRY_DELAYS_MS = [2_000, 8_000];

/**
 * Messages (WhatsApp) and push notifications for customers, drivers and
 * admins. Sending is fire-and-forget: it never blocks or fails the business
 * action that caused it, and every message attempt is recorded in SmsMessage.
 */
@Injectable()
export class SmsService {
  private readonly logger = new Logger(SmsService.name);
  readonly provider: SmsProvider;
  private queue: Promise<void> = Promise.resolve();
  /** Testing: only these numbers get messages (empty = everyone). */
  private readonly allowlist: Set<string>;

  constructor(
    private readonly prisma: PrismaService,
    config: AppConfig,
    private readonly pushService: PushService,
    private readonly webSession: WhatsAppWebSession,
  ) {
    this.provider = (() => {
      switch (config.get('MESSAGING_PROVIDER')) {
        case 'wwebjs':
          return new WhatsAppWebProvider(webSession);
        case 'whatsapp':
          return new WhatsAppProvider(
            config.get('WHATSAPP_TOKEN'),
            config.get('WHATSAPP_PHONE_NUMBER_ID'),
            config.get('WHATSAPP_LANG'),
            config.get('WHATSAPP_API_VERSION'),
          );
        default:
          return new LogSmsProvider((line) => this.logger.log(line));
      }
    })();
    this.allowlist = new Set(
      config
        .get('MESSAGING_ALLOWLIST')
        .map((n) => normalizeIndianMobile(n))
        .filter((n): n is string => !!n),
    );
  }

  /**
   * Is the number (91XXXXXXXXXX) on WhatsApp? Only known when messages go through WhatsApp Web;
   * null otherwise or when WhatsApp isn't connected. A "yes" is kept for a day; a "no" only for
   * 10 minutes, since WhatsApp Web sometimes wrongly says no and the customer will try again.
   */
  async isOnWhatsApp(phone: string): Promise<boolean | null> {
    if (this.provider.name !== 'wwebjs') return null;
    const hit = this.waChecks.get(phone);
    if (hit && hit.at > Date.now() - (hit.on ? 24 * 3600_000 : 10 * 60_000)) return hit.on;
    const on = await this.webSession.isOnWhatsApp(phone);
    if (on !== null) {
      if (this.waChecks.size > 5000) this.waChecks.clear();
      this.waChecks.set(phone, { on, at: Date.now() });
    }
    return on;
  }
  private readonly waChecks = new Map<string, { on: boolean; at: number }>();

  /** Setup overview for the admin Settings screen (no secrets). */
  status() {
    return {
      provider: this.provider.name,
      live: this.provider.name !== 'log',
      allowlist: [...this.allowlist],
      pushEnabled: this.pushService.enabled,
      events: SMS_EVENTS.map((event) => ({ event })),
    };
  }

  /** Waits until queued messages are processed (tests, graceful shutdown). */
  async drain() {
    // Jobs can queue follow-up jobs (recipient lookup → send), so wait until stable.
    let current: Promise<void>;
    do {
      current = this.queue;
      await current;
    } while (current !== this.queue);
  }

  // ------------------------------------------------------------ events

  orderPlaced(o: FullOrder) {
    const code = orderCode(o.number);
    const items = itemsLine(o.items);
    this.toCustomer(o, 'orderPlaced', [firstName(o.contactName), code, items, money(o.total), placeOf(o)]);
    this.toAdmins('adminNewOrder', [code, o.contactName, items, money(o.total), o.addrArea], o.id);
  }

  orderConfirmed(o: FullOrder) {
    this.toCustomer(o, 'orderConfirmed', [firstName(o.contactName), orderCode(o.number), itemsLine(o.items), money(o.total)]);
  }

  /** New driver told, customer told who is coming, a replaced driver told it is gone. */
  driverAssigned(o: FullOrder, previousDriverId: string | null) {
    const d = o.delivery?.driver;
    if (!d) return;
    const code = orderCode(o.number);
    this.later(async () =>
      this.toCustomer(o, 'driverAssigned', [
        firstName(o.contactName),
        code,
        itemsLine(o.items),
        d.user.name,
        await this.driverContact(d.user),
      ]),
    );
    // The owner delivering themselves already knows (they assigned it).
    if (d.user.role !== 'ADMIN') {
      this.toUser(d.user, 'deliveryAssigned', [firstName(d.user.name), code, o.contactName, o.addrArea, itemsLine(o.items)], o.id);
    }
    if (previousDriverId && previousDriverId !== d.id) this.toDriverId(previousDriverId, 'deliveryRemoved', [code], o.id);
  }

  /** Includes the delivery handover OTP the customer gives the driver. */
  outForDelivery(o: FullOrder, otp: string) {
    const d = o.delivery?.driver;
    if (!d) return;
    this.later(async () =>
      this.toCustomer(o, 'outForDelivery', [
        firstName(o.contactName),
        orderCode(o.number),
        itemsLine(o.items),
        d.user.name,
        await this.driverContact(d.user),
        otp,
      ]),
    );
  }

  /**
   * The number the customer can call about the delivery: the driver's, else (e.g. the
   * owner delivering, signed in with Google) the shop's WhatsApp number.
   */
  private async driverContact(u: Pick<User, 'phone' | 'phoneVerified'>): Promise<string> {
    if (u.phone?.trim()) return u.phone.trim();
    if (u.phoneVerified) return `+${u.phoneVerified.slice(0, 2)} ${u.phoneVerified.slice(2, 7)} ${u.phoneVerified.slice(7)}`;
    const s = await this.prisma.appSettings.findUnique({ where: { id: 1 }, select: { whatsappNumber: true } });
    const n = s?.whatsappNumber;
    return n ? `+${n.slice(0, 2)} ${n.slice(2, 7)} ${n.slice(7)}` : 'via GD Kite Center';
  }

  /** Customer asked for the delivery OTP again: sent even if they turned SMS updates off. */
  deliveryOtp(o: Pick<FullOrder, 'id' | 'number' | 'customerId' | 'contactPhone'>, otp: string) {
    this.push(o.customerId, 'deliveryOtp', [otp, orderCode(o.number)], o.id);
    this.later(async () => {
      const customer = await this.prisma.user.findUnique({ where: { id: o.customerId } });
      this.enqueue({
        event: 'deliveryOtp',
        to: o.contactPhone || customer?.phone || '',
        vars: [otp, orderCode(o.number)],
        userId: o.customerId,
        orderId: o.id,
      });
    });
  }

  /**
   * Sign-in code. Sent right away (not behind other queued SMS); the code is
   * never written to the SMS log. Resolves once the gateway accepted or failed.
   */
  async loginOtp(to: string, code: string) {
    const m = await this.process({ event: 'loginOtp', to, vars: [code] }, { dedupe: false });
    return { status: m.status, error: m.error ?? null };
  }

  /** Courier drop-off started (no handover code: the customer isn't at the courier office). */
  courierOnTheWay(o: FullOrder) {
    const d = o.delivery?.driver;
    this.toCustomer(o, 'courierOnTheWay', [
      firstName(o.contactName),
      orderCode(o.number),
      itemsLine(o.items),
      o.courierName ?? 'the courier office',
      d?.user.name ?? 'our driver',
    ]);
  }

  /** Parcel handed to the courier, with the docket number when the driver entered one. */
  courierDropped(o: FullOrder) {
    this.toCustomer(o, 'courierDropped', [
      firstName(o.contactName),
      orderCode(o.number),
      itemsLine(o.items),
      o.courierName ?? 'the courier office',
      o.courierDocket ?? 'see the photo in your GD Kites app',
    ]);
  }

  orderDelivered(o: FullOrder) {
    this.toCustomer(o, 'orderDelivered', [firstName(o.contactName), orderCode(o.number), itemsLine(o.items), money(o.total)]);
  }

  /**
   * The bill PDF on WhatsApp, to the delivery contact number (else the account phone).
   * After delivery it is queued like other messages (respects "messages off"); the admin's
   * "Resend on WhatsApp" waits for the result and always sends.
   */
  async orderBill(o: FullOrder, pdf: SmsDocument, opts: { wait?: boolean; userId?: string } = {}) {
    const customer = await this.prisma.user.findUnique({ where: { id: o.customerId } });
    const name = customer?.name.trim() ? customer.name : o.contactName;
    const job: Job = {
      event: 'orderBill',
      to: o.contactPhone || customer?.phone || '',
      vars: [firstName(name), orderCode(o.number), money(o.total)],
      userId: customer?.id,
      orderId: o.id,
      document: pdf,
    };
    if (!opts.wait) {
      if (customer?.smsEnabled) this.enqueue(job);
      return null;
    }
    const to = normalizeIndianMobile(job.to);
    if (!to) return this.record(job, 'SKIPPED', 'Invalid Indian mobile number');
    return this.process({ ...job, to }, { dedupe: false });
  }

  orderCancelled(o: FullOrder, reason: string, revokedDriverId: string | null) {
    const code = orderCode(o.number);
    this.toCustomer(o, 'orderCancelled', [firstName(o.contactName), code, itemsLine(o.items), reason]);
    if (revokedDriverId) this.toDriverId(revokedDriverId, 'deliveryRemoved', [code], o.id);
  }

  driverWelcome(user: User) {
    this.toUser(user, 'driverWelcome', [firstName(user.name), user.email ?? 'your mobile number']);
  }

  /** The nightly sales summary to the owner's number(s); waits for each result. */
  async dailySummary(to: string[], vars: (string | number)[]) {
    const results = [];
    for (const raw of to) {
      const n = normalizeIndianMobile(raw);
      const job: Job = { event: 'dailySummary', to: n ?? raw, vars };
      results.push(n ? await this.process(job, { dedupe: false }) : await this.record(job, 'SKIPPED', 'Invalid Indian mobile number'));
    }
    return results;
  }

  /**
   * Once per customer, after their first delivered order or shop bill (called after the bill):
   * a push and a WhatsApp message asking for a Google review. Off while no review link is set;
   * the WhatsApp part respects "messages off". Marked first, so it is never sent twice.
   */
  async askForReview(customerId: string, contactPhone?: string | null) {
    const s = await this.prisma.appSettings.findUnique({ where: { id: 1 }, select: { googleReviewUrl: true } });
    const url = s?.googleReviewUrl?.trim();
    if (!url) return;
    const marked = await this.prisma.user.updateMany({
      where: { id: customerId, role: 'CUSTOMER', isActive: true, reviewAskedAt: null },
      data: { reviewAskedAt: new Date() },
    });
    if (marked.count === 0) return;
    const customer = await this.prisma.user.findUniqueOrThrow({ where: { id: customerId } });
    this.pushService.notifyUser(customer.id, reviewPush(url));
    if (!customer.smsEnabled) return;
    this.enqueue({
      event: 'reviewRequest',
      to: contactPhone || customer.phone || '',
      vars: [firstName(customer.name), url],
      userId: customer.id,
    });
  }

  /**
   * After a shop-counter bill that created the customer's account: tells them an account now
   * exists for this number, so they sign in to the app with it (and add their email there)
   * instead of signing up again. Sent after the bill; respects "messages off".
   */
  async shopAccountCreated(customerId: string, contactPhone?: string | null) {
    const customer = await this.prisma.user.findUnique({ where: { id: customerId } });
    if (!customer || customer.role !== 'CUSTOMER' || !customer.smsEnabled) return;
    const to = contactPhone || customer.phone || '';
    const n = normalizeIndianMobile(to);
    this.enqueue({
      event: 'shopAccountCreated',
      to,
      vars: [firstName(customer.name), n ? `+91 ${n.slice(2, 7)} ${n.slice(7)}` : to, PLAY_STORE_URL],
      userId: customer.id,
    });
  }

  /** Admin test from Settings; bypasses dedupe and opt-out, waits for the result. */
  async sendTest(phone: string, userId: string) {
    const to = normalizeIndianMobile(phone);
    if (!to) return this.record({ event: 'test', to: phone, vars: [], userId }, 'SKIPPED', 'Invalid Indian mobile number');
    return this.process({ event: 'test', to, vars: [], userId }, { dedupe: false });
  }

  /**
   * Admin "Resend" from the message log: the same text to the same number again, now, waiting
   * for WhatsApp's answer (e.g. after WhatsApp was reconnected). Bypasses dedupe and "messages off".
   * The result is a new log row; the old one stays as it was.
   */
  async resend(id: string) {
    const m = await this.prisma.smsMessage.findUnique({ where: { id } });
    if (!m) return null;
    const why = m.event === 'orderBill' ? 'The bill is resent from its order.' : resendBlocked(m.event, this.provider.name);
    if (why) throw new ResendBlockedError(why);
    const job: Job = { event: m.event as SmsEvent, to: m.to, vars: [], userId: m.userId ?? undefined, orderId: m.orderId ?? undefined };
    const to = normalizeIndianMobile(m.to);
    if (!to) return this.record(job, 'SKIPPED', 'Invalid Indian mobile number', m.body);
    if (this.allowlist.size && !this.allowlist.has(to)) {
      return this.record({ ...job, to }, 'SKIPPED', 'Testing allowlist: number not in MESSAGING_ALLOWLIST', m.body);
    }
    return this.deliver({ ...job, to }, [], m.body, m.body);
  }

  // ------------------------------------------------------------ recipients

  /** Push (free, always) plus WhatsApp/SMS (unless the user turned messages off). */
  private push(userId: string, event: SmsEvent, vars: Job['vars'], orderId?: string) {
    this.pushService.notifyUser(userId, pushFor(event, clipVars(event, vars), orderId));
  }

  private toCustomer(o: FullOrder, event: SmsEvent, vars: Job['vars']) {
    this.push(o.customerId, event, vars, o.id);
    this.later(async () => {
      const customer = await this.prisma.user.findUnique({ where: { id: o.customerId } });
      if (!customer?.smsEnabled) return;
      // Greet the person who ordered by their own first name ("Hi Mayur"), not the shop
      // name on the delivery address.
      const greeted = GREETS_BY_NAME.has(event) && customer.name.trim() ? [firstName(customer.name), ...vars.slice(1)] : vars;
      // The delivery contact number given at checkout, else the account phone.
      this.enqueue({ event, to: o.contactPhone || customer.phone || '', vars: greeted, userId: customer.id, orderId: o.id });
    });
  }

  private toUser(user: Pick<User, 'id' | 'phone' | 'smsEnabled' | 'isActive'>, event: SmsEvent, vars: Job['vars'], orderId?: string) {
    if (!user.isActive) return;
    this.push(user.id, event, vars, orderId);
    if (!user.smsEnabled || !user.phone) return;
    this.enqueue({ event, to: user.phone, vars, userId: user.id, orderId });
  }

  private toDriverId(driverId: string, event: SmsEvent, vars: Job['vars'], orderId?: string) {
    this.later(async () => {
      const d = await this.prisma.driverProfile.findUnique({ where: { id: driverId }, include: { user: true } });
      if (d) this.toUser(d.user, event, vars, orderId);
    });
  }

  private toAdmins(event: SmsEvent, vars: Job['vars'], orderId?: string) {
    this.later(async () => {
      const admins = await this.prisma.user.findMany({ where: { role: 'ADMIN', isActive: true } });
      for (const a of admins) this.toUser(a, event, vars, orderId);
    });
  }

  // ------------------------------------------------------------ queue

  private later(fn: () => Promise<void>) {
    this.queue = this.queue.then(fn).catch((e) => this.logger.warn(`sms: ${String(e)}`));
  }

  private enqueue(job: Job) {
    this.later(async () => {
      const to = normalizeIndianMobile(job.to);
      if (!to) {
        await this.record(job, 'SKIPPED', 'Invalid Indian mobile number');
        return;
      }
      await this.process({ ...job, to }, { dedupe: true });
    });
  }

  private async process(job: Job, opts: { dedupe: boolean }) {
    if (this.allowlist.size && !this.allowlist.has(job.to)) {
      return this.record(job, 'SKIPPED', 'Testing allowlist: number not in MESSAGING_ALLOWLIST');
    }
    const vars = clipVars(job.event, job.vars);
    const text = this.render(job.event, vars);
    // What we store: one-time codes masked.
    const logText = this.render(job.event, vars, true) + (job.document ? ` [attached ${job.document.filename}]` : '');

    if (opts.dedupe) {
      const dup = await this.prisma.smsMessage.findFirst({
        where: {
          to: job.to,
          orderId: job.orderId ?? null,
          body: logText,
          status: { in: ['SENT', 'LOGGED'] },
          createdAt: { gte: new Date(Date.now() - DEDUPE_MS) },
        },
      });
      if (dup) return dup;
    }

    return this.deliver(job, vars, text, logText);
  }

  /** Sends with retries on passing failures and records the outcome. */
  private async deliver(job: Job, vars: string[], text: string, logText: string) {
    const live = this.provider.name !== 'log';
    for (let attempt = 0; ; attempt++) {
      try {
        const { ref } = await this.provider.send({ event: job.event, to: job.to, vars, text, document: job.document });
        return this.record(job, live ? 'SENT' : 'LOGGED', null, logText, ref);
      } catch (e) {
        const retryable = e instanceof SmsProviderError && e.retryable;
        if (!retryable || attempt >= RETRY_DELAYS_MS.length) {
          this.logger.warn(`SMS ${job.event} to ${mask(job.to)} failed: ${String(e)}`);
          return this.record(job, 'FAILED', String(e instanceof Error ? e.message : e).slice(0, 300), logText);
        }
        await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      }
    }
  }

  /** The message as the recipient sees it on this channel; `masked` hides one-time codes (for the log). */
  private render(event: SmsEvent, vars: string[], masked = false) {
    const shown = masked ? maskSecret(event, vars) : vars;
    return this.provider.name === 'log' ? renderSms(event, shown) : renderWhatsApp(event, shown);
  }

  private record(
    job: Job,
    status: 'SENT' | 'LOGGED' | 'FAILED' | 'SKIPPED',
    error: string | null,
    text = this.render(job.event, clipVars(job.event, job.vars), true),
    providerRef?: string,
  ) {
    return this.prisma.smsMessage.create({
      data: {
        event: job.event,
        to: job.to.slice(0, 20),
        userId: job.userId,
        orderId: job.orderId,
        body: text,
        status,
        provider: this.provider.name,
        providerRef,
        error,
      },
    });
  }
}

/**
 * Why a logged message can't be sent again as it is (null = it can). The log keeps one-time codes
 * as dots and never keeps files; the WhatsApp Cloud API needs the template values, not the text.
 * The bill is resent from the order instead (a fresh PDF).
 */
export function resendBlocked(event: string, provider: string): string | null {
  if (event === 'orderBill') return null; // handled by the bill: a fresh PDF
  if (!SMS_EVENTS.includes(event as SmsEvent)) return 'Unknown message type.';
  if (secretVarOf(event as SmsEvent) !== undefined) {
    return event === 'loginOtp'
      ? 'Sign-in codes are not resent: the customer taps "Resend code" in the app.'
      : 'This message has a one-time code, which the log does not keep. Resend the code from the order.';
  }
  if (provider === 'whatsapp') return 'Resending from the log needs the linked WhatsApp phone (WhatsApp Web).';
  return null;
}

export class ResendBlockedError extends Error {}

const money = (v: { toString(): string } | number) => Math.round(Number(v.toString())).toLocaleString('en-IN');

const firstName = (name: string) => name.trim().split(/\s+/)[0] ?? name;

/** Customer messages whose first variable is the greeting name ("Hi {name}"). */
const GREETS_BY_NAME = new Set<SmsEvent>([
  'orderPlaced',
  'orderConfirmed',
  'driverAssigned',
  'outForDelivery',
  'orderDelivered',
  'orderCancelled',
  'courierOnTheWay',
  'courierDropped',
]);

/** "100 × Premium Fighter Kite (Medium), 2 × Bareilly Manjha 9 Cord, +3 more" for messages. */
export function itemsLine(items: Pick<FullOrder['items'][number], 'qty' | 'productName'>[], shown = 4) {
  const parts = items.slice(0, shown).map((i) => `${i.qty.toLocaleString('en-IN')} × ${i.productName}`);
  if (items.length > shown) parts.push(`+${items.length - shown} more`);
  return parts.join(', ');
}

/** Where the order goes, short: "Katraj Chowk, Katraj, Pune". */
const placeOf = (o: Pick<FullOrder, 'addrLine' | 'addrArea' | 'addrCity'>) =>
  [o.addrLine, o.addrArea, o.addrCity].filter((p) => p && p.trim()).join(', ');

/** 98220 11122 / +91-9822011122 / 09822011122 → 919822011122; null if not an Indian mobile. */
export function normalizeIndianMobile(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = raw.replace(/\D/g, '');
  const ten = d.length === 10 ? d : d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : null;
  return ten && /^[6-9]\d{9}$/.test(ten) ? `91${ten}` : null;
}

const mask = (n: string) => `${n.slice(0, 4)}******${n.slice(-2)}`;
