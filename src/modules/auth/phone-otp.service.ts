import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { LoggedHttpException } from '../../common/http-exception.filter';
import { phoneOwner } from '../../common/phone-unique';
import type { UserWithDriver } from '../../common/serializers';
import { AppConfig } from '../../config/app-config.service';
import { PrismaService } from '../../prisma/prisma.service';
import { hashOtp, OtpGenerator, sameHash } from '../sms/otp';
import { normalizeIndianMobile, SmsService } from '../sms/sms.service';
import { maskNumber } from '../sms/whatsapp-web.session';
import { mergeAccounts, type KeepName } from '../users/account-ops';
import { GoogleVerifier, type GoogleIdentity } from './google-verifier.service';

export const LOGIN_OTP = {
  digits: 6,
  ttlMs: 5 * 60_000,
  /** Wait before asking for another code. */
  resendAfterMs: 30_000,
  maxPerHour: 5,
  maxAttempts: 5,
} as const;

const tooMany = (message: string, retryAfterSec?: number) =>
  new HttpException({ message, code: 'too_many_requests', details: { retryAfterSec } }, HttpStatus.TOO_MANY_REQUESTS);

/** "919822011122" → "+91 98220 11122" (how phones are shown elsewhere). */
const display = (n: string) => `+91 ${n.slice(2, 7)} ${n.slice(7)}`;

/**
 * Sign-in with a mobile number + SMS code.
 *
 * - Unknown number → a new CUSTOMER account (needs a name). Roles are never
 *   chosen by the caller.
 * - A number already on a customer/driver account (e.g. a driver added by an
 *   admin) signs into that account.
 * - Admin accounts must use Google sign-in.
 */
