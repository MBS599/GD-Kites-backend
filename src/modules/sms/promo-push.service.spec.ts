import { cartMessage, dueSlot, festivalMessage, festivalOut, promoMessage, PromoPushService } from './promo-push.service';

// IST = UTC+05:30
const ist = (day: string, hh: number, mm = 0) => new Date(Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10), hh, mm) - 330 * 60_000);

describe('promo push', () => {
  it('picks the latest slot passed today', () => {
    expect(dueSlot(ist('2026-12-16', 9, 59))).toBeNull();
    expect(dueSlot(ist('2026-12-16', 10))?.key).toBe('2026-12-16#10');
    expect(dueSlot(ist('2026-12-16', 15))?.key).toBe('2026-12-16#14');
    expect(dueSlot(ist('2026-12-16', 23, 59))?.key).toBe('2026-12-16#19');
  });

  it('rotates the text across slots', () => {
    const a = dueSlot(ist('2026-12-16', 10))!.index;
    const b = dueSlot(ist('2026-12-16', 14))!.index;
    expect(a).not.toBe(b);
    expect(promoMessage(a).data).toEqual({ type: 'promo' });
  });

  function setup(sentSlot: string | null, enabled = true) {
    const prisma = {
      appSettings: {
        findUnique: jest.fn().mockResolvedValue({ promoPushEnabled: enabled, promoPushSentSlot: sentSlot }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      user: { findMany: jest.fn().mockResolvedValue([{ id: 'u1' }, { id: 'u2' }]) },
      cart: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
    };
    const push = { enabled: true, notifyUsers: jest.fn().mockResolvedValue({ reachable: 2, sent: 2 }) };
    return { prisma, push, svc: new PromoPushService(prisma as never, push as never) };
  }

  it('sends once per slot to customers', async () => {
    const { svc, push, prisma } = setup('2026-12-16#10');
    expect(await svc.tick(ist('2026-12-16', 14, 1))).toBe(true);
    expect(push.notifyUsers).toHaveBeenCalledWith(['u1', 'u2'], expect.objectContaining({ data: { type: 'promo' } }));
    expect(prisma.user.findMany.mock.calls[0][0].where.role).toBe('CUSTOMER');
  });

  it('skips a slot already sent, or when turned off', async () => {
    expect(await setup('2026-12-16#14').svc.tick(ist('2026-12-16', 14, 30))).toBe(false);
    expect(await setup(null, false).svc.tick(ist('2026-12-16', 14, 30))).toBe(false);
  });

  const fest = { festivalName: 'Makar Sankranti', festivalDate: '2027-01-14', festivalText: null, festivalDays: 10 };

  it('runs the festival countdown only in its window', () => {
    expect(festivalOut(fest, ist('2027-01-03', 12))).toBeNull();
    expect(festivalOut(fest, ist('2027-01-04', 12))?.daysLeft).toBe(10);
    expect(festivalOut(fest, ist('2027-01-14', 23))?.daysLeft).toBe(0);
    expect(festivalOut(fest, ist('2027-01-15', 0))).toBeNull();
    expect(festivalOut({ ...fest, festivalName: null }, ist('2027-01-10', 12))).toBeNull();
    expect(festivalMessage(festivalOut(fest, ist('2027-01-09', 12))!).title).toBe('Makar Sankranti in 5 days 🪁');
    expect(festivalMessage(festivalOut(fest, ist('2027-01-13', 12))!).title).toBe('Makar Sankranti is tomorrow! 🪁');
    expect(festivalMessage(festivalOut({ ...fest, festivalText: 'Combos 20% off' }, ist('2027-01-14', 12))!).body).toBe('Combos 20% off');
  });

  it('uses the festival push for the evening slot only', async () => {
    const { svc, push, prisma } = setup(null);
    prisma.appSettings.findUnique.mockResolvedValue({ promoPushEnabled: true, promoPushSentSlot: null, ...fest });
    await svc.promoTick(ist('2027-01-10', 19, 5));
    expect(push.notifyUsers.mock.calls[0][1].data).toEqual({ type: 'festival' });
    await svc.promoTick(ist('2027-01-10', 14, 5));
    expect(push.notifyUsers.mock.calls[1][1].data).toEqual({ type: 'promo' });
  });

  describe('cart reminder', () => {
    function cartSetup(enabled = true) {
      const prisma = {
        appSettings: { findUnique: jest.fn().mockResolvedValue({ cartReminderEnabled: enabled, cartReminderHours: 2 }) },
        cart: {
          findMany: jest.fn().mockResolvedValue([{ id: 'c1', userId: 'u1', _count: { items: 3 } }]),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
      };
      const push = { enabled: true, notifyUser: jest.fn() };
      return { prisma, push, svc: new PromoPushService(prisma as never, push as never) };
    }

    it('reminds once per cart, 2 h after the last change', async () => {
      const { svc, push, prisma } = cartSetup();
      const now = ist('2026-12-16', 15);
      expect(await svc.cartTick(now)).toBe(1);
      const where = prisma.cart.findMany.mock.calls[0][0].where;
      expect(where.remindedAt).toBeNull();
      expect(where.updatedAt.lt).toEqual(new Date(now.getTime() - 2 * 3_600_000));
      expect(prisma.cart.updateMany).toHaveBeenCalledWith({ where: { id: 'c1', remindedAt: null }, data: { remindedAt: now } });
      expect(push.notifyUser).toHaveBeenCalledWith('u1', cartMessage(3));
    });

    it('stays quiet at night and when off', async () => {
      expect(await cartSetup().svc.cartTick(ist('2026-12-16', 22))).toBe(0);
      expect(await cartSetup().svc.cartTick(ist('2026-12-16', 7))).toBe(0);
      expect(await cartSetup(false).svc.cartTick(ist('2026-12-16', 15))).toBe(0);
    });

    it('skips a cart another sender claimed', async () => {
      const { svc, push, prisma } = cartSetup();
      prisma.cart.updateMany.mockResolvedValue({ count: 0 });
      expect(await svc.cartTick(ist('2026-12-16', 15))).toBe(0);
      expect(push.notifyUser).not.toHaveBeenCalled();
    });
  });
});
