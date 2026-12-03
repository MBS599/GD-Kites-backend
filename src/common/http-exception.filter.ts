import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { Request, Response } from 'express';
import { PrismaService } from '../prisma/prisma.service';

const CODES: Record<number, string> = {
  400: 'bad_request',
  401: 'unauthorized',
  403: 'forbidden',
  404: 'not_found',
  409: 'conflict',
  413: 'payload_too_large',
  422: 'unprocessable',
  429: 'too_many_requests',
};

/**
 * A user-facing 4xx the admin still wants in the error log, with a note the user doesn't see
 * (e.g. the masked number WhatsApp turned down).
 */
export class LoggedHttpException extends HttpException {
  constructor(
    response: { message: string; code?: string },
    status: number,
    readonly logNote: string,
  ) {
    super(response, status);
  }
}

/** Which client sent the request: the app sends X-App-Platform / X-App-Version (from build 105 on). */
export function clientOf(req: Request | undefined): { platform: string | null; appVersion: string | null; device: string | null } {
  const header = (name: string) => {
    const v = req?.headers?.[name];
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : null;
  };
  const rawUa = req?.headers?.['user-agent'];
  const ua = typeof rawUa === 'string' && rawUa ? rawUa.slice(0, 200) : null;
  let platform = header('x-app-platform');
  // Older app builds send no headers; Dart's HTTP client still names itself.
  if (!platform && ua) platform = ua.startsWith('Dart/') ? 'app (older build)' : 'browser';
  return { platform, appVersion: header('x-app-version'), device: ua };
}

/**
 * Every error leaves the API as `{ error: { code, message, details? } }`.
 * `message` is always safe to show to end users.
 */
@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger('ApiError');

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  catch(exception: unknown, host: ArgumentsHost) {
    const res = host.switchToHttp().getResponse<Response>();
    const { status, message, details, code } = this.describe(exception);
    if (status >= 500 || exception instanceof LoggedHttpException) {
      this.record(exception, host.switchToHttp().getRequest<Request & { user?: { id: string } }>());
    }
    res.status(status).json({ error: { code: code ?? CODES[status] ?? 'error', message, details } });
  }

  /** Server errors go in the admin's error log too (never blocks or breaks the response). */
  private record(e: unknown, req: Request & { user?: { id: string } }) {
    if (!this.prisma) return;
    const err = e instanceof Error ? e : new Error(String(e));
    const note = e instanceof LoggedHttpException ? ` [${e.logNote}]` : '';
    this.prisma.errorLog
      .create({
        data: {
          source: 'server',
          userId: req?.user?.id ?? null,
          message: `${err.message}${note}`.slice(0, 2000),
          ...clientOf(req),
          stack: err.stack?.slice(0, 8000) ?? null,
          screen: req ? `${req.method} ${(req.originalUrl ?? req.url ?? '').split('?')[0]}`.slice(0, 200) : null,
        },
      })
      .catch(() => undefined);
  }

  private describe(e: unknown): { status: number; message: string; details?: unknown; code?: string } {
    if (e instanceof HttpException) {
      const status = e.getStatus();
      const body = e.getResponse();
      if (typeof body === 'object' && body !== null) {
        const msg = (body as { message?: unknown }).message;
        if (Array.isArray(msg)) {
          // class-validator: first message for users, full list as details.
          return { status, message: String(msg[0] ?? 'Invalid request.'), details: msg };
        }
        // Services may attach a machine-readable `code` (e.g. name_required) and `details`.
        const { code, details } = body as { code?: unknown; details?: unknown };
        if (typeof msg === 'string') {
          return { status, message: msg, details, code: typeof code === 'string' ? code : undefined };
        }
      }
      return { status, message: e.message };
    }
    if (e instanceof Prisma.PrismaClientKnownRequestError) {
      if (e.code === 'P2025') return { status: 404, message: 'Resource not found.' };
      if (e.code === 'P2002') return { status: 409, message: 'A record with these details already exists.' };
      if (e.code === 'P2003') return { status: 409, message: 'This record is referenced by other data.' };
    }
    this.logger.error(e instanceof Error ? e.stack : String(e));
    return { status: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Something went wrong. Please try again.' };
  }
}
