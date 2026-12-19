import { Body, Controller, Get, Post, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { Throttle } from '@nestjs/throttler';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength } from 'class-validator';
import { CurrentUser, Public, Roles, type AuthUser } from '../../common/auth.decorators';
import { BROADCAST_SCREENS, BroadcastService, type BroadcastScreen } from './broadcast.service';
import { PrismaService } from '../../prisma/prisma.service';
import { festivalOut } from './promo-push.service';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() || null : value);

export class MarketingDto {
  /** "Shop for kites" pushes at 10 AM, 2 PM and 7 PM. */
  @IsOptional() @IsBoolean() promoPushEnabled?: boolean;
  @IsOptional() @IsBoolean() cartReminderEnabled?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(24) cartReminderHours?: number;
  /** Empty name = no festival countdown. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) festivalName?: string | null;
  @IsOptional() @Transform(trim) @IsString() @Matches(/^\d{4}-\d{2}-\d{2}$/) festivalDate?: string | null;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(160) festivalText?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(60) festivalDays?: number;
}

const trimReq = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** A custom push to every customer. */
export class BroadcastDto {
  @Transform(trimReq) @IsString() @MinLength(2) @MaxLength(65) title: string;
  @Transform(trimReq) @IsString() @MinLength(2) @MaxLength(240) body: string;
  /** Screen the app opens on tap (default home). */
  @IsOptional() @IsIn([...BROADCAST_SCREENS]) screen?: BroadcastScreen | null;
  /** Optional https link opened on tap instead. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500) @Matches(/^https:\/\/\S+$/, { message: 'Link must start with https://' })
  url?: string | null;
}

const SELECT = {
  promoPushEnabled: true,
  cartReminderEnabled: true,
  cartReminderHours: true,
  festivalName: true,
  festivalDate: true,
  festivalText: true,
  festivalDays: true,
} as const;

/** Admin-run marketing: daily reminders, cart reminder, festival countdown. */
@ApiTags('Marketing')
@Controller('marketing')
export class MarketingController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly broadcasts: BroadcastService,
  ) {}

  /** The festival countdown for the customer home screen (null when none is running). */
  @Public()
  @Get('festival')
  async festival() {
    const s = await this.prisma.appSettings.findUnique({ where: { id: 1 }, select: SELECT });
    return { festival: festivalOut(s) };
  }

  @ApiBearerAuth()
  @Roles('ADMIN')
  @Get('settings')
  async settings() {
    const s = await this.prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {}, select: SELECT });
    return { ...s, festival: festivalOut(s) };
  }

  @ApiBearerAuth()
  @Roles('ADMIN')
  @Put('settings')
  async update(@Body() dto: MarketingDto) {
    const s = await this.prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, ...dto }, update: dto, select: SELECT });
    return { ...s, festival: festivalOut(s) };
  }

  /** Who a broadcast reaches now ("Send to N customers?") and when the next one is allowed. */
  @ApiBearerAuth()
  @Roles('ADMIN')
  @Get('broadcasts/audience')
  audience() {
    return this.broadcasts.audience();
  }

  /** Past broadcasts, newest first (with live progress while one is sending). */
  @ApiBearerAuth()
  @Roles('ADMIN')
  @Get('broadcasts')
  async broadcastList() {
    return { items: await this.broadcasts.list() };
  }

  /** Sends a custom push to every customer with the app; returns at once, sending runs in the background. */
  @ApiBearerAuth()
  @Roles('ADMIN')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @Post('broadcasts')
  broadcast(@CurrentUser() user: AuthUser, @Body() dto: BroadcastDto) {
    return this.broadcasts.send(dto, { id: user.id, name: user.name });
  }
}