@Injectable()
export class PhoneOtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sms: SmsService,
    private readonly otp: OtpGenerator,
    private readonly config: AppConfig,
    private readonly google: GoogleVerifier,
  ) {}

  /** Off in production unless a real SMS gateway is configured (codes would only reach the server log). */
  get enabled() {
    return this.sms.provider.name !== 'log' || !this.config.isProduction;
  }

  /** Where sign-in codes go: 'whatsapp' or 'sms' (the app words its screens accordingly). */
  get channel() {
    return this.sms.provider.name === 'log' ? 'sms' : 'whatsapp';
  }

  private hash(phone: string, code: string) {
    return hashOtp(this.config.get('JWT_ACCESS_SECRET'), phone, code);
  }

  /** The store-review number (normalised), when review sign-in is set up on the server. */
  private get reviewPhone() {
    const raw = this.config.get('REVIEW_LOGIN_PHONE');
    return raw ? normalizeIndianMobile(raw) : null;
  }

  private phone(raw: string) {
    const phone = normalizeIndianMobile(raw);
    if (!phone) throw new BadRequestException('Enter a valid 10-digit Indian mobile number.');
    return phone;
  }

  async request(raw: string, userId?: string) {
    if (!this.enabled) throw new ServiceUnavailableException('Mobile sign-in is not available right now.');
    const phone = this.phone(raw);
    const now = Date.now();
    const recent = await this.prisma.otpChallenge.findMany({
      // Codes that never arrived don't count towards the wait or the hourly limit.
      where: {
        phone,
        createdAt: { gte: new Date(now - 60 * 60_000) },
        OR: [{ failure: null }, { NOT: { failure: { startsWith: 'not sent' } } }],
      },
      orderBy: { createdAt: 'desc' },
    });
    const last = recent[0];
    if (last && now - last.createdAt.getTime() < LOGIN_OTP.resendAfterMs) {
      const wait = Math.ceil((LOGIN_OTP.resendAfterMs - (now - last.createdAt.getTime())) / 1000);
      throw tooMany(`Please wait ${wait} s before requesting another code.`, wait);
    }
    if (recent.length >= LOGIN_OTP.maxPerHour) {
      throw tooMany('Too many codes requested for this number. Try again in an hour.', 3600);
    }

    // Store reviewers can't receive SMS: their number uses the fixed code from the server config.
    const review = phone === this.reviewPhone;
    const code = review ? this.config.get('REVIEW_LOGIN_CODE') : this.otp.code(LOGIN_OTP.digits);
    // Older unused codes stop working as soon as a new one is issued.
    await this.prisma.otpChallenge.updateMany({ where: { phone, consumedAt: null }, data: { consumedAt: new Date() } });
    const challenge = await this.prisma.otpChallenge.create({
      data: { phone, userId: userId ?? null, codeHash: this.hash(phone, code), expiresAt: new Date(now + LOGIN_OTP.ttlMs) },
    });
    const sent = review ? { status: 'SENT' as const, error: null } : await this.sms.loginOtp(phone, code);
    if (sent.status === 'FAILED' || sent.status === 'SKIPPED') {
      // The code never arrived: it can't be used, and asking again right away is fine.
      await this.prisma.otpChallenge
        .update({ where: { id: challenge.id }, data: { consumedAt: new Date(), failure: `not sent: ${sent.error ?? sent.status}`.slice(0, 200) } })
        .catch(() => undefined);
      const message = sendFailureMessage(sent.error, this.channel);
      // The number was checked and WhatsApp doesn't know it: the user's input, not an outage.
      // Still logged (masked) so admins can tell a cut-off number ("9191…") from a real one.
      if (isNotOnWhatsApp(sent.error)) {
        throw new LoggedHttpException({ message, code: 'not_on_whatsapp' }, HttpStatus.BAD_REQUEST, `number ${maskNumber(phone)}`);
      }
      throw new ServiceUnavailableException(message);
    }
    return {
      sentTo: display(phone),
      expiresInSec: LOGIN_OTP.ttlMs / 1000,
      resendAfterSec: LOGIN_OTP.resendAfterMs / 1000,
    };
  }

  /**
   * Checks the code and returns the account to sign in. A wrong code counts
   * against the attempt limit; a correct one can be used once.
   */
  async verify(raw: string, code: string, name?: string, idToken?: string): Promise<UserWithDriver> {
    const phone = this.phone(raw);
    const challenge = await this.check(phone, code);

    const existing = await this.findAccount(phone);
    if (phone === this.reviewPhone && existing && existing.role !== 'CUSTOMER') {
      throw new ForbiddenException('This number can only sign in as a customer.');
    }
    if (existing) {
      if (existing.role === 'ADMIN') throw new ForbiddenException('Admin accounts sign in with Google.');
      if (!existing.isActive) throw new ForbiddenException('This account has been deactivated.');
    } else if (phone !== this.reviewPhone) {
      // New number: the account needs a proven email too, so nothing is created until the
      // customer also signs in with Google. The code stays valid for that request.
      if (!idToken) {
        throw new UnprocessableEntityException({
          message: 'Continue with Google to add your email and finish creating your account.',
          code: 'email_required',
        });
      }
      const identity = await this.google.verify(idToken);
      return this.join(phone, challenge.id, identity);
    } else if (!name?.trim()) {
      // Code stays valid: the app asks for a name and sends it again.
      throw new UnprocessableEntityException({ message: 'Tell us your name to create your account.', code: 'name_required' });
    }

    await this.consume(challenge.id);

    if (existing) {
      return this.prisma.user.update({
        where: { id: existing.id },
        data: { phoneVerified: phone },
        include: { driverProfile: true },
      });
    }
    return this.prisma.user.create({
      data: {
        name: name!.trim().slice(0, 80),
        phone: display(phone),
        phoneVerified: phone,
        role: 'CUSTOMER',
        cart: { create: {} },
      },
      include: { driverProfile: true },
    });
  }

  /**
   * Adds a confirmed mobile number to a signed-in account (e.g. after Google sign-up,
   * so order updates reach the customer on WhatsApp).
   */
  async link(userId: string, raw: string, code: string, merge?: KeepName): Promise<UserWithDriver> {
    const phone = this.phone(raw);
    // Whose code this is and why it failed, for the "customers without a mobile" report.
    const latest = await this.prisma.otpChallenge.findFirst({ where: { phone }, orderBy: { createdAt: 'desc' } });
    if (latest && !latest.userId) {
      await this.prisma.otpChallenge.update({ where: { id: latest.id }, data: { userId } }).catch(() => undefined);
    }
    let challenge: Awaited<ReturnType<typeof this.check>>;
    let otherId: string | null;
    try {
      challenge = await this.check(phone, code);
      // One account per number: verified elsewhere, or saved on another account.
      otherId = await phoneOwner(this.prisma, phone, userId);
      if (otherId && !merge) {
        // The code proves the number is theirs, so the app may show that account's name and
        // offer to merge it into this one, or to sign in to it. The code stays valid for either.
        const [me, other] = await Promise.all([
          this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true, role: true } }),
          this.prisma.user.findUniqueOrThrow({ where: { id: otherId }, select: { name: true, role: true, isActive: true } }),
        ]);
        const canMerge = me.role === 'CUSTOMER' && other.role === 'CUSTOMER' && other.isActive;
        throw new ConflictException({
          message: canMerge ? PHONE_TAKEN_MERGE : PHONE_TAKEN_LINK,
          code: 'phone_taken',
          details: { canMerge, otherName: canMerge ? other.name : null },
        });
      }
    } catch (e) {
      if (latest) await this.fail(latest.id, e instanceof Error ? e.message : String(e));
      throw e;
    }
    await this.consume(challenge.id);
    if (otherId) {
      // Merged: the other account's number (and orders, addresses…) now belong to this one.
      await mergeAccounts(this.prisma, userId, otherId, merge!);
    }
    return this.prisma.user.update({
      where: { id: userId },
      data: { phone: display(phone), phoneVerified: phone },
      include: { driverProfile: true },
    });
  }

  /** Last step of a Google sign-up: the mobile number is confirmed with [code]. */
  async completeGoogleSignUp(raw: string, code: string, identity: GoogleIdentity): Promise<UserWithDriver> {
    const phone = this.phone(raw);
    const challenge = await this.check(phone, code);
    return this.join(phone, challenge.id, identity);
  }

  /**
   * Sign-up with both a confirmed mobile number and a Google-proven email. A new account is
   * created only now, with both. If either already has an account, the other is added to it
   * (same person, one account); if they belong to two different accounts nothing changes.
   */
  private async join(phone: string, challengeId: string, identity: GoogleIdentity): Promise<UserWithDriver> {
    const phoneOwnerId = await phoneOwner(this.prisma, phone);
    const byPhone = phoneOwnerId ? await this.prisma.user.findUniqueOrThrow({ where: { id: phoneOwnerId } }) : null;
    const byEmail = await this.prisma.user.findFirst({
      where: { OR: [{ email: identity.email, emailUnverified: false }, { googleSub: identity.sub }] },
    });
    if (byPhone && byEmail && byPhone.id !== byEmail.id) {
      throw new ConflictException({
        message: 'This number and this Google account are on two different GD Kites accounts. Sign in with one, then add the other from your profile to merge them.',
        code: 'accounts_split',
      });
    }
    const owner = byPhone ?? byEmail;
    if (owner) {
      if (owner.role === 'ADMIN') throw new ForbiddenException('Admin accounts sign in with Google.');
      if (!owner.isActive) throw new ForbiddenException('This account has been deactivated.');
      const otherGoogle = owner.googleSub && owner.googleSub !== identity.sub;
      const otherEmail = owner.email && !owner.emailUnverified && owner.email !== identity.email;
      if (otherGoogle || otherEmail) {
        throw new ConflictException({
          message: 'This number already has a GD Kites account with a different email. Sign in with this mobile number instead.',
          code: 'phone_taken',
        });
      }
      if (owner.phoneVerified && owner.phoneVerified !== phone) {
        throw new ConflictException({
          message: 'This Google account already has a GD Kites account with a different mobile number. Sign in with Google instead.',
          code: 'email_taken',
        });
      }
    }
    await this.consume(challengeId);
    return this.prisma.$transaction(async (tx) => {
      // An address typed (not proven) on some other account gives way to its Google owner.
      await tx.user.updateMany({
        where: { email: identity.email, emailUnverified: true, ...(owner ? { id: { not: owner.id } } : {}) },
        data: { email: null, emailUnverified: false },
      });
      const proven = { email: identity.email, emailUnverified: false, googleSub: identity.sub, phone: display(phone), phoneVerified: phone };
      if (owner) {
        return tx.user.update({
          where: { id: owner.id },
          data: { ...proven, photoUrl: owner.photoUrl ?? identity.photoUrl },
          include: { driverProfile: true },
        });
      }
      return tx.user.create({
        data: { ...proven, name: identity.name.trim().slice(0, 80) || 'Customer', photoUrl: identity.photoUrl, role: 'CUSTOMER', cart: { create: {} } },
        include: { driverProfile: true },
      });
    });
  }

  /** The live challenge for [phone] if [code] matches it; a wrong code uses up an attempt. */
  private async check(phone: string, code: string) {
    const challenge = await this.prisma.otpChallenge.findFirst({
      where: { phone, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!challenge) {
      // `otp_expired`: the app goes back to the code step (e.g. after a slow Google step).
      throw new BadRequestException({ message: 'This code has expired. Please request a new one.', code: 'otp_expired' });
    }
    if (challenge.attempts >= LOGIN_OTP.maxAttempts) {
      throw tooMany('Too many wrong attempts. Please request a new code.');
    }
    if (!sameHash(challenge.codeHash, this.hash(phone, code.trim()))) {
      const left = LOGIN_OTP.maxAttempts - challenge.attempts - 1;
      await this.prisma.otpChallenge.update({ where: { id: challenge.id }, data: { attempts: { increment: 1 } } });
      if (left <= 0) throw tooMany('Too many wrong attempts. Please request a new code.');
      throw new BadRequestException(`Incorrect code. ${left} ${left === 1 ? 'attempt' : 'attempts'} left.`);
    }
    return challenge;
  }

  /** Remembers why this code didn't work. */
  private async fail(id: string, why: string) {
    await this.prisma.otpChallenge.update({ where: { id }, data: { failure: why.slice(0, 200) } }).catch(() => undefined);
  }

  /** Single use, even under concurrent requests. */
  private async consume(id: string) {
    const used = await this.prisma.otpChallenge.updateMany({ where: { id, consumedAt: null }, data: { consumedAt: new Date() } });
    if (used.count === 0) throw new BadRequestException('This code was already used. Please request a new one.');
  }

  /** Account already proven for this number, else the one account whose saved phone matches. */
  private async findAccount(phone: string) {
    const verified = await this.prisma.user.findUnique({ where: { phoneVerified: phone }, include: { driverProfile: true } });
    if (verified) return verified;
    const ten = phone.slice(2);
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM "User"
      WHERE "phoneVerified" IS NULL AND right(regexp_replace(coalesce(phone, ''), '[^0-9]', '', 'g'), 10) = ${ten}`;
    if (rows.length > 1) {
      throw new ConflictException('This number is on more than one account. Please sign in with Google.');
    }
    return rows.length
      ? this.prisma.user.findUniqueOrThrow({ where: { id: rows[0].id }, include: { driverProfile: true } })
      : null;
  }
}

/** Shown when "Add your mobile number" finds the number on another account. */
export const PHONE_TAKEN_MERGE =
  'This number already has a GD Kites account. Merge it into this one, or sign in with this number instead.';

export const PHONE_TAKEN_LINK =
  'This number already has a GD Kites account. Sign in with this number to use that account.';

/** The gateway checked the number and WhatsApp says it has no account. */
export function isNotOnWhatsApp(error: string | null): boolean {
  return (error ?? '').toLowerCase().includes('not on whatsapp');
}

/** What the customer sees when the code could not be sent, by the gateway's error. */
export function sendFailureMessage(error: string | null, channel: 'whatsapp' | 'sms'): string {
  const e = (error ?? '').toLowerCase();
  if (isNotOnWhatsApp(error)) {
    return 'This number is not on WhatsApp. Check it: enter the 10-digit number you use on WhatsApp, without +91 or 0 in front.';
  }
  if (e.includes('allowlist')) return "Codes can't be sent to this number right now.";
  return channel === 'whatsapp'
    ? "We couldn't send the WhatsApp code just now. Please try again in a minute."
    : "We couldn't send the SMS just now. Please try again in a minute.";
}
