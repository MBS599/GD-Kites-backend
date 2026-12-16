import { Body, Controller, Get, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Public, Roles } from '../../common/auth.decorators';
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
  constructor(private readonly prisma: PrismaService) {}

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
}
