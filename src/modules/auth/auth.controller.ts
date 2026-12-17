import { Body, Controller, Get, Headers, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, Public, type AuthUser } from '../../common/auth.decorators';
import { AccessTokenVerifier } from '../../common/auth.guards';
import { userOut } from '../../common/serializers';
import { AppConfig } from '../../config/app-config.service';
import { SettingsService } from '../settings/settings.controller';
import { AuthSessionDto, GoogleLinkDto, GoogleSignInDto, OtpRequestDto, OtpVerifyDto, PhoneLinkDto, RefreshDto } from './auth.dto';
import { PhoneOtpService } from './phone-otp.service';
import { AuthService } from './auth.service';

type Session = Awaited<ReturnType<AuthService['refresh']>>;
const strip = ({ refreshTokenId: _, ...rest }: Session) => rest;

@ApiTags('Auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: AppConfig,
    private readonly phoneOtp: PhoneOtpService,
    private readonly settings: SettingsService,
    private readonly tokens: AccessTokenVerifier,
  ) {}

  /**
   * Exchange a Google ID token for an access + refresh token pair. A Google account with no
   * GD Kites account yet must also send `phone` + `code` (422 `phone_required` otherwise):
   * the account is only created once every sign-up step is done.
   */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('google')
  @HttpCode(200)
  @ApiOkResponse({ type: AuthSessionDto })
  async google(@Body() dto: GoogleSignInDto, @Headers('user-agent') ua?: string) {
    return strip(await this.auth.signInWithGoogle(dto.idToken, ua, dto.phone, dto.code));
  }

  /**
   * Adds Google sign-in to the signed-in customer (proves their email). If that email has
   * another account it fails with `email_taken`, or merges it when `merge` is given.
   */
  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('google/link')
  @HttpCode(200)
  async googleLink(@CurrentUser() user: AuthUser, @Body() dto: GoogleLinkDto) {
    return { user: userOut(await this.auth.linkGoogle(user.id, dto.idToken, dto.merge)) };
  }

  /** Send a 6-digit sign-in code by SMS. Rate-limited per number and per IP. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('otp/request')
  @HttpCode(200)
  async otpRequest(@Body() dto: OtpRequestDto, @Headers('authorization') authorization?: string) {
    // Signed in (adding a mobile after Google sign-in): remember whose code it is, for support.
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
    const user = token ? await this.tokens.verify(token).catch(() => null) : null;
    return this.phoneOtp.request(dto.phone, user?.id);
  }

  /**
   * Exchange the SMS code for a session. New numbers become customer accounts once the
   * email is proven too (send `idToken`; without it 422 `email_required`, code stays valid).
   */
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('otp/verify')
  @HttpCode(200)
  @ApiOkResponse({ type: AuthSessionDto })
  async otpVerify(@Body() dto: OtpVerifyDto, @Headers('user-agent') ua?: string) {
    const user = await this.phoneOtp.verify(dto.phone, dto.code, dto.name, dto.idToken);
    return strip(await this.auth.startSession(user, ua));
  }

  /**
   * Adds a mobile number to the signed-in account, confirmed with a code from
   * `otp/request`. Order updates on WhatsApp go to this number.
   */
  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('phone/verify')
  @HttpCode(200)
  async phoneVerify(@CurrentUser() user: AuthUser, @Body() dto: PhoneLinkDto) {
    return { user: userOut(await this.phoneOtp.link(user.id, dto.phone, dto.code, dto.merge)) };
  }

  /** Rotate the refresh token. The old refresh token becomes invalid. */
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  @ApiOkResponse({ type: AuthSessionDto })
  async refresh(@Body() dto: RefreshDto, @Headers('user-agent') ua?: string) {
    return strip(await this.auth.refresh(dto.refreshToken, ua));
  }

  @ApiBearerAuth()
  @Post('logout')
  @HttpCode(204)
  async logout(@CurrentUser() user: AuthUser, @Body() dto: Partial<RefreshDto>) {
    await this.auth.logout(dto?.refreshToken, user.id);
  }

  @ApiBearerAuth()
  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return { user: userOut(user) };
  }

  /**
   * Public flags the app uses to decide which sign-in options to show, plus the shop's
   * contact number: the phone linked to WhatsApp, or null (then no number is shown).
   */
  @Public()
  @Get('config')
  async authConfig() {
    const linked = this.config.get('MESSAGING_PROVIDER') === 'wwebjs';
    return {
      googleConfigured: this.config.get('GOOGLE_CLIENT_ID').length > 0,
      otpLogin: this.phoneOtp.enabled,
      otpChannel: this.phoneOtp.channel,
      supportPhone: linked ? await this.settings.contactNumber() : null,
      /** Smallest cart value (goods, before delivery) in rupees; 0 = no minimum. */
      minOrderValue: await this.settings.minOrderValue(),
      /** "Rate us on Google" link; null = not set. */
      googleReviewUrl: await this.settings.googleReviewUrl(),
    };
  }

}
