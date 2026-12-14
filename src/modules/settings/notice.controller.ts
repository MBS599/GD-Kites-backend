import { Body, Controller, Delete, Get, Logger, Put } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import type { Role } from '@prisma/client';
import { Public, Roles } from '../../common/auth.decorators';
import { PrismaService } from '../../prisma/prisma.service';
import { RealtimeService } from '../realtime/realtime.service';
import { PushService } from '../sms/push.service';

export const NOTICE_LEVELS = ['INFO', 'WARNING'] as const;
export const NOTICE_AUDIENCES = ['ALL', 'CUSTOMERS', 'DRIVERS'] as const;

export class PostNoticeDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(3)
  @MaxLength(300)
  text!: string;

  @IsOptional() @IsIn(NOTICE_LEVELS) level?: (typeof NOTICE_LEVELS)[number];
  @IsOptional() @IsIn(NOTICE_AUDIENCES) audience?: (typeof NOTICE_AUDIENCES)[number];
  /** Hide it by itself after this many hours; leave out to keep it until removed. */
  @IsOptional() @IsInt() @Min(1) @Max(24 * 14) hours?: number;
  /** Also send a phone notification to the audience (once). */
  @IsOptional() @IsBoolean() push?: boolean;
}

type NoticeRow = {
  noticeText: string | null;
  noticeLevel: string;
  noticeAudience: string;
  noticeUntil: Date | null;
  noticeUpdatedAt: Date | null;
};

const SELECT = { noticeText: true, noticeLevel: true, noticeAudience: true, noticeUntil: true, noticeUpdatedAt: true } as const;

/** The live notice, or null when none is set or it has run out. */
export function noticeOut(s: NoticeRow | null, now = new Date()) {
  if (!s?.noticeText) return null;
  if (s.noticeUntil && s.noticeUntil <= now) return null;
  return {
    text: s.noticeText,
    level: s.noticeLevel,
    audience: s.noticeAudience,
    until: s.noticeUntil?.toISOString() ?? null,
    updatedAt: s.noticeUpdatedAt?.toISOString() ?? null,
  };
}

const rolesFor = (audience: string): Role[] =>
  audience === 'CUSTOMERS' ? ['CUSTOMER'] : audience === 'DRIVERS' ? ['DRIVER'] : ['CUSTOMER', 'DRIVER'];

/**
 * Service notice: an admin tells app users something is wrong (e.g. "WhatsApp is down,
 * sign-in codes may be late"). Shown at the top of the app and on the sign-in screen,
 * live over the socket, optionally with one push notification.
 */
@ApiTags('Notice')
@Controller('notice')
export class NoticeController {
  private readonly logger = new Logger(NoticeController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly push: PushService,
  ) {}

  /** Public: the sign-in screen shows it too. The app picks what fits the user's role. */
  @Public()
  @Get()
  async current() {
    const s = await this.prisma.appSettings.findUnique({ where: { id: 1 }, select: SELECT });
    return { notice: noticeOut(s) };
  }

  @ApiBearerAuth()
  @Roles('ADMIN')
  @Put()
  async post(@Body() dto: PostNoticeDto) {
    const audience = dto.audience ?? 'ALL';
    const data = {
      noticeText: dto.text,
      noticeLevel: dto.level ?? 'WARNING',
      noticeAudience: audience,
      noticeUntil: dto.hours ? new Date(Date.now() + dto.hours * 3_600_000) : null,
      noticeUpdatedAt: new Date(),
    };
    const s = await this.prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data, select: SELECT });
    const notice = noticeOut(s);
    this.realtime.noticeUpdated(notice);

    let pushed: number | null = null;
    if (dto.push) {
      const ids = (await this.prisma.user.findMany({ where: { role: { in: rolesFor(audience) }, isActive: true }, select: { id: true } })).map((u) => u.id);
      pushed = (await this.prisma.deviceToken.groupBy({ by: ['userId'], where: { userId: { in: ids } } })).length;
      // Many users: sent in the background so the admin isn't kept waiting.
      void this.push
        .notifyUsers(ids, { title: data.noticeLevel === 'WARNING' ? 'Service update' : 'GD Kites', body: dto.text, data: { type: 'notice' } })
        .catch((e) => this.logger.warn(`notice push: ${String(e)}`));
    }
    return { notice, pushed };
  }

  @ApiBearerAuth()
  @Roles('ADMIN')
  @Delete()
  async remove() {
    const data = { noticeText: null, noticeUntil: null, noticeUpdatedAt: new Date() };
    await this.prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, ...data }, update: data });
    this.realtime.noticeUpdated(null);
    return { notice: null };
  }
}
