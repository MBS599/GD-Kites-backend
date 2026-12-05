import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { toDataURL } from 'qrcode';
import { AppConfig } from '../../config/app-config.service';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService } from './push.service';

/** Older than this, a QR code can no longer be scanned. */
const QR_STALE_MS = 45_000;
/** Starting without a QR code or a login after this long: WhatsApp Web is stuck. */
const START_STUCK_MS = 90_000;
/** Still not connected this long after a disconnect: tell the admins. */
const ALERT_AFTER_MS = 2 * 60_000;

export type WebSessionState = 'off' | 'starting' | 'qr' | 'ready' | 'disconnected' | 'failed';

/** The parts of whatsapp-web.js the app uses (lets tests use a fake). */
export interface WebClient {
  on(event: string, listener: (...args: any[]) => void): unknown;
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  logout(): Promise<void>;
  getState(): Promise<string | null>;
  getNumberId(number: string): Promise<{ _serialized: string } | null>;
  sendMessage(
    chatId: string,
    content: unknown,
    options?: { caption?: string; sendMediaAsDocument?: boolean },
  ): Promise<{ id?: { _serialized?: string } } | undefined>;
  getChatById(chatId: string): Promise<{
    fetchMessages(opts: { limit: number; fromMe?: boolean }): Promise<{ body: string; id?: { _serialized?: string } }[]>;
  }>;
  info?: { wid?: { user?: string } };
  /** An 8-character code to type on the phone instead of scanning the QR (only while unlinked). */
  requestPairingCode?(phoneNumber: string, showNotification?: boolean): Promise<string>;
}

/** A pairing code stays valid this long (WhatsApp renews it every 3 minutes). */
const PAIRING_CODE_MS = 3 * 60_000;

/**
 * WhatsApp through a linked phone (whatsapp-web.js — unofficial).
 *
 * The server runs WhatsApp Web in headless Chromium, linked to the business
 * phone by scanning a QR code (Admin → Settings → WhatsApp & notifications).
 * The login is saved in WWEBJS_SESSION_DIR, so the link survives restarts.
 *
 * Unofficial: automating WhatsApp Web is against WhatsApp's terms and the
 * number can be banned. Sends are spaced out (WWEBJS_MIN_GAP_MS) and only go
 * to numbers that are on WhatsApp.
 */
