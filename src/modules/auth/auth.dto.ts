import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class GoogleTokenDto {
  /** Google ID token from the mobile Google Sign-In SDK. */
  @IsString()
  @MinLength(10)
  idToken: string;
}

export class GoogleSignInDto extends GoogleTokenDto {
  /**
   * New Google accounts only: the mobile number and its code from `otp/request`. Without
   * them a new account is not created (422 `phone_required`); the account is created once
   * the number is confirmed, or Google is added to the account that already has that number.
   */
  @IsOptional()
  @IsString()
  @MaxLength(20)
  phone?: string;

  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code.' })
  code?: string;
}

export class GoogleLinkDto extends GoogleTokenDto {
  /** The email has another account: merge it into this one, keeping this name (THIS) or the other's (OTHER). */
  @IsOptional()
  @IsIn(['THIS', 'OTHER'])
  merge?: 'THIS' | 'OTHER';
}

export class RefreshDto {
  @IsString()
  @MinLength(20)
  refreshToken: string;
}

export class OtpRequestDto {
  /** Indian mobile number, any common format (98220 11122, +91…). */
  @IsString()
  @MaxLength(20)
  phone: string;
}

export class PhoneLinkDto extends OtpRequestDto {
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code.' })
  code: string;

  /**
   * The number has another account: merge it into this one, keeping this account's name
   * (THIS) or the other's (OTHER). Without it the request fails with `phone_taken`.
   */
  @IsOptional()
  @IsIn(['THIS', 'OTHER'])
  merge?: 'THIS' | 'OTHER';
}

export class OtpVerifyDto extends OtpRequestDto {
  @Matches(/^\d{6}$/, { message: 'Enter the 6-digit code.' })
  code: string;

  /** Store-review number only, when it has no account yet. */
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(80)
  name?: string;

  /**
   * New numbers: a Google ID token proving the customer's email. Without it the API answers
   * 422 `email_required` (the code stays valid); the account is created with both.
   */
  @IsOptional()
  @IsString()
  @MinLength(10)
  idToken?: string;
}

export class AuthUserDto {
  id: string;
  email: string;
  name: string;
  phone: string | null;
  businessName: string | null;
  photoUrl: string | null;
  /** customer | driver | admin */
  role: string;
  driverId: string | null;
}

export class AuthSessionDto {
  accessToken: string;
  /** Kept for older clients; same as accessToken. */
  token: string;
  refreshToken: string;
  /** Access token lifetime in seconds. */
  expiresIn: number;
  user: AuthUserDto;
}
