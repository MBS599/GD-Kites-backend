import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { BROADCAST_BATCH, BROADCAST_COOLDOWN_MS, broadcastMessage, BroadcastService } from './broadcast.service';

const admin = { id: 'a1', name: 'Admin' };
const now = new Date('2026-12-19T10:00:00Z');

function setup(opts: { users?: { userId: string; _count: { _all: number } }[]; claimed?: number; enabled?: boolean } = {}) {
  const users = opts.users ?? [
    { userId: 'u1', _count: { _all: 2 } },
    { userId: 'u2', _count: { _all: 1 } },
  ];
  const prisma = {
    appSettings: {
      upsert: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: opts.claimed ?? 1 }),
      findUnique: jest.fn().mockResolvedValue({ lastBroadcastAt: new Date(now.getTime() - 60_000) }),
    },
    deviceToken: { groupBy: jest.fn().mockResolvedValue(users), count: jest.fn().mockResolvedValue(3) },
    user: { count: jest.fn().mockResolvedValue(2) },
    pushBroadcast: {
      create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'b1', ...data })),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const push = {
    enabled: opts.enabled ?? true,
    sendCounted: jest.fn().mockImplementation((id: string) => Promise.resolve(id === 'u1' ? { devices: 2, ok: 1 } : { devices: 1, ok: 1 })),
  };
  return { prisma, push, svc: new BroadcastService(prisma as never, push as never) };
}

describe('broadcast push', () => {
  it('builds the tap data the customer app reads', () => {
    expect(broadcastMessage('b1', { title: 'T', body: 'B' }).data).toEqual({ type: 'broadcast', broadcastId: 'b1', screen: 'home' });
    expect(broadcastMessage('b1', { title: 'T', body: 'B', screen: 'cart', url: 'https://x.in' }).data).toEqual({
      type: 'broadcast',
      broadcastId: 'b1',
      screen: 'cart',
      url: 'https://x.in',
    });
  });

  it('records it, returns at once and sends to active customers with the app', async () => {
    const { svc, prisma, push } = setup();
    const rec = await svc.send({ title: 'Sale', body: '20% off', screen: 'home' }, admin, now);
    expect(rec).toMatchObject({ id: 'b1', targetUsers: 2, targetDevices: 3, sentById: 'a1', sentByName: 'Admin' });
    expect(prisma.deviceToken.groupBy.mock.calls[0][0].where.user).toMatchObject({ role: 'CUSTOMER', isActive: true });
    await svc.running;
    expect(push.sendCounted).toHaveBeenCalledTimes(2);
    expect(push.sendCounted.mock.calls[0][1]).toMatchObject({ title: 'Sale', body: '20% off', data: { type: 'broadcast' } });
    expect(prisma.pushBroadcast.update).toHaveBeenCalledWith({ where: { id: 'b1' }, data: { sentDevices: 2, failedDevices: 1 } });
    expect(prisma.pushBroadcast.update).toHaveBeenLastCalledWith({ where: { id: 'b1' }, data: { status: 'done', finishedAt: expect.any(Date) } });
  });

  it('saves progress after each batch and counts a failed user as all their devices', async () => {
    const users = Array.from({ length: BROADCAST_BATCH + 1 }, (_, i) => ({ userId: `x${i}`, _count: { _all: 1 } }));
    const { svc, prisma, push } = setup({ users });
    push.sendCounted.mockImplementation((id: string) => (id === 'x0' ? Promise.reject(new Error('down')) : Promise.resolve({ devices: 1, ok: 1 })));
    await svc.send({ title: 'T', body: 'B' }, admin, now);
    await svc.running;
    const progress = prisma.pushBroadcast.update.mock.calls.map((c) => c[0].data).filter((d) => 'sentDevices' in d);
    expect(progress).toEqual([
      { sentDevices: BROADCAST_BATCH - 1, failedDevices: 1 },
      { sentDevices: BROADCAST_BATCH, failedDevices: 1 },
    ]);
  });

  it('refuses a second broadcast within the cooldown', async () => {
    const { svc, prisma, push } = setup({ claimed: 0 });
    const err = await svc.send({ title: 'T', body: 'B' }, admin, now).catch((e) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(429);
    expect(prisma.pushBroadcast.create).not.toHaveBeenCalled();
    expect(push.sendCounted).not.toHaveBeenCalled();
    // The claim only goes through once the last broadcast is older than the cooldown.
    const where = prisma.appSettings.updateMany.mock.calls[0][0].where;
    expect(where.OR[1].lastBroadcastAt.lte).toEqual(new Date(now.getTime() - BROADCAST_COOLDOWN_MS));
  });

  it('refuses when push is not set up', async () => {
    const { svc } = setup({ enabled: false });
    await expect(svc.send({ title: 'T', body: 'B' }, admin, now)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('marks it done at once when no customer has the app', async () => {
    const { svc, push } = setup({ users: [] });
    const rec = await svc.send({ title: 'T', body: 'B' }, admin, now);
    expect(rec).toMatchObject({ status: 'done', targetUsers: 0 });
    expect(svc.running).toBeNull();
    expect(push.sendCounted).not.toHaveBeenCalled();
  });

  it('reports the audience and the cooldown', async () => {
    const { svc } = setup();
    const a = await svc.audience(now);
    expect(a).toMatchObject({ customers: 2, devices: 3, enabled: true });
    expect(a.nextAllowedAt).toEqual(new Date(now.getTime() - 60_000 + BROADCAST_COOLDOWN_MS));
  });
});