@Injectable()
export class WhatsAppWebSession implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('WhatsAppWeb');
  private client: WebClient | null = null;
  state: WebSessionState = 'off';
  /** Latest QR to scan, as a PNG data URL (only while state is "qr"). */
  qr: string | null = null;
  lastError: string | null = null;
  /** When the current QR was issued (WhatsApp rotates it every ~20 s, then stops after a few minutes). */
  private qrAt = 0;
  private lastSendAt = 0;
  private sendChain: Promise<unknown> = Promise.resolve();
  private restartTimer?: NodeJS.Timeout;
  private stuckTimer?: NodeJS.Timeout;
  private alertTimer?: NodeJS.Timeout;
  /** Admins were told WhatsApp is down (reset once it is connected again). */
  private alerted = false;
  /** Already started over once without the saved login after a stuck start (no loop). */
  private triedFresh = false;
  /** When the current start began (for "taking longer than usual" in Settings). */
  startedAt: number | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly push: PushService,
  ) {}

  get enabled() {
    return this.config.get('MESSAGING_PROVIDER') === 'wwebjs';
  }

  /** Linked phone number (e.g. 919822011122) once ready. */
  get number() {
    return this.client?.info?.wid?.user ?? null;
  }

  onModuleInit() {
    // Starting Chromium takes a few seconds: never block server start-up.
    if (this.enabled) void this.start();
  }

  async onModuleDestroy() {
    clearTimeout(this.restartTimer);
    clearTimeout(this.stuckTimer);
    clearTimeout(this.alertTimer);
    clearInterval(this.readyPoll);
    await this.client?.destroy().catch(() => undefined);
  }

  /** Overridable in tests. */
  protected async createClient(): Promise<WebClient> {
    const { Client, LocalAuth } = await import('whatsapp-web.js');
    const dataPath = resolve(this.config.get('WWEBJS_SESSION_DIR'));
    await clearStaleChromeLocks(dataPath);
    return new Client({
      authStrategy: new LocalAuth({ dataPath }),
      // WhatsApp Web opened elsewhere with this number pushes the server off; take it back.
      takeoverOnConflict: true,
      takeoverTimeoutMs: 10_000,
      puppeteer: { headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] },
    }) as unknown as WebClient;
  }

  async start() {
    if (this.state === 'starting' || this.state === 'ready' || this.state === 'qr') return;
    this.state = 'starting';
    this.qr = null;
    this.startedAt = Date.now();
    clearTimeout(this.stuckTimer);
    this.stuckTimer = setTimeout(() => this.startStuck(), START_STUCK_MS);
    try {
      const client = await this.createClient();
      this.client = client;
      client.on('qr', async (qr: string) => {
        clearTimeout(this.stuckTimer);
        this.state = 'qr';
        this.qrAt = Date.now();
        this.qr = await toDataURL(qr, { margin: 1, width: 320 });
        this.logger.log('Scan the QR code in Admin → Settings → WhatsApp & notifications to link the phone.');
      });
      client.on('ready', () => this.markReady('ready event'));
      client.on('authenticated', () => {
        clearTimeout(this.stuckTimer);
        this.logger.log('WhatsApp session authenticated, loading chats…');
        this.watchForConnected(client);
      });
      client.on('loading_screen', (percent: number, message: string) =>
        this.logger.log(`WhatsApp loading ${percent}% ${message ?? ''}`),
      );
      client.on('change_state', (s: string) => this.logger.log(`WhatsApp state: ${s}`));
      client.on('auth_failure', (msg: string) => {
        this.state = 'failed';
        this.lastError = `Authentication failed: ${msg}`;
        this.logger.warn(this.lastError);
        // The saved login is no good: start over with a new QR code.
        this.alertLater('the saved WhatsApp login stopped working');
        this.restartTimer = setTimeout(() => void this.freshLink(), 5_000);
      });
      client.on('disconnected', (reason: string) => {
        this.state = 'disconnected';
        this.lastError = `Disconnected: ${reason}`;
        this.logger.warn(this.lastError);
        this.alertLater(reason === 'LOGOUT' ? 'WhatsApp was logged out on the phone' : `WhatsApp disconnected (${reason})`);
        // Unlinked from the phone (Linked devices → Log out): the saved login is dead, so start
        // over without it, or WhatsApp Web loads it forever and never shows a new QR code.
        // Other reasons are network blips: the saved login reconnects with the same number.
        if (reason === 'LOGOUT') void this.saveNumber(null); // stop showing the number now
        clearTimeout(this.restartTimer);
        this.restartTimer = setTimeout(() => void (reason === 'LOGOUT' ? this.freshLink() : this.restart()), 15_000);
      });
      client.on('message_ack', (msg: { id: { _serialized: string } }, ack: number) => {
        void this.applyAck(msg.id._serialized, ack);
      });
      await client.initialize();
    } catch (e) {
      clearTimeout(this.stuckTimer);
      this.state = 'failed';
      this.lastError = String(e instanceof Error ? e.message : e);
      this.logger.error(`WhatsApp Web could not start: ${this.lastError}`);
      this.alertLater('WhatsApp could not start on the server');
    }
  }

  /** No QR code and no login after START_STUCK_MS: show it as failed so Settings offers a fix. */
  private startStuck() {
    if (this.state !== 'starting') return;
    // First time: the saved login is most likely dead (phone logged out while the server was
    // down): drop it and show a new QR code. If that is stuck too, show it as failed.
    if (!this.triedFresh) {
      this.triedFresh = true;
      this.logger.warn('WhatsApp Web stuck without a QR code — starting over without the saved login.');
      this.alertLater('WhatsApp needs to be linked again');
      void this.freshLink();
      return;
    }
    this.state = 'failed';
    this.lastError = 'WhatsApp Web did not start (no QR code). Tap "Get a new QR code".';
    this.logger.warn(this.lastError);
    this.alertLater('WhatsApp is not connected');
  }

  /**
   * Admins get a push if WhatsApp is still not connected ALERT_AFTER_MS later (a quick network
   * blip reconnects by itself). Once per outage: reset when it is connected again.
   */
  private alertLater(why: string) {
    if (this.alerted || this.alertTimer) return;
    this.alertTimer = setTimeout(() => {
      this.alertTimer = undefined;
      if (this.state === 'ready' || this.alerted) return;
      this.alerted = true;
      void this.alertAdmins(why);
    }, ALERT_AFTER_MS);
  }

  private async alertAdmins(why: string) {
    try {
      const admins = await this.prisma.user.findMany({ where: { role: 'ADMIN', isActive: true }, select: { id: true } });
      for (const a of admins) {
        this.push.notifyUser(a.id, {
          title: 'WhatsApp is not connected',
          body: `${why}. Customers are not getting messages or bills. Open Settings → WhatsApp to link the phone again.`,
          data: { type: 'whatsappDown' },
        });
      }
      this.logger.warn(`Admins told: ${why}`);
    } catch (e) {
      this.logger.error(`Could not alert admins: ${String(e)}`);
    }
  }

  /**
   * The QR to show right now. WhatsApp Web stops issuing new codes after a few
   * minutes without a scan, leaving an expired one; when someone is looking
   * and the code is stale, start over to get a fresh code.
   */
  currentQr() {
    if (this.state !== 'qr') return null;
    // A pairing code is being typed on the phone: keep this session, never restart it now.
    if (Date.now() < this.pairingUntil) return this.qr;
    if (Date.now() - this.qrAt > QR_STALE_MS) {
      if (!this.refreshing) {
        this.refreshing = true;
        this.logger.log('QR code expired — getting a fresh one.');
        void this.restart().finally(() => (this.refreshing = false));
      }
      return null; // never show a code that can't be scanned
    }
    return this.qr;
  }

  private refreshing = false;
  /** Until when a pairing code handed out is valid (no QR refresh restarts meanwhile). */
  private pairingUntil = 0;

  /**
   * Link with a code instead of the QR: the phone shows "Link with phone number instead" under
   * Linked devices → Link a device, and the admin types this 8-character code there. Only while
   * the server is waiting to be linked (a QR is showing).
   */
  async pairingCode(phone: string): Promise<string> {
    const client = this.client;
    if (!client?.requestPairingCode) throw new Error('Linking with a code is not available.');
    if (this.state !== 'qr') throw new Error('WhatsApp is not waiting to be linked. Tap "Get a new QR code" first.');
    const code = await this.guard(client.requestPairingCode(phone, true), 'getting a pairing code');
    this.pairingUntil = Date.now() + PAIRING_CODE_MS;
    return code;
  }

  private markReady(how: string) {
    if (this.state === 'ready') return;
    clearInterval(this.readyPoll);
    clearTimeout(this.stuckTimer);
    clearTimeout(this.alertTimer);
    this.alertTimer = undefined;
    this.alerted = false;
    this.triedFresh = false;
    this.state = 'ready';
    this.readyAt = Date.now();
    this.qr = null;
    this.lastError = null;
    this.logger.log(`WhatsApp linked (${this.number ?? 'number pending'}) — ${how}.`);
    void this.rememberNumber();
  }

  /** The linked number is the shop's public contact number; WhatsApp Web may fill it in just after ready. */
  private async rememberNumber(tries = 10) {
    if (this.state !== 'ready') return;
    if (this.number) return this.saveNumber(this.number);
    if (tries > 0) setTimeout(() => void this.rememberNumber(tries - 1), 3000);
  }

  private async saveNumber(whatsappNumber: string | null) {
    try {
      await this.prisma.appSettings.upsert({
        where: { id: 1 },
        create: { id: 1, whatsappNumber },
        update: { whatsappNumber },
      });
    } catch (e) {
      this.logger.error(`Could not save the linked WhatsApp number: ${String(e)}`);
    }
  }

  private readyPoll?: NodeJS.Timeout;
  /** When WhatsApp last became ready (number lookups are unreliable for a while after). */
  private readyAt = 0;

  /**
   * After a deploy or a dropped connection WhatsApp Web takes a minute or so to come back.
   * Messages wait for it (up to [maxMs]) instead of failing straight away. Only while it is
   * coming back by itself: waiting for the QR code to be scanned, or failed, needs a person,
   * and waiting then would only hold up the queue.
   */
  async whenReady(maxMs: number) {
    const until = Date.now() + maxMs;
    while ((this.state === 'starting' || this.state === 'disconnected') && Date.now() < until) {
      await new Promise((r) => setTimeout(r, Math.min(this.readyPollMs, Math.max(until - Date.now(), 1))));
    }
  }

  /** How often [whenReady] looks. Overridable in tests. */
  protected readyPollMs = 1_000;

  /**
   * whatsapp-web.js sometimes never emits "ready" when it restores a saved
   * login on current WhatsApp Web. After authentication, poll the connection
   * state and treat CONNECTED as ready.
   */
  private watchForConnected(client: WebClient) {
    clearInterval(this.readyPoll);
    let tries = 0;
    this.readyPoll = setInterval(async () => {
      if (this.state === 'ready' || this.client !== client || ++tries > 60) return clearInterval(this.readyPoll);
      try {
        if ((await client.getState()) === 'CONNECTED') this.markReady('connection state');
      } catch {
        // page still loading
      }
    }, 3000);
  }

  async restart() {
    clearInterval(this.readyPoll);
    await this.client?.destroy().catch(() => undefined);
    this.client = null;
    this.state = 'off';
    await this.start();
  }

  /**
   * Unlinks the phone and starts over without the saved login, so a new QR code appears
   * (also the fix when WhatsApp is stuck after the phone logged it out).
   */
  async logout() {
    const client = this.client;
    if (client && this.state === 'ready') {
      await Promise.race([client.logout(), new Promise((r) => setTimeout(r, 10_000))]).catch(() => undefined);
    }
    await this.freshLink();
  }

  /** Start over without the saved login: a new QR code to scan. */
  async freshLink() {
    clearTimeout(this.restartTimer);
    clearInterval(this.readyPoll);
    await this.client?.destroy().catch(() => undefined);
    this.client = null;
    this.state = 'off';
    await this.saveNumber(null);
    await this.clearSavedLogin();
    this.logger.log('Saved WhatsApp login removed — a new QR code is coming.');
    await this.start();
  }

  /** Overridable in tests. Removes the saved WhatsApp Web login (the browser profile). */
  protected async clearSavedLogin() {
    const dataPath = resolve(this.config.get('WWEBJS_SESSION_DIR'));
    const sessions = await readdir(dataPath, { withFileTypes: true }).catch(() => []);
    for (const dir of sessions) {
      if (dir.isDirectory() && dir.name.startsWith('session')) {
        await rm(join(dataPath, dir.name), { recursive: true, force: true }).catch(() => undefined);
      }
    }
  }

  /**
   * Sends one text. Messages go one at a time with a minimum gap, so the
   * account doesn't look like a bulk sender.
   */
  /** A file (the bill PDF) with a caption, queued with the text messages. */
  async sendDocument(to: string, doc: { data: Buffer; filename: string; mimetype: string }, caption: string, waitMs = 0) {
    await this.whenReady(waitMs);
    const next = this.sendChain.then(async () => {
      const client = this.readyClient();
      const id = await this.lookup(client, to);
      const media = await this.createMedia(doc);
      try {
        const sent = await this.guard(client.sendMessage(id._serialized, media, { caption, sendMediaAsDocument: true }), 'sending the file');
        return sent?.id?._serialized ?? null;
      } finally {
        this.lastSendAt = Date.now();
      }
    });
    this.sendChain = next.catch(() => undefined);
    return next;
  }

  /** Overridable in tests. */
  protected async createMedia(doc: { data: Buffer; filename: string; mimetype: string }): Promise<unknown> {
    const { MessageMedia } = await import('whatsapp-web.js');
    return new MessageMedia(doc.mimetype, doc.data.toString('base64'), doc.filename);
  }

  /**
   * Is this number (e.g. "919822011122") on WhatsApp? null when WhatsApp isn't linked/connected,
   * or the check takes too long; a slow check never restarts the browser.
   */
  async isOnWhatsApp(to: string): Promise<boolean | null> {
    if (this.state !== 'ready' || !this.client) return null;
    const client = this.client;
    const once = () =>
      Promise.race([client.getNumberId(to), new Promise<'slow'>((resolve) => setTimeout(() => resolve('slow'), 8_000))]);
    try {
      let id = await once();
      if (id === null) {
        // WhatsApp Web sometimes answers "no such user" for real users (busy or throttled): ask again.
        await new Promise((r) => setTimeout(r, this.recheckDelayMs));
        id = await once();
        if (id === null && (await this.deliveredBefore(to))) return true;
        if (id === null) this.logger.log(`Number check: ${maskNumber(to)} not on WhatsApp (asked twice).`);
      }
      return id === 'slow' ? null : !!id;
    } catch {
      return null;
    }
  }

  /** WhatsApp has reported a message to this number as delivered or read (so it is on WhatsApp). */
  private async deliveredBefore(to: string) {
    const hit = await this.prisma.smsMessage
      .findFirst({ where: { to, deliveryStatus: { in: ['delivered', 'read'] } }, select: { id: true } })
      .catch(() => null);
    return !!hit;
  }

  /** Wait before asking WhatsApp again about a number it said isn't on WhatsApp. Overridable in tests. */
  protected recheckDelayMs = 2_000;

  /**
   * The WhatsApp chat id for a number. WhatsApp Web's lookup now and then says "not on WhatsApp"
   * for numbers that are (when it's busy or throttling lookups), so a "no" is checked once more
   * before giving up.
   */
  private async lookup(client: WebClient, to: string) {
    const first = await this.guard(client.getNumberId(to), 'checking the number');
    if (first) return first;
    await new Promise((r) => setTimeout(r, this.recheckDelayMs));
    const second = await this.guard(client.getNumberId(to), 'checking the number');
    if (second) {
      this.logger.warn(`WhatsApp said ${maskNumber(to)} is not on WhatsApp, then found it on the second check.`);
      return second;
    }
    // Just after start-up WhatsApp Web is still syncing and says "no" more often: ask once more.
    if (Date.now() - this.readyAt < JUST_STARTED_MS) {
      await new Promise((r) => setTimeout(r, this.recheckDelayMs * 3));
      const third = await this.guard(client.getNumberId(to), 'checking the number');
      if (third) {
        this.logger.warn(`WhatsApp found ${maskNumber(to)} only on the third check (just started).`);
        return third;
      }
    }
    // WhatsApp has confirmed delivery to this number before: it is on WhatsApp, the lookup is wrong.
    if (await this.deliveredBefore(to)) {
      this.logger.warn(`WhatsApp says ${maskNumber(to)} is not on WhatsApp, but earlier messages were delivered: sending anyway.`);
      return { _serialized: `${to}@c.us` };
    }
    this.logger.warn(`Not sent: WhatsApp says ${maskNumber(to)} is not on WhatsApp (checked twice).`);
    throw new NotOnWhatsAppError();
  }

  private readyClient() {
    if (this.state !== 'ready' || !this.client) {
      throw new WebNotReadyError(
        this.state === 'qr' ? 'WhatsApp is not linked yet — scan the QR code in Admin → Settings.' : `WhatsApp is not connected (${this.state}).`,
      );
    }
    return this.client;
  }

  /** Sends one text; waits up to [waitMs] for WhatsApp to be connected first. */
  async send(to: string, text: string, waitMs = 0) {
    await this.whenReady(waitMs);
    const next = this.sendChain.then(() => this.sendNow(to, text));
    this.sendChain = next.catch(() => undefined);
    return next;
  }

  private async sendNow(to: string, text: string) {
    if (this.state !== 'ready' || !this.client) {
      throw new WebNotReadyError(
        this.state === 'qr'
          ? 'WhatsApp is not linked yet — scan the QR code in Admin → Settings.'
          : `WhatsApp is not connected (${this.state}).`,
      );
    }
    const gap = this.config.get('WWEBJS_MIN_GAP_MS');
    const wait = this.lastSendAt + gap + Math.floor(Math.random() * gap) - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const client = this.client;
    const id = await this.lookup(client, to);
    let sent: { id?: { _serialized?: string } } | undefined;
    try {
      sent = await this.guard(client.sendMessage(id._serialized, text), 'sending');
    } catch (e) {
      if (e instanceof WebStuckError) throw e;
      // whatsapp-web.js can fail *after* WhatsApp accepted the message
      // (e.g. "Cannot read properties of undefined (reading 'id')" when
      // WhatsApp Web changes). Treat it as sent — retrying would send it twice.
      this.logger.warn(`sendMessage reported an error after sending: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      this.lastSendAt = Date.now();
    }
    return sent?.id?._serialized ?? (await this.lastSentId(id._serialized, text));
  }

  /**
   * WhatsApp Web runs in a headless Chrome that can freeze (low memory, a WhatsApp Web update):
   * calls then hang for minutes and end in "Runtime.callFunctionOn timed out". Give up after
   * SEND_TIMEOUT_MS instead and restart the browser so the next message goes through (the saved
   * login is kept, so no new QR code).
   */
  private async guard<T>(call: Promise<T>, what: string): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new WebStuckError(`WhatsApp did not respond while ${what}`)), SEND_TIMEOUT_MS);
    });
    try {
      return await Promise.race([call, timeout]);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof WebStuckError || BROWSER_DEAD.test(msg)) {
        this.restartAfterFreeze(msg);
        throw e instanceof WebStuckError ? e : new WebStuckError(msg);
      }
      throw e;
    } finally {
      clearTimeout(timer);
      call.catch(() => undefined);
    }
  }

  private restarting = false;
  private restartAfterFreeze(why: string) {
    if (this.restarting) return;
    this.restarting = true;
    this.lastError = `Restarted after: ${why}`;
    this.logger.warn(`WhatsApp Web stopped responding (${why}); restarting it.`);
    void this.restart().finally(() => (this.restarting = false));
  }

  /** Finds the message we just sent when the library couldn't return it (for delivery ticks). */
  private async lastSentId(chatId: string, text: string): Promise<string | null> {
    try {
      const chat = await this.client!.getChatById(chatId);
      const recent = await chat.fetchMessages({ limit: 5, fromMe: true });
      return recent.reverse().find((m) => m.body === text)?.id?._serialized ?? null;
    } catch {
      return null;
    }
  }

  /** Delivery / read receipts from the phone. */
  private async applyAck(ref: string, ack: number) {
    const status = ack < 0 ? 'failed' : ack >= 3 ? 'read' : ack === 2 ? 'delivered' : ack === 1 ? 'sent' : null;
    if (!status) return;
    await this.prisma.smsMessage
      .updateMany({
        where: { providerRef: ref, OR: [{ deliveryStatus: null }, { deliveryStatus: { not: 'read' } }] },
        data: { deliveryStatus: status, statusAt: new Date(), ...(status === 'failed' ? { status: 'FAILED' } : {}) },
      })
      .catch(() => undefined);
  }
}

/** "919822011122" → "9198******22": country code + 2 digits shows a cut-off number ("9191…"). */
export const maskNumber = (n: string) => `${n.slice(0, 4)}******${n.slice(-2)}`;

export class WebNotReadyError extends Error {}
/** The browser behind WhatsApp Web froze or closed; it is being restarted. */
export class WebStuckError extends Error {}

const SEND_TIMEOUT_MS = 25_000;
/** For this long after becoming ready, a "not on WhatsApp" gets one more check. */
const JUST_STARTED_MS = 3 * 60_000;
/** Puppeteer errors meaning the page or browser is gone or frozen. */
const BROWSER_DEAD = /timed out|Protocol error|Target closed|Session closed|detached Frame|Execution context was destroyed/i;
export class NotOnWhatsAppError extends Error {
  constructor() {
    super('This number is not on WhatsApp.');
  }
}

/**
 * Chrome refuses to open a profile whose lock files name another machine or a process that
 * is gone (exit code 21: after a server move from a snapshot, or a crash). The previous client
 * is always destroyed before a new one starts, so leftover locks here are stale: remove them.
 * The WhatsApp login itself (the rest of the profile) is kept.
 */
async function clearStaleChromeLocks(dataPath: string) {
  const sessions = await readdir(dataPath, { withFileTypes: true }).catch(() => []);
  for (const dir of sessions) {
    if (!dir.isDirectory() || !dir.name.startsWith('session')) continue;
    for (const lock of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      await rm(join(dataPath, dir.name, lock), { force: true }).catch(() => undefined);
    }
  }
}
