import { ConflictException, ForbiddenException, Injectable, UnauthorizedException, UnprocessableEntityException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AccessPayload } from '../../common/auth.guards';
import { userOut, type UserWithDriver } from '../../common/serializers';
import { AppConfig } from '../../config/app-config.service';
import { PrismaService } from '../../prisma/prisma.service';
import { mergeAccounts, type KeepName } from '../users/account-ops';
import { GoogleVerifier, type GoogleIdentity } from './google-verifier.service';
import { PhoneOtpService } from './phone-otp.service';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: AppConfig,
    private readonly google: GoogleVerifier,
    private readonly phoneOtp: PhoneOtpService,
  ) {}

  async signInWithGoogle(idToken: string, userAgent?: string, phone?: string, code?: string) {
    const identity = await this.google.verify(idToken);
    const user = await this.upsertFromGoogle(identity, phone, code);
    return this.issueSession(user, randomUUID(), userAgent);
  }

  /**
   * Adds Google sign-in (and its email) to the signed-in customer, e.g. a mobile-number account
   * whose email already has a Google account. That account is merged into this one when
   * [merge] says whose name to keep; without it the request fails with `email_taken`
   * (Google proved the email is theirs, so the other account's name is shown).
   */
  async linkGoogle(userId: string, idToken: string, merge?: KeepName): Promise<UserWithDriver> {
    const identity = await this.google.verify(idToken);
    const me = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (me.role !== 'CUSTOMER') throw new ForbiddenException('Staff accounts are managed by an admin.');
    if (me.googleSub && me.googleSub !== identity.sub) {
      throw new ConflictException('This account is already linked to a different Google account.');
    }
    const other = await this.prisma.user.findFirst({
      where: { id: { not: me.id }, OR: [{ email: identity.email }, { googleSub: identity.sub }] },
      select: { id: true, name: true, role: true, isActive: true },
    });
    if (other) {
      const canMerge = other.role === 'CUSTOMER' && other.isActive;
      if (!merge || !canMerge) {
        throw new ConflictException({
          message: canMerge
            ? 'This email already has a GD Kites account. Merge it into this one?'
            : 'This email is used by another GD Kites account. Please contact GD Kite Center.',
          code: 'email_taken',
          details: { canMerge, otherName: canMerge ? other.name : null },
        });
      }
      await mergeAccounts(this.prisma, me.id, other.id, merge);
    }
    return this.prisma.user.update({
      where: { id: me.id },
      data: {
        email: identity.email,
        emailUnverified: false,
        googleSub: identity.sub,
        photoUrl: me.photoUrl ?? identity.photoUrl,
      },
      include: { driverProfile: true },
    });
  }

  /**
   * Refresh token rotation. A valid token is revoked and replaced. Presenting a
   * token that was already rotated means it leaked: the whole family is revoked —
   * except a retry within minutes of the rotation whose new token was never used
   * (the app lost the response on a bad network, or two requests refreshed at once).
   */
  async refresh(refreshToken: string, userAgent?: string) {
    const hash = sha256(refreshToken);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash: hash } });
    if (!stored) throw new UnauthorizedException('Session expired. Please sign in again.');
    if (stored.expiresAt < new Date()) throw new UnauthorizedException('Session expired. Please sign in again.');

    const user = await this.prisma.user.findUnique({ where: { id: stored.userId }, include: { driverProfile: true } });
    if (!user || !user.isActive) throw new UnauthorizedException('Session expired. Please sign in again.');

    // Conditional revoke: of two concurrent refreshes with the same token, only one wins here.
    const revoked = stored.revokedAt
      ? { count: 0 }
      : await this.prisma.refreshToken.updateMany({ where: { id: stored.id, revokedAt: null }, data: { revokedAt: new Date() } });
    if (revoked.count === 0) {
      if (!(await this.isRetryOfRecentRotation(stored.id))) {
        await this.prisma.refreshToken.updateMany({
          where: { familyId: stored.familyId, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        throw new UnauthorizedException('Session expired. Please sign in again.');
      }
    }

    const session = await this.issueSession(user, stored.familyId, userAgent);
    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { replacedBy: session.refreshTokenId },
    });
    return session;
  }

  /**
   * A rotated token presented again: allowed shortly after the rotation while its replacement
   * is unused (the app lost the response, or two requests refreshed at once). A token revoked
   * by sign-out or by an admin has no replacement, so it never passes.
   */
  private async isRetryOfRecentRotation(id: string) {
    let t = await this.prisma.refreshToken.findUnique({ where: { id } });
    if (!t?.revokedAt || t.revokedAt.getTime() < Date.now() - REFRESH_RETRY_GRACE_MS) return false;
    // A concurrent rotation may still be saving its replacement.
    for (let i = 0; i < 10 && !t?.replacedBy && t!.revokedAt!.getTime() > Date.now() - 5_000; i++) {
      await new Promise((r) => setTimeout(r, 200));
      t = await this.prisma.refreshToken.findUnique({ where: { id } });
    }
    if (!t?.replacedBy) return false;
    const next = await this.prisma.refreshToken.findUnique({ where: { id: t.replacedBy } });
    return !!next && !next.revokedAt && !next.replacedBy;
  }

  /** Revokes the presented refresh token's whole family (this device). */
  async logout(refreshToken: string | undefined, userId: string) {
    if (!refreshToken) return;
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash: sha256(refreshToken) } });
    if (!stored || stored.userId !== userId) return;
    await this.prisma.refreshToken.updateMany({
      where: { familyId: stored.familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  private async upsertFromGoogle(identity: GoogleIdentity, phone?: string, code?: string): Promise<UserWithDriver> {
    const existing = await this.prisma.user.findUnique({
      where: { email: identity.email },
      include: { driverProfile: true },
    });
    if (existing && !existing.emailUnverified) {
      if (!existing.isActive) throw new ForbiddenException('This account has been deactivated.');
      if (existing.googleSub && existing.googleSub !== identity.sub) {
        throw new UnauthorizedException('This email is linked to a different Google account.');
      }
      return this.prisma.user.update({
        where: { id: existing.id },
        data: { googleSub: identity.sub, photoUrl: identity.photoUrl ?? existing.photoUrl },
        include: { driverProfile: true },
      });
    }
    // Public sign-up never grants elevated roles.
    if (this.config.get('BOOTSTRAP_ADMIN_EMAILS').includes(identity.email)) {
      if (existing) await this.prisma.user.update({ where: { id: existing.id }, data: { email: null, emailUnverified: false } });
      return this.prisma.user.create({
        data: { email: identity.email, name: identity.name, photoUrl: identity.photoUrl, googleSub: identity.sub, role: 'ADMIN' },
        include: { driverProfile: true },
      });
    }
    // New customer: nothing is created until the mobile number is confirmed too, so the same
    // person can't end up with one account for Google and another for their number.
    if (!phone || !code) {
      throw new UnprocessableEntityException({
        message: 'Add your mobile number to finish creating your account.',
        code: 'phone_required',
        details: { name: identity.name, email: identity.email },
      });
    }
    return this.phoneOtp.completeGoogleSignUp(phone, code, identity);
  }

  /** New session (fresh refresh-token family) for a user verified another way, e.g. SMS code. */
  startSession(user: UserWithDriver, userAgent?: string) {
    return this.issueSession(user, randomUUID(), userAgent);
  }

  private async issueSession(user: UserWithDriver, familyId: string, userAgent?: string) {
    const payload: AccessPayload = { sub: user.id, role: user.role };
    const accessToken = await this.jwt.signAsync(payload, {
      secret: this.config.get('JWT_ACCESS_SECRET'),
      expiresIn: this.config.get('JWT_ACCESS_TTL') as never,
    });
    const refreshToken = randomBytes(48).toString('base64url');
    const ttlDays = this.config.get('JWT_REFRESH_TTL_DAYS');
    const record = await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: sha256(refreshToken),
        familyId,
        expiresAt: new Date(Date.now() + ttlDays * 86_400_000),
        userAgent: userAgent?.slice(0, 200),
      },
    });
    const decoded = this.jwt.decode(accessToken) as { exp: number; iat: number };
    return {
      accessToken,
      token: accessToken,
      refreshToken,
      expiresIn: decoded.exp - decoded.iat,
      user: userOut(user),
      refreshTokenId: record.id,
    };
  }
}

/** How long a rotated refresh token can still be retried (the app lost the response). */
const REFRESH_RETRY_GRACE_MS = 5 * 60_000;
