import { HttpException, HttpStatus, ServiceUnavailableException } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import { ApiExceptionFilter, clientOf, LoggedHttpException } from './http-exception.filter';

function run(exception: unknown, headers: Record<string, string> = {}) {
  const created: Record<string, unknown>[] = [];
  const prisma = {
    errorLog: { create: ({ data }: { data: Record<string, unknown> }) => (created.push(data), Promise.resolve(data)) },
  } as unknown as PrismaService;
  let status = 0;
  let body: unknown;
  const res = {
    status: (s: number) => ((status = s), res),
    json: (b: unknown) => (body = b),
  };
  const req = { method: 'POST', originalUrl: '/api/v1/auth/otp/request', headers };
  const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) } as unknown as ArgumentsHost;
  new ApiExceptionFilter(prisma).catch(exception, host);
  return { status, body, created };
}

describe('API errors in the admin error log', () => {
  it('a logged 400 reaches the user as 400 and the log with its note and the client', () => {
    const { status, body, created } = run(
      new LoggedHttpException({ message: 'This number is not on WhatsApp.', code: 'not_on_whatsapp' }, HttpStatus.BAD_REQUEST, 'number 9191******11'),
      { 'user-agent': 'Dart/3.13 (dart:io)', 'x-app-platform': 'android', 'x-app-version': '1.0.0+105' },
    );
    expect(status).toBe(400);
    expect(body).toEqual({ error: { code: 'not_on_whatsapp', message: 'This number is not on WhatsApp.', details: undefined } });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      message: 'This number is not on WhatsApp. [number 9191******11]',
      platform: 'android',
      appVersion: '1.0.0+105',
    });
  });

  it('server failures are still logged; plain 4xx are not', () => {
    expect(run(new ServiceUnavailableException('WhatsApp is busy.')).created).toHaveLength(1);
    expect(run(new LoggedHttpException({ message: 'x' }, 400, 'n')).created).toHaveLength(1);
    expect(run(new HttpException('Bad input', 400)).created).toHaveLength(0);
  });

  it('names older app builds and browsers by their user agent', () => {
    const req = (headers: Record<string, string>) => ({ headers }) as never;
    expect(clientOf(req({ 'user-agent': 'Dart/3.13 (dart:io)' })).platform).toBe('app (older build)');
    expect(clientOf(req({ 'user-agent': 'Mozilla/5.0 (Linux; Android 14)' })).platform).toBe('browser');
    expect(clientOf(req({})).platform).toBeNull();
  });
});
