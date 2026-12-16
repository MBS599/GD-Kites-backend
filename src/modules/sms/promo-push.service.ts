import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { istDateKey, istHour } from '../../common/time';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService, type PushMessage } from './push.service';

/** IST hours the reminder goes out: morning, afternoon, evening. */
export const PROMO_HOURS = [10, 14, 19] as const;

const MESSAGES: Omit<PushMessage, 'data'>[] = [
  { title: 'Kites are ready to fly 🪁', body: 'Fresh kites, manja and firki at GD Kite Center. Order now and get them delivered.' },
  { title: 'Perfect wind today?', body: "Don't miss it. Shop kites on GD Kite Center and fly sooner." },
  { title: 'Stock up for the season', body: 'Best kites and manja, delivered to your door. Open GD Kite Center to order.' },
  { title: 'New kites just in', body: 'See what is new on GD Kite Center and place your order today.' },
  { title: 'Running low on kites?', body: 'Order from GD Kite Center in a few taps. Cash on delivery available.' },
  { title: 'Fly higher today', body: 'Pick your favourite kites and manja on GD Kite Center.' },
];

/** The slot due at [now] (the latest hour passed today), or null before the first one. */
export function dueSlot(now: Date): { key: string; index: number } | null {
  const h = istHour(now);
  const hours = PROMO_HOURS.filter((x) => x <= h);
  if (!hours.length) return null;
  const hour = hours[hours.length - 1];
  const day = istDateKey(now);
  // Rotate the text by day and slot, so customers don't see the same one every time.
  const dayNo = Math.floor(new Date(`${day}T00:00:00Z`).getTime() / 86_400_000);
  return { key: `${day}#${hour}`, index: (dayNo * PROMO_HOURS.length + PROMO_HOURS.indexOf(hour)) % MESSAGES.length };
}

export function promoMessage(index: number): PushMessage {
  return { ...MESSAGES[index % MESSAGES.length], data: { type: 'promo' } };
}

const dayNumber = (key: string) => Math.round(new Date(`${key}T00:00:00Z`).getTime() / 86_400_000);

type FestivalRow = { festivalName: string | null; festivalDate: string | null; festivalText: string | null; festivalDays: number };

/** The festival countdown while it runs (festivalDays before the date, up to the day itself), else null. */
export function festivalOut(s: FestivalRow | null, now = new Date()) {
  if (!s?.festivalName || !s.festivalDate || !/^\d{4}-\d{2}-\d{2}$/.test(s.festivalDate)) return null;
  const daysLeft = dayNumber(s.festivalDate) - dayNumber(istDateKey(now));
  if (daysLeft < 0 || daysLeft > s.festivalDays) return null;
  return { name: s.festivalName, date: s.festivalDate, text: s.festivalText, daysLeft };
}

/** Evening push while a festival countdown runs. */
export function festivalMessage(f: NonNullable<ReturnType<typeof festivalOut>>): PushMessage {
  const title =
    f.daysLeft === 0 ? `Happy ${f.name}! 🪁` : f.daysLeft === 1 ? `${f.name} is tomorrow! 🪁` : `${f.name} in ${f.daysLeft} days 🪁`;
  const body =
    f.text ||
    (f.daysLeft === 0
      ? 'Still need kites? Order now on GD Kite Center.'
      : 'Kites, manja and firki for the festival are ready. Order early on GD Kite Center.');
  return { title, body, data: { type: 'festival' } };
}

/** Cart reminder text. */
export function cartMessage(items: number): PushMessage {
  return {
    title: 'Your kites are waiting 🪁',
    body: `You left ${items} ${items === 1 ? 'item' : 'items'} in your cart. Order now before they run out.`,
    data: { type: 'cart' },
  };
}

/** Cart reminders go out only between 9 AM and 9 PM IST. */
const CART_QUIET = (h: number) => h < 9 || h >= 21;

/** "Shop for kites" reminders to every active customer with the app, 3 times a day (IST). */
@Injectable()
export class PromoPushService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('PromoPush');
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    private readonly push: PushService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.tick().catch((e) => this.log.error(e)), 60_000);
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async tick(now = new Date()) {
    if (!this.push.enabled) return false;
    await this.cartTick(now).catch((e) => this.log.error(e));
    return this.promoTick(now);
  }

  /** Daily reminders (the evening one is the festival countdown while it runs). */
  async promoTick(now = new Date()) {
    const slot = dueSlot(now);
    if (!slot) return false;
    const s = await this.prisma.appSettings.findUnique({ where: { id: 1 } });
    if (!s?.promoPushEnabled || s.promoPushSentSlot === slot.key) return false;
    // Claim the slot first, so only one sender goes ahead (and a slot missed while down is sent once, late).
    const claimed = await this.prisma.appSettings.updateMany({
      where: { id: 1, promoPushEnabled: true, OR: [{ promoPushSentSlot: null }, { promoPushSentSlot: { not: slot.key } }] },
      data: { promoPushSentSlot: slot.key },
    });
    if (!claimed.count) return false;
    const customers = await this.prisma.user.findMany({
      where: { role: 'CUSTOMER', isActive: true, devices: { some: {} } },
      select: { id: true },
    });
    const festival = slot.key.endsWith(`#${PROMO_HOURS[PROMO_HOURS.length - 1]}`) ? festivalOut(s, now) : null;
    const message = festival ? festivalMessage(festival) : promoMessage(slot.index);
    const { sent } = await this.push.notifyUsers(customers.map((c) => c.id), message);
    this.log.log(`Reminder ${slot.key} sent to ${sent} customer(s)`);
    return true;
  }

  /** One push per cart left unordered for cartReminderHours (changing the cart allows another). */
  async cartTick(now = new Date()) {
    if (CART_QUIET(istHour(now))) return 0;
    const s = await this.prisma.appSettings.findUnique({ where: { id: 1 }, select: { cartReminderEnabled: true, cartReminderHours: true } });
    if (!s?.cartReminderEnabled) return 0;
    const carts = await this.prisma.cart.findMany({
      where: {
        remindedAt: null,
        // Older than the delay, but not stale (a cart left for days isn't worth a push).
        updatedAt: { lt: new Date(now.getTime() - s.cartReminderHours * 3_600_000), gt: new Date(now.getTime() - 48 * 3_600_000) },
        items: { some: {} },
        user: { role: 'CUSTOMER', isActive: true, devices: { some: {} } },
      },
      select: { id: true, userId: true, _count: { select: { items: true } } },
      take: 200,
    });
    let sent = 0;
    for (const c of carts) {
      // Claim it first, so only one sender goes ahead.
      const claimed = await this.prisma.cart.updateMany({ where: { id: c.id, remindedAt: null }, data: { remindedAt: now } });
      if (!claimed.count) continue;
      this.push.notifyUser(c.userId, cartMessage(c._count.items));
      sent++;
    }
    if (sent) this.log.log(`Cart reminder sent to ${sent} customer(s)`);
    return sent;
  }
}
