import { BadRequestException, Body, Controller, Get, HttpCode, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Prisma } from '@prisma/client';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentUser, Roles, type AuthUser } from '../../common/auth.decorators';
import { pageArgs, PageQuery, toPage } from '../../common/paging';
import { PrismaService } from '../../prisma/prisma.service';
import { BillService } from '../orders/bills';
import { ResendBlockedError, resendBlocked, SmsService } from './sms.service';
import { SMS_TEMPLATES } from './sms.templates';
import { renderWhatsApp, WA_TEMPLATES } from './whatsapp.templates';

export class SmsTestDto {
  /** Defaults to the admin's own phone. */
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
}

/** Delivery statuses the log can be filtered by. */
const LOG_STATUSES = ['failed', 'sent', 'delivered', 'read', 'skipped', 'logged'] as const;
type LogStatus = (typeof LOG_STATUSES)[number];

export class SmsLogQuery extends PageQuery {
  /** failed: not sent or WhatsApp reported a failure; sent: went out, no receipt yet; delivered / read: WhatsApp receipt. */
  @IsOptional() @IsIn(LOG_STATUSES) status?: LogStatus;
  /** One message type, e.g. orderBill. */
  @IsOptional() @IsString() @MaxLength(40) event?: string;
  /** A mobile number (any part of it) or words in the message. */
  @IsOptional() @IsString() @MaxLength(80) q?: string;
}

/** Prisma filter for the log's status filter (the send result and WhatsApp's receipt together). */
function logStatusWhere(status: LogStatus): Prisma.SmsMessageWhereInput {
  switch (status) {
    case 'failed':
      return { OR: [{ status: 'FAILED' }, { deliveryStatus: 'failed' }] };
    case 'sent':
      return { status: 'SENT', OR: [{ deliveryStatus: null }, { deliveryStatus: 'sent' }] };
    case 'delivered':
    case 'read':
      return { status: 'SENT', deliveryStatus: status };
    case 'skipped':
      return { status: 'SKIPPED' };
    case 'logged':
      return { status: 'LOGGED' };
  }
}

/** The log's filters as a Prisma where clause. */
export function logWhere(q: Pick<SmsLogQuery, 'status' | 'event' | 'q'>): Prisma.SmsMessageWhereInput {
  const and: Prisma.SmsMessageWhereInput[] = [];
  if (q.status) and.push(logStatusWhere(q.status));
  if (q.event) and.push({ event: q.event });
  const text = q.q?.trim();
  if (text) {
    const digits = text.replace(/\D/g, '');
    // A number: matched on its digits (+91 98765 43210, 98765…); otherwise the message text.
    and.push(
      digits.length >= 3 && /^[\d\s+()-]+$/.test(text)
        ? { to: { contains: digits.length > 10 ? digits.slice(-10) : digits } }
        : { body: { contains: text, mode: 'insensitive' } },
    );
  }
  return and.length ? { AND: and } : {};
}

@ApiTags('SMS')
@ApiBearerAuth()
@Roles('ADMIN')
@Controller('sms')
export class SmsController {
  constructor(
    private readonly sms: SmsService,
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** Channel in use (WhatsApp or development log), push status and every message the app sends. */
  @Get('status')
  status() {
    const s = this.sms.status();
    return {
      ...s,
      channel: 'whatsapp',
      // What each WhatsApp message looks like (with example values).
      events: s.events.map((e) => ({
        ...e,
        audience: SMS_TEMPLATES[e.event].audience,
        text: renderWhatsApp(e.event, WA_TEMPLATES[e.event].examples),
        whatsappTemplate: WA_TEMPLATES[e.event].name,
      })),
    };
  }

  /** Delivery log, newest first; filtered by status, message type and number / text. */
  @Get('messages')
  async messages(@Query() q: SmsLogQuery) {
    const { limit, args } = pageArgs(q, 20);
    const rows = await this.prisma.smsMessage.findMany({ where: logWhere(q), orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...args });
    const page = toPage(rows, limit);
    return {
      messages: page.items.map((m) => ({
        id: m.id,
        event: m.event,
        to: m.to,
        body: m.body,
        status: m.status.toLowerCase(),
        provider: m.provider,
        error: m.error,
        deliveryStatus: m.deliveryStatus,
        createdAt: m.createdAt,
        // Why "Resend" isn't offered (null = it is).
        resendBlocked: m.event === 'orderBill' && !m.orderId ? 'No order for this bill.' : resendBlocked(m.event, this.sms.provider.name),
      })),
      nextCursor: page.nextCursor,
    };
  }

  @Post('test')
  @HttpCode(200)
  async test(@CurrentUser() user: AuthUser, @Body() dto: SmsTestDto) {
    const m = await this.sms.sendTest(dto.phone ?? user.phone ?? '', user.id);
    return { status: m.status.toLowerCase(), error: m.error, body: m.body, to: m.to };
  }

  /**
   * Sends a logged message again (e.g. it failed while WhatsApp was not connected) and waits for
   * WhatsApp's answer. A bill is sent again from its order, with a fresh PDF.
   */
  @Post('messages/:id/resend')
  @HttpCode(200)
  async resend(@Param('id', ParseUUIDPipe) id: string) {
    const m = await this.prisma.smsMessage.findUnique({ where: { id }, select: { event: true, orderId: true } });
    if (!m) throw new NotFoundException('Message not found.');
    if (m.event === 'orderBill') {
      if (!m.orderId) throw new BadRequestException('No order for this bill.');
      const r = await this.moduleRef.get(BillService, { strict: false }).resend(m.orderId);
      return { status: r.status.toLowerCase(), error: r.error, to: r.to };
    }
    try {
      const sent = (await this.sms.resend(id))!;
      return { status: sent.status.toLowerCase(), error: sent.error, to: sent.to };
    } catch (e) {
      if (e instanceof ResendBlockedError) throw new BadRequestException(e.message);
      throw e;
    }
  }
}
