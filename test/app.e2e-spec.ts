import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { AddressInfo } from 'node:net';
import { io, type Socket } from 'socket.io-client';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/bootstrap';
import { AuthService } from '../src/modules/auth/auth.service';
import { PhoneOtpService } from '../src/modules/auth/phone-otp.service';
import { GoogleVerifier } from '../src/modules/auth/google-verifier.service';
import { GeoService } from '../src/modules/geo/geo.service';
import { RoadDistanceService } from '../src/modules/routing/road-distance.service';
import { roadDistanceKm } from '../src/domain/geo';
import { hashOtp, OtpGenerator } from '../src/modules/sms/otp';
import { SmsService } from '../src/modules/sms/sms.service';
import { PushService } from '../src/modules/sms/push.service';
import { createHmac } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { RazorpayClient, type RzpPayment } from '../src/modules/payments/razorpay.client';

const API = '/api/v1';

type Session = { accessToken: string; refreshToken: string; user: { id: string; role: string; driverId: string | null } };

describe('GD Kite Center API (e2e)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;
  let prisma: PrismaService;
  let baseUrl: string;
  let customer: Session;
  let admin: Session;
  let driver: Session;
  let otherDriver: Session;

  // The API has no password-less sign-in: sessions for seeded accounts are started in-process.
  const login = async (email: string): Promise<Session> => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email }, include: { driverProfile: true } });
    const { refreshTokenId: _, ...session } = await app.get(AuthService).startSession(user);
    return session;
  };
  const auth = (s: Session) => ({ Authorization: `Bearer ${s.accessToken}` });
  /** Google sign-up's last step: confirm a mobile number (stub code 123456). */
  const googleSignUp = async (idToken: string, phone: string, status = 200) => {
    const n = phone.replace(/\D/g, '').slice(-10);
    await prisma.otpChallenge.deleteMany({ where: { phone: `91${n}` } });
    await app.get(PhoneOtpService).request(n); // in-process: the HTTP request limit is per minute
    return http.post(`${API}/auth/google`).send({ idToken, phone: n, code: '123456' }).expect(status);
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      // Google itself is not reachable in tests; the verifier is the only stub.
      .overrideProvider(GoogleVerifier)
      .useValue({
        verify: async (token: string) => {
          // "google:<email>" signs in as that Google account (tests of email linking).
          if (token.startsWith('google:')) {
            const email = token.slice('google:'.length);
            return { sub: `google-sub-${email}`, email, name: 'Google Owner' };
          }
          if (token !== 'valid-google-token-new-user') throw new (await import('@nestjs/common')).UnauthorizedException('bad');
          return { sub: 'google-sub-123', email: 'new.shop@example.com', name: 'New Shop' };
        },
      })
      // External geocoder stubbed: e2e tests must not depend on the internet.
      .overrideProvider(GeoService)
      .useValue({
        reverse: async () => ({
          label: 'Marketyard, Mukund Nagar, Pune',
          full: 'Marketyard, Mukund Nagar, Pune, Maharashtra, 411001, India',
          area: 'Mukund Nagar',
          city: 'Pune',
          pincode: '411001',
          state: 'Maharashtra',
        }),
        searchEnabled: false,
      })
      // Road router stubbed with the straight-line estimate (no internet in tests).
      .overrideProvider(RoadDistanceService)
      .useValue({ km: async (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => roadDistanceKm(a.lat, a.lng, b.lat, b.lng) })
      // Predictable one-time codes: login OTP 123456, delivery OTP 1234.
      .overrideProvider(OtpGenerator)
      .useValue({ code: (digits: number) => '123456'.slice(0, digits) })
      .compile();
    app = moduleRef.createNestApplication<NestExpressApplication>({ rawBody: true });
    configureApp(app);
    await app.listen(0);
    baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    http = request(app.getHttpServer());
    prisma = app.get(PrismaService);

    customer = await login('mayur.traders@gmail.com');
    admin = await login('admin@gdkitecenter.in');
    driver = await login('rahul.patil@gdkitecenter.in');
    otherDriver = await login('suresh.more@gdkitecenter.in');
    // Most tests place small orders; the minimum order value has its own test.
    await prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, minOrderValue: 0 }, update: { minOrderValue: 0 } });
  });

  afterAll(async () => {
    await app.close();
  });

  describe('authentication', () => {
    it('rejects requests without a token', async () => {
      const res = await http.get(`${API}/orders`).expect(401);
      expect(res.body.error.code).toBe('unauthorized');
    });

    it('Google sign-in creates a CUSTOMER — never an elevated role', async () => {
      // No account until the mobile number is confirmed too.
      const ask = await http.post(`${API}/auth/google`).send({ idToken: 'valid-google-token-new-user' }).expect(422);
      expect(ask.body.error).toMatchObject({ code: 'phone_required', details: { name: 'New Shop', email: 'new.shop@example.com' } });
      expect(await prisma.user.count({ where: { email: 'new.shop@example.com' } })).toBe(0);
      const res = await googleSignUp('valid-google-token-new-user', '9300000101');
      expect(res.body.user).toMatchObject({ role: 'customer', email: 'new.shop@example.com', phone: '+91 93000 00101', phoneVerified: true });
      // Next time Google alone signs in.
      expect((await http.post(`${API}/auth/google`).send({ idToken: 'valid-google-token-new-user' }).expect(200)).body.user.id).toBe(res.body.user.id);
      expect(res.body.refreshToken).toBeTruthy();
      await http.post(`${API}/auth/google`).send({ idToken: 'forged-token-xyz' }).expect(401);
    });

    it('shows a shop contact number only while a phone is linked to WhatsApp', async () => {
      // Tests run with MESSAGING_PROVIDER=log: no linked phone, so no number — even if one was saved earlier.
      await prisma.appSettings.upsert({ where: { id: 1 }, create: { id: 1, whatsappNumber: '919000000001' }, update: { whatsappNumber: '919000000001' } });
      expect((await http.get(`${API}/auth/config`).expect(200)).body.supportPhone).toBeNull();
      await prisma.appSettings.update({ where: { id: 1 }, data: { whatsappNumber: null } });
    });

    it('mobile OTP sign-in: new number becomes a CUSTOMER; code is single-use and never logged', async () => {
      const cfg = (await http.get(`${API}/auth/config`).expect(200)).body;
      expect(cfg.otpLogin).toBe(true);
      await http.post(`${API}/auth/otp/request`).send({ phone: '12345' }).expect(400);

      const phone = '+91 91234 56789';
      const req = (await http.post(`${API}/auth/otp/request`).send({ phone }).expect(200)).body;
      expect(req).toMatchObject({ sentTo: '+91 91234 56789', expiresInSec: 300, resendAfterSec: 30 });
      const again = await http.post(`${API}/auth/otp/request`).send({ phone }).expect(429);
      expect(again.body.error.details.retryAfterSec).toBeGreaterThan(0);

      const wrong = await http.post(`${API}/auth/otp/verify`).send({ phone, code: '000000' }).expect(400);
      expect(wrong.body.error.message).toContain('4 attempts left');
      // A new number needs a proven email too: nothing is created until Google is added.
      const needEmail = await http.post(`${API}/auth/otp/verify`).send({ phone, code: '123456', name: 'Sai Kites' }).expect(422);
      expect(needEmail.body.error.code).toBe('email_required');
      expect(await prisma.user.count({ where: { phoneVerified: '919123456789' } })).toBe(0);
      const s = (await http.post(`${API}/auth/otp/verify`).send({ phone: '9123456789', code: '123456', idToken: 'google:sai.otp@example.com' }).expect(200)).body;
      expect(s.user).toMatchObject({ role: 'customer', name: 'Google Owner', phone: '+91 91234 56789', email: 'sai.otp@example.com' });
      expect(s.refreshToken).toBeTruthy();
      // Single use.
      await http.post(`${API}/auth/otp/verify`).send({ phone, code: '123456', name: 'X Y' }).expect(400);
      // The SMS log never holds the code.
      const logged = await prisma.smsMessage.findFirstOrThrow({ where: { event: 'loginOtp', to: '919123456789' } });
      expect(logged.body).not.toContain('123456');
      expect(logged.body).toContain('••••');
    });

    it('mobile OTP signs drivers into their account; admins must use Google', async () => {
      await prisma.otpChallenge.deleteMany({});
      await http.post(`${API}/auth/otp/request`).send({ phone: '98220 11122' }).expect(200); // Rahul (driver)
      const s = (await http.post(`${API}/auth/otp/verify`).send({ phone: '9822011122', code: '123456' }).expect(200)).body;
      expect(s.user).toMatchObject({ role: 'driver', name: 'Rahul Patil' });

      await prisma.user.update({ where: { email: 'admin@gdkitecenter.in' }, data: { phone: '+91 90000 00001' } });
      try {
        await http.post(`${API}/auth/otp/request`).send({ phone: '9000000001' }).expect(200);
        const res = await http.post(`${API}/auth/otp/verify`).send({ phone: '9000000001', code: '123456' }).expect(403);
        expect(res.body.error.message).toContain('Google');
      } finally {
        await prisma.user.update({ where: { email: 'admin@gdkitecenter.in' }, data: { phone: '+91 20 2426 0000' } });
      }
    });

    it('Google customers add a mobile number, confirmed by code', async () => {
      // Accounts from before sign-up asked for both may have no number yet.
      const user = await prisma.user.create({
        data: { name: 'Old Google Shop', email: 'old.google@example.com', googleSub: 'google-sub-old.google@example.com', role: 'CUSTOMER', cart: { create: {} } },
        include: { driverProfile: true },
      });
      const { refreshTokenId: _, ...s } = await app.get(AuthService).startSession(user);
      const otp = app.get(PhoneOtpService); // in-process: the HTTP request limit is used up above
      await prisma.otpChallenge.deleteMany({});

      // Already confirmed on another account (Sai Kites, from the OTP test).
      await otp.request('9123456789');
      const taken = await http.post(`${API}/auth/phone/verify`).set(auth(s)).send({ phone: '9123456789', code: '123456' }).expect(409);
      expect(taken.body.error.message).toContain('already has a GD Kites account');
      expect(taken.body.error.code).toBe('phone_taken');
      // Recorded for the "customers without a mobile" report: whose code it was and why it failed.
      expect(await prisma.otpChallenge.findFirst({ where: { phone: '919123456789' } })).toMatchObject({
        userId: user.id,
        failure: expect.stringContaining('already has'),
      });

      await otp.request('98111 22233');
      await http.post(`${API}/auth/phone/verify`).set(auth(s)).send({ phone: '9811122233', code: '000000' }).expect(400);
      expect((await prisma.otpChallenge.findFirst({ where: { phone: '919811122233' } }))?.failure).toContain('Incorrect code');
      const ok = (await http.post(`${API}/auth/phone/verify`).set(auth(s)).send({ phone: '9811122233', code: '123456' }).expect(200)).body;
      expect(ok.user).toMatchObject({ phone: '+91 98111 22233', phoneVerified: true, role: 'customer' });
      // Single use.
      await http.post(`${API}/auth/phone/verify`).set(auth(s)).send({ phone: '9811122233', code: '123456' }).expect(400);
      // Order updates now reach that number.
      expect((await http.get(`${API}/auth/me`).set(auth(s)).expect(200)).body.user.phone).toBe('+91 98111 22233');
    });

    it('mobile-number customers add an email; a typed email never opens to Google sign-in', async () => {
      // A customer who signed up with a mobile number: no email yet.
      const sai = await prisma.user.create({
        data: { name: 'Sai Email Test', phone: '+91 90000 11111', phoneVerified: '919000011111', role: 'CUSTOMER', cart: { create: {} } },
        include: { driverProfile: true },
      });
      expect(sai.email).toBeNull();
      const { refreshTokenId: _, ...s } = await app.get(AuthService).startSession(sai);
      await http.patch(`${API}/users/me`).set(auth(s)).send({ email: 'not-an-email' }).expect(400);
      await http.patch(`${API}/users/me`).set(auth(s)).send({ email: 'mayur.traders@gmail.com' }).expect(409);
      const ok = (await http.patch(`${API}/users/me`).set(auth(s)).send({ email: ' Sai.Kites@Example.com ' }).expect(200)).body.user;
      expect(ok.email).toBe('sai.kites@example.com');

      // The real owner of that Gmail signs in with Google: they get their own account,
      // not Sai's; the unproven address comes off Sai's account.
      const owner = (await googleSignUp('google:sai.kites@example.com', '9300000102')).body.user;
      expect(owner.id).not.toBe(sai.id);
      expect(owner.email).toBe('sai.kites@example.com');
      expect((await prisma.user.findUniqueOrThrow({ where: { id: sai.id } })).email).toBeNull();

      // Google accounts and staff can't change their email here.
      await http.patch(`${API}/users/me`).set(auth(customer)).send({ email: 'x@example.com' }).expect(409);
      await http.patch(`${API}/users/me`).set(auth(driver)).send({ email: 'x@example.com' }).expect(403);
    });

    it('one account per email and per mobile number', async () => {
      const mk = (name: string, phone: string | null, email: string | null) =>
        prisma.user.create({ data: { name, phone, email, role: 'CUSTOMER', cart: { create: {} } }, include: { driverProfile: true } });
      const a = await mk('Unique A', '+91 97000 11111', null);
      const b = await mk('Unique B', null, null);
      const { refreshTokenId: _a, ...sb } = await app.get(AuthService).startSession(b);
      // Email: any capitalisation of an existing address is the same address.
      await http.patch(`${API}/users/me`).set(auth(sb)).send({ email: 'MAYUR.Traders@Gmail.com' }).expect(409);
      // Mobile: the same number written differently is still taken.
      for (const phone of ['9700011111', '+91 97000 11111', '+919700011111']) {
        await http.patch(`${API}/users/me`).set(auth(sb)).send({ phone }).expect(409);
      }
      await http.patch(`${API}/users/me`).set(auth(sb)).send({ phone: '9700022222' }).expect(200);
      // Saving your own number again is fine.
      const { refreshTokenId: _b, ...sa } = await app.get(AuthService).startSession(a);
      await http.patch(`${API}/users/me`).set(auth(sa)).send({ phone: '+91 97000 11111' }).expect(200);
      // Adding a driver with a number a customer already has is refused.
      await http
        .post(`${API}/drivers`)
        .set(auth(admin))
        .send({ name: 'Dup Driver', email: 'dup.driver@example.com', phone: '9700011111', type: 'gd', vehicleNumber: 'MH12AB0001' })
        .expect(409);
    });

    it('rotates refresh tokens and revokes the family on reuse', async () => {
      const s = await login('patilkitehouse@gmail.com');
      const r1 = await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
      expect(r1.body.refreshToken).not.toBe(s.refreshToken);
      const r2 = await http.post(`${API}/auth/refresh`).send({ refreshToken: r1.body.refreshToken }).expect(200);
      // Reusing a token whose replacement was already used is treated as theft…
      await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
      // …and kills the rotated tokens too.
      await http.post(`${API}/auth/refresh`).send({ refreshToken: r2.body.refreshToken }).expect(401);
    });

    it('a refresh retried after a lost response, or two at once, keeps the session', async () => {
      const s = await login('patilkitehouse@gmail.com');
      // The app never got r1 (network dropped) and retries with the old token.
      const r1 = await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
      const retry = await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(200);
      expect(retry.body.refreshToken).not.toBe(r1.body.refreshToken);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: retry.body.refreshToken }).expect(200);

      // Two tabs refresh with the same token at the same moment: both stay signed in.
      const t = await login('patilkitehouse@gmail.com');
      const [a, b] = await Promise.all([
        http.post(`${API}/auth/refresh`).send({ refreshToken: t.refreshToken }),
        http.post(`${API}/auth/refresh`).send({ refreshToken: t.refreshToken }),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: a.body.refreshToken }).expect(200);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: b.body.refreshToken }).expect(200);
    });

    it('logout revokes the refresh token', async () => {
      const s = await login('kitebazaar.hadapsar@gmail.com');
      await http.post(`${API}/auth/logout`).set(auth(s)).send({ refreshToken: s.refreshToken }).expect(204);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
    });

    it('validates payloads and rejects unknown fields', async () => {
      const res = await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: 'x', qty: 1, price: 1 }).expect(400);
      expect(res.body.error.code).toBe('bad_request');
    });
  });

  describe('role-based access', () => {
    it.each([
      ['get', '/admin/dashboard'],
      ['get', '/reports/sales'],
      ['get', '/reports/demand'],
      ['get', '/drivers'],
      ['post', '/sizes'],
      ['post', '/products'],
      ['get', '/deliveries'],
    ])('customer cannot %s %s', async (method, path) => {
      await (http as any)[method](`${API}${path}`).set(auth(customer)).send({}).expect(403);
    });

    it('driver cannot use admin or customer APIs', async () => {
      await http.get(`${API}/admin/dashboard`).set(auth(driver)).expect(403);
      await http.get(`${API}/cart`).set(auth(driver)).expect(403);
    });
  });

  describe('catalogue & cart', () => {
    it('lists products with search and category filter', async () => {
      const all = await http.get(`${API}/products`).set(auth(customer)).expect(200);
      expect(all.body.products.length).toBe(10);
      const manjha = await http.get(`${API}/products?category=manjha`).set(auth(customer)).expect(200);
      expect(manjha.body.products.every((p: any) => p.category === 'manjha')).toBe(true);
      const q = await http.get(`${API}/products?q=tukkal`).set(auth(customer)).expect(200);
      expect(q.body.products).toHaveLength(1);
      const cats = await http.get(`${API}/categories`).set(auth(customer)).expect(200);
      expect(cats.body.categories.map((c: any) => c.slug)).toEqual(['fighterKites', 'designerKites', 'manjha', 'accessories']);
    });

    it('publishes a price list without sign-in, with no cost prices', async () => {
      const res = await http.get(`${API}/catalog/price-list`).expect(200);
      expect(res.headers['cache-control']).toContain('max-age=300');
      const list = res.body.products as any[];
      expect(list.length).toBeGreaterThan(0);
      expect(list.find((p) => p.name === 'Premium Fighter Kite (Medium)')).toMatchObject({ unit: expect.any(String), inStock: true });
      for (const p of list) {
        expect(Object.keys(p).sort()).toEqual(['category', 'inStock', 'minQty', 'name', 'price', 'unit']);
        expect(typeof p.price).toBe('number');
      }
    });

    it('takes any quantity of in-stock products and prices them on the server', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      expect(kite).toMatchObject({ inStock: true, size: { name: 'Medium' }, displayName: 'Premium Fighter Kite (Medium)' });
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 0 }).expect(400);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 3 }).expect(201); // no per-product minimum
      await http.patch(`${API}/cart/items/${kite.id}`).set(auth(customer)).send({ qty: 300 }).expect(200);
      const cart = await http.patch(`${API}/cart/items/${kite.id}`).set(auth(customer)).send({ qty: 600 }).expect(200);
      expect(cart.body.cart.items[0].unitPrice).toBe(23); // slab above 500
      expect(cart.body.cart.subtotal).toBe(600 * 23);
      const removed = await http.delete(`${API}/cart/items/${kite.id}`).set(auth(customer)).expect(200);
      expect(removed.body.cart.itemCount).toBe(0);
    });

    it('out-of-stock products can be seen but not added or ordered', async () => {
      const manjha = (await http.get(`${API}/products?q=Cotton%20Manjha`).set(auth(customer))).body.products[0];
      expect(manjha.inStock).toBe(false);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: manjha.id, qty: 5 }).expect(400);

      // Switched off while it sits in a cart: the cart says so and checkout refuses.
      const tape = (await http.get(`${API}/products?q=tape`).set(auth(customer))).body.products[0];
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: tape.id, qty: 5 }).expect(201);
      await http.patch(`${API}/products/${tape.id}`).set(auth(customer)).send({ inStock: false }).expect(403);
      await http.patch(`${API}/products/${tape.id}`).set(auth(admin)).send({ inStock: false }).expect(200);
      try {
        const cart = (await http.get(`${API}/cart`).set(auth(customer)).expect(200)).body.cart;
        expect(cart.items[0].outOfStock).toBe(true);
        expect(cart.isValid).toBe(false);
        const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
        const res = await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(409);
        expect(res.body.error.message).toContain('out of stock');
        const outOnly = (await http.get(`${API}/products`).set(auth(admin)).query({ outOfStock: true }).expect(200)).body.products;
        expect(outOnly.map((p: any) => p.id)).toEqual(expect.arrayContaining([manjha.id, tape.id]));
        expect(outOnly.every((p: any) => !p.inStock)).toBe(true);
      } finally {
        await http.patch(`${API}/products/${tape.id}`).set(auth(admin)).send({ inStock: true }).expect(200);
        await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      }
    });

    it('damaged products have their own section with a note', async () => {
      const damaged = (await http.get(`${API}/products`).set(auth(customer)).query({ damaged: true }).expect(200)).body.products;
      expect(damaged.length).toBeGreaterThan(0);
      expect(damaged.every((p: any) => p.isDamaged)).toBe(true);
      expect(damaged[0].damageNote).toBeTruthy();
      const regular = (await http.get(`${API}/products`).set(auth(customer)).query({ damaged: false, limit: 100 }).expect(200)).body.products;
      expect(regular.some((p: any) => p.isDamaged)).toBe(false);
    });

    it('admins manage the size master; the size shows in the product and order name', async () => {
      const sizes = (await http.get(`${API}/sizes`).set(auth(customer)).expect(200)).body.sizes;
      expect(sizes.map((x: any) => x.name)).toEqual(['Small', 'Medium', 'Big']);
      await http.post(`${API}/sizes`).set(auth(customer)).send({ name: 'Jumbo' }).expect(403);
      const jumbo = (await http.post(`${API}/sizes`).set(auth(admin)).send({ name: 'Jumbo' }).expect(201)).body.size;
      expect(jumbo.sortOrder).toBe(3);
      await http.post(`${API}/sizes`).set(auth(admin)).send({ name: 'Jumbo' }).expect(409);
      await http.patch(`${API}/sizes/${jumbo.id}`).set(auth(admin)).send({ isActive: false }).expect(200);
      expect((await http.get(`${API}/sizes`).set(auth(customer))).body.sizes.map((x: any) => x.name)).not.toContain('Jumbo');
      expect((await http.get(`${API}/sizes`).set(auth(admin)).query({ all: true })).body.sizes.map((x: any) => x.name)).toContain('Jumbo');
      // Hidden sizes can't be given to products.
      await http
        .post(`${API}/products`)
        .set(auth(admin))
        .send({ name: 'Jumbo Kite', category: 'fighterKites', price: 50, sizeId: jumbo.id })
        .expect(400);
    });
  });

  describe('sizes as one product', () => {
    it('lists the sizes of a product once, with its other sizes as variants', async () => {
      const sizes = (await http.get(`${API}/sizes`).set(auth(customer)).expect(200)).body.sizes;
      const [small, , big] = sizes;
      const make = (sizeId: string, price: number) =>
        http.post(`${API}/products`).set(auth(admin)).send({ name: 'Variant Test Kite', category: 'fighterKites', price, sizeId }).expect(201);
      const a = (await make(big.id, 9)).body.product;
      const b = (await make(small.id, 6)).body.product;

      const grouped = (await http.get(`${API}/products`).set(auth(customer)).query({ q: 'Variant Test', group: true }).expect(200)).body.products;
      expect(grouped).toHaveLength(1);
      expect(grouped[0].id).toBe(b.id); // the smallest size in stock leads
      expect(grouped[0].variants.map((v: any) => v.size.name)).toEqual(['Small', 'Big']);
      expect(grouped[0].variants.map((v: any) => v.price)).toEqual([6, 9]);

      // Ungrouped (cart, product page): every size, each knowing the others.
      const flat = (await http.get(`${API}/products`).set(auth(customer)).query({ q: 'Variant Test' }).expect(200)).body.products;
      expect(flat).toHaveLength(2);
      expect((await http.get(`${API}/products/${a.id}`).set(auth(customer)).expect(200)).body.product.variants).toHaveLength(2);
      // Admins keep editing each size on its own.
      expect((await http.get(`${API}/products/${a.id}`).set(auth(admin)).expect(200)).body.product.variants).toBeUndefined();

      await http.delete(`${API}/products/${a.id}`).set(auth(admin)).expect(204);
      await http.delete(`${API}/products/${b.id}`).set(auth(admin)).expect(204);
    });
  });

  describe('full order lifecycle across roles', () => {
    let orderId: string;
    let kiteId: string;
    let socket: Socket;
    const events: string[] = [];

    beforeAll(async () => {
      socket = io(baseUrl, { transports: ['websocket'], auth: { token: customer.accessToken } });
      await new Promise<void>((r) => socket.on('connect', () => r()));
      socket.on('order:updated', (e: any) => events.push(e.order.status));
    });
    afterAll(() => socket.close());

    it('refuses carts below the minimum order value set by the admin', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer)).expect(200)).body.addresses;
      await http.patch(`${API}/settings`).set(auth(customer)).send({ minOrderValue: 1 }).expect(403);
      const set = (await http.patch(`${API}/settings`).set(auth(admin)).send({ minOrderValue: 1_000_000 }).expect(200)).body;
      expect(set.settings.minOrderValue).toBe(1_000_000);
      expect((await http.get(`${API}/auth/config`).expect(200)).body.minOrderValue).toBe(1_000_000);
      try {
        await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 100 }).expect(201);
        const res = await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(422);
        expect(res.body.error.code).toBe('below_minimum_order');
        expect(res.body.error.details.shortBy).toBeGreaterThan(0);
      } finally {
        await http.delete(`${API}/cart/items/${kite.id}`).set(auth(customer));
        await http.patch(`${API}/settings`).set(auth(admin)).send({ minOrderValue: 0 }).expect(200);
      }
    });

    it('places an order from the cart in one transaction', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      kiteId = kite.id;
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer)).expect(200)).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kiteId, qty: 100 }).expect(201);

      const res = await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201);
      const order = res.body.order;
      orderId = order.id;
      expect(order.status).toBe('pending');
      expect(order.subtotal).toBe(2500);
      expect(order.total).toBe(order.subtotal + order.deliveryCharge);

      // Order lines carry the name with its size.
      expect(order.items[0].name).toBe('Premium Fighter Kite (Medium)');
      const cart = (await http.get(`${API}/cart`).set(auth(customer))).body.cart;
      expect(cart.itemCount).toBe(0);
    });

    it('rejects an empty-cart checkout', async () => {
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(400);
    });

    it('enforces the status machine and driver scoping', async () => {
      await http.get(`${API}/orders/${orderId}`).set(auth(driver)).expect(404);
      await http.post(`${API}/orders/${orderId}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(409);
      await http.post(`${API}/orders/${orderId}/confirm`).set(auth(admin)).expect(200);
      await http.post(`${API}/orders/${orderId}/confirm`).set(auth(admin)).expect(409);
      const assigned = await http
        .post(`${API}/orders/${orderId}/assign`)
        .set(auth(admin))
        .send({ driverId: driver.user.driverId })
        .expect(200);
      expect(assigned.body.order.driver.name).toBe('Rahul Patil');
      expect(assigned.body.order.driverFare).toBeGreaterThan(0);

      await http.get(`${API}/deliveries/${orderId}`).set(auth(driver)).expect(200);
      await http.get(`${API}/deliveries/${orderId}`).set(auth(otherDriver)).expect(404);
      await http.post(`${API}/deliveries/${orderId}/start`).set(auth(otherDriver)).expect(404);
    });

    it('driver starts, uploads proof and completes the delivery', async () => {
      await http
        .post(`${API}/deliveries/${orderId}/complete`)
        .set(auth(driver))
        .send({ customerReceived: true, cashCollected: true })
        .expect(400); // no proof yet
      await http.post(`${API}/deliveries/${orderId}/start`).set(auth(driver)).expect(200);

      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      await http
        .post(`${API}/deliveries/${orderId}/proof`)
        .set(auth(driver))
        .attach('file', Buffer.from('not an image'), { filename: 'x.txt', contentType: 'text/plain' })
        .expect(400);
      const up = await http
        .post(`${API}/deliveries/${orderId}/proof`)
        .set(auth(driver))
        .attach('file', png, { filename: 'proof.png', contentType: 'image/png' })
        .expect(201);
      expect(up.body.photoUrls).toHaveLength(1);

      // Uploads can be fetched resized (WebP, cached) for lists; unknown widths get the original.
      const photoPath = new URL(up.body.photoUrls[0]).pathname;
      const small = await http.get(`${photoPath}?w=200`).expect(200);
      expect(small.headers['content-type']).toContain('image/webp');
      expect(small.headers['cache-control']).toContain('immutable');
      expect((await http.get(`${photoPath}?w=999`).expect(200)).headers['content-type']).toContain('image/png');
      await http.get('/uploads/not-a-real-file.png?w=200').expect(404);

      const me = (await http.get(`${API}/drivers/me`).set(auth(driver)).expect(200)).body;
      expect(me.driver.availability).toBe('onDelivery');

      // Delivery OTP: customer (and admin) see it; the driver never does.
      const mine = (await http.get(`${API}/orders/${orderId}`).set(auth(customer)).expect(200)).body;
      expect(mine.deliveryOtp).toBe('1234');
      expect((await http.get(`${API}/orders/${orderId}`).set(auth(admin))).body.deliveryOtp).toBe('1234');
      expect((await http.get(`${API}/orders/${orderId}`).set(auth(driver))).body.deliveryOtp).toBeNull();
      expect(JSON.stringify((await http.get(`${API}/deliveries/${orderId}`).set(auth(driver))).body)).not.toContain('1234');

      await http
        .post(`${API}/deliveries/${orderId}/complete`)
        .set(auth(driver))
        .send({ customerReceived: true, cashCollected: true })
        .expect(400); // OTP missing
      const wrong = await http
        .post(`${API}/deliveries/${orderId}/complete`)
        .set(auth(driver))
        .send({ customerReceived: true, cashCollected: true, otp: '9999' })
        .expect(400);
      expect(wrong.body.error).toMatchObject({ code: 'otp_invalid', message: expect.stringContaining('4 attempts left') });

      const done = await http
        .post(`${API}/deliveries/${orderId}/complete`)
        .set(auth(driver))
        .send({ customerReceived: true, cashCollected: true, otp: '1234' })
        .expect(200);
      expect(done.body.order.status).toBe('delivered');
      expect(done.body.order.proof.photoUrls).toHaveLength(1);
      expect(done.body.order.history.map((h: any) => h.status)).toEqual([
        'pending',
        'confirmed',
        'assigned',
        'outForDelivery',
        'delivered',
      ]);
    });

    it('pushed every status change to the customer in realtime', async () => {
      await new Promise((r) => setTimeout(r, 300));
      expect(events).toEqual(['pending', 'confirmed', 'assigned', 'outForDelivery', 'delivered']);
    });

    it('tracking endpoint is scoped to the owner', async () => {
      const t = await http.get(`${API}/orders/${orderId}/tracking`).set(auth(customer)).expect(200);
      expect(t.body.status).toBe('delivered');
      const other = await login('shreeganesh.traders@gmail.com');
      await http.get(`${API}/orders/${orderId}/tracking`).set(auth(other)).expect(404);
    });

    it('the bill: sent on WhatsApp after delivery, downloadable by the customer and admin, resent by admin', async () => {
      // Sent automatically, after the "delivered" message, with the PDF attached.
      await app.get(SmsService).drain();
      await new Promise((r) => setTimeout(r, 300));
      await app.get(SmsService).drain();
      const sent = await prisma.smsMessage.findMany({ where: { orderId, event: 'orderBill' } });
      expect(sent).toHaveLength(1);
      expect(sent[0].body).toContain('[attached GD Kites bill GD');

      // The customer gets a short-lived link that opens the PDF without signing in.
      const link = (await http.get(`${API}/orders/${orderId}/bill-link`).set(auth(customer)).expect(200)).body;
      expect(link.path).toMatch(/^\/api\/v1\/bills\//);
      const pdf = await http.get(link.path).buffer(true).parse((res, cb) => {
        const parts: Buffer[] = [];
        res.on('data', (c: Buffer) => parts.push(c));
        res.on('end', () => cb(null, Buffer.concat(parts)));
      });
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toContain('application/pdf');
      expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe('%PDF');

      // Only the owner and admins; a broken link explains what to do.
      const other = await login('shreeganesh.traders@gmail.com');
      await http.get(`${API}/orders/${orderId}/bill-link`).set(auth(other)).expect(404);
      await http.get(`${API}/orders/${orderId}/bill-link`).set(auth(driver)).expect(403);
      await http.get(`${API}/orders/${orderId}/bill-link`).set(auth(admin)).expect(200);
      const bad = await http.get(`${API}/bills/not-a-token`).expect(404);
      expect(bad.body.error.message).toContain('Download bill');
      // A bill link is not a sign-in token.
      await http.get(`${API}/auth/me`).set({ authorization: `Bearer ${link.path.split('/').pop()}` }).expect(401);

      // Admin resend waits for the result.
      await http.post(`${API}/orders/${orderId}/bill/send`).set(auth(customer)).expect(403);
      const again = (await http.post(`${API}/orders/${orderId}/bill/send`).set(auth(admin)).expect(200)).body;
      expect(again.status).toBe('LOGGED');
      expect(await prisma.smsMessage.count({ where: { orderId, event: 'orderBill' } })).toBe(2);
    });
  });

  describe('SMS notifications', () => {
    const smsFor = async (orderId: string) => {
      await app.get(SmsService).drain();
      return prisma.smsMessage.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
    };

    it('texts customer, driver and admins through the order lifecycle (log provider)', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201)).body.order;
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: otherDriver.user.driverId }).expect(200);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(200);
      await http.post(`${API}/deliveries/${order.id}/start`).set(auth(driver)).expect(200);

      const sms = await smsFor(order.id);
      const events = sms.map((m) => m.event);
      expect(events).toEqual(
        expect.arrayContaining(['orderPlaced', 'adminNewOrder', 'orderConfirmed', 'driverAssigned', 'deliveryAssigned', 'deliveryRemoved', 'outForDelivery']),
      );
      const placed = sms.find((m) => m.event === 'orderPlaced')!;
      expect(placed.status).toBe('LOGGED');
      expect(placed.to).toMatch(/^91[6-9]\d{9}$/);
      expect(placed.body).toContain(order.code);
      // Admin's seeded phone is a landline: recorded as skipped, never sent.
      expect(sms.find((m) => m.event === 'adminNewOrder')).toMatchObject({ status: 'SKIPPED' });
      // Removed driver hears about it, the new one gets the job.
      const rahul = await prisma.user.findUniqueOrThrow({ where: { email: 'rahul.patil@gdkitecenter.in' } });
      expect(sms.find((m) => m.event === 'deliveryAssigned' && m.userId === rahul.id)).toBeTruthy();

      // Confirming again is refused, and a duplicate text is never sent.
      expect(sms.filter((m) => m.event === 'orderConfirmed')).toHaveLength(1);
    });

    it('delivery OTP: locks after 5 wrong codes; customer resend issues a fresh code', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id })).body.order;
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(200);
      await http.post(`${API}/deliveries/${order.id}/start`).set(auth(driver)).expect(200);
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      await http.post(`${API}/deliveries/${order.id}/proof`).set(auth(driver)).attach('file', png, { filename: 'p.png', contentType: 'image/png' }).expect(201);

      // Out-for-delivery SMS carries the code, the stored copy does not.
      const sms = await smsFor(order.id);
      expect(sms.find((m) => m.event === 'outForDelivery')!.body).toContain('Delivery code ••••');

      // Resend too soon.
      await http.post(`${API}/orders/${order.id}/delivery-otp/resend`).set(auth(customer)).expect(429);
      await http.post(`${API}/orders/${order.id}/delivery-otp/resend`).set(auth(driver)).expect(403);
      // The driver's own resend: same throttle, and the code is never returned to them.
      await http.post(`${API}/deliveries/${order.id}/otp/resend`).set(auth(driver)).expect(429);
      await prisma.delivery.update({ where: { orderId: order.id }, data: { otpLastSentAt: new Date(Date.now() - 120_000) } });
      const byDriver = (await http.post(`${API}/deliveries/${order.id}/otp/resend`).set(auth(driver)).expect(200)).body;
      expect(byDriver).toMatchObject({ newCode: false, resendAfterSec: 60 });
      expect(byDriver).not.toHaveProperty('deliveryOtp');
      expect(JSON.stringify(byDriver)).not.toContain('1234');

      const complete = (otp: string) =>
        http.post(`${API}/deliveries/${order.id}/complete`).set(auth(driver)).send({ customerReceived: true, cashCollected: true, otp });
      for (let i = 0; i < 4; i++) await complete('0000').expect(400);
      expect((await complete('0000').expect(429)).body.error.code).toBe('otp_locked');
      expect((await complete('1234').expect(429)).body.error.code).toBe('otp_locked'); // right code no longer accepted

      await prisma.delivery.update({ where: { orderId: order.id }, data: { otpLastSentAt: new Date(Date.now() - 120_000) } });
      const re = (await http.post(`${API}/orders/${order.id}/delivery-otp/resend`).set(auth(customer)).expect(200)).body;
      expect(re).toMatchObject({ deliveryOtp: '1234', newCode: true });
      expect((await smsFor(order.id)).some((m) => m.event === 'deliveryOtp')).toBe(true);
      await complete('1234').expect(200);
      expect((await http.get(`${API}/orders/${order.id}`).set(auth(customer))).body.deliveryOtp).toBeNull();
    });

    it('push: devices register per user; every milestone is pushed, even with messages turned off', async () => {
      const token = `fcm-token-${Date.now()}-abcdefghijklmnopqrstuvwxyz`;
      await http.post(`${API}/notifications/devices`).set(auth(customer)).send({ token, platform: 'android' }).expect(204);
      await http.post(`${API}/notifications/devices`).set(auth(customer)).send({ token: 'short', platform: 'android' }).expect(400);
      expect(await prisma.deviceToken.count({ where: { token } })).toBe(1);

      const push = app.get(PushService);
      const sent: { userId: string; type: string; body: string }[] = [];
      const spy = jest.spyOn(push, 'notifyUser').mockImplementation((userId, m) => {
        if (m) sent.push({ userId, type: m.data.type, body: m.body });
      });
      try {
        await http.patch(`${API}/users/me`).set(auth(customer)).send({ smsEnabled: false }).expect(200);
        const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
        const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
        await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
        const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id })).body.order;
        await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
        await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(200);
        await http.post(`${API}/deliveries/${order.id}/start`).set(auth(driver)).expect(200);
        await app.get(SmsService).drain();

        const mine = sent.filter((s) => s.userId === customer.user.id).map((s) => s.type);
        expect(mine).toEqual(expect.arrayContaining(['orderPlaced', 'orderConfirmed', 'driverAssigned', 'outForDelivery']));
        expect(sent.find((s) => s.type === 'outForDelivery')!.body).toContain('Delivery code: 1234');
        expect(sent.some((s) => s.type === 'deliveryAssigned' && s.userId === driver.user.id)).toBe(true);
        expect(sent.some((s) => s.type === 'adminNewOrder' && s.userId === admin.user.id)).toBe(true);
        // …while no WhatsApp/SMS went to the customer who turned messages off.
        const msgs = await smsFor(order.id);
        expect(msgs.filter((m) => m.userId === customer.user.id)).toHaveLength(0);
      } finally {
        spy.mockRestore();
        await http.patch(`${API}/users/me`).set(auth(customer)).send({ smsEnabled: true }).expect(200);
      }

      await http.delete(`${API}/notifications/devices`).set(auth(customer)).send({ token }).expect(204);
      expect(await prisma.deviceToken.count({ where: { token } })).toBe(0);
    });

    it('WhatsApp webhook: verifies Meta, rejects bad signatures, records delivery/read receipts', async () => {
      const challenge = await http
        .get(`${API}/webhooks/whatsapp`)
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'test-verify-token', 'hub.challenge': '12345' })
        .expect(200);
      expect(challenge.text).toBe('12345');
      await http.get(`${API}/webhooks/whatsapp`).query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' }).expect(400);

      const m = await prisma.smsMessage.create({
        data: { event: 'test', to: '919822011122', body: 'x', status: 'SENT', provider: 'whatsapp', providerRef: 'wamid.TEST1' },
      });
      const payload = JSON.stringify({
        entry: [{ changes: [{ value: { statuses: [{ id: 'wamid.TEST1', status: 'read', timestamp: '1790000000' }] } }] }],
      });
      const sig = (body: string, secret = 'test-app-secret') =>
        'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
      await http.post(`${API}/webhooks/whatsapp`).set('content-type', 'application/json').set('x-hub-signature-256', sig(payload, 'nope')).send(payload).expect(400);
      await http.post(`${API}/webhooks/whatsapp`).set('content-type', 'application/json').set('x-hub-signature-256', sig(payload)).send(payload).expect(200);
      const after = await prisma.smsMessage.findUniqueOrThrow({ where: { id: m.id } });
      expect(after.deliveryStatus).toBe('read');

      // Template setup needs WhatsApp credentials on the server.
      await http.get(`${API}/sms/whatsapp/templates`).set(auth(admin)).expect(503);
      await http.get(`${API}/sms/whatsapp/templates`).set(auth(customer)).expect(403);
    });

    it('customers can turn SMS off', async () => {
      const me = (await http.patch(`${API}/users/me`).set(auth(customer)).send({ smsEnabled: false }).expect(200)).body.user;
      expect(me.smsEnabled).toBe(false);
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id })).body.order;
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
      const events = (await smsFor(order.id)).map((m) => m.event);
      expect(events).not.toContain('orderPlaced');
      expect(events).not.toContain('orderCancelled');
      expect(events).toContain('adminNewOrder');
      await http.patch(`${API}/users/me`).set(auth(customer)).send({ smsEnabled: true }).expect(200);
    });

    it('admin sees status, the log and can send a test; others cannot', async () => {
      const status = (await http.get(`${API}/sms/status`).set(auth(admin)).expect(200)).body;
      expect(status.provider).toBe('log');
      expect(status).toMatchObject({ channel: 'whatsapp', pushEnabled: false });
      expect(status.events.find((e: any) => e.event === 'orderPlaced')).toMatchObject({ whatsappTemplate: 'gdk_order_placed_v3', text: expect.stringContaining('GD1037') });
      const test = (await http.post(`${API}/sms/test`).set(auth(admin)).send({ phone: '98220 11122' }).expect(200)).body;
      expect(test).toMatchObject({ status: 'logged', to: '919822011122' });
      const bad = (await http.post(`${API}/sms/test`).set(auth(admin)).send({ phone: '12345' }).expect(200)).body;
      expect(bad.status).toBe('skipped');
      const page = (await http.get(`${API}/sms/messages`).set(auth(admin)).query({ limit: 2 }).expect(200)).body;
      expect(page.messages).toHaveLength(2);
      expect(page.nextCursor).toBe(page.messages[1].id);

      // Resend from the log: a new row with the same text; sign-in codes are never resent.
      const logged = await prisma.smsMessage.findFirstOrThrow({ where: { event: 'test', to: '919822011122' } });
      const resent = (await http.post(`${API}/sms/messages/${logged.id}/resend`).set(auth(admin)).expect(200)).body;
      expect(resent).toMatchObject({ status: 'logged', to: '919822011122' });
      expect(await prisma.smsMessage.count({ where: { event: 'test', to: '919822011122', body: logged.body } })).toBe(2);
      const otp = await prisma.smsMessage.findFirstOrThrow({ where: { event: 'loginOtp' } });
      const blocked = (await http.post(`${API}/sms/messages/${otp.id}/resend`).set(auth(admin)).expect(400)).body;
      expect(blocked.error.message).toContain('Resend code');
      const listed = (await http.get(`${API}/sms/messages`).set(auth(admin)).query({ limit: 100 }).expect(200)).body.messages;
      expect(listed.find((m: any) => m.id === otp.id).resendBlocked).toContain('Resend code');
      expect(listed.find((m: any) => m.id === logged.id).resendBlocked).toBeNull();
      await http.post(`${API}/sms/messages/${logged.id}/resend`).set(auth(customer)).expect(403);
      await http.get(`${API}/sms/messages`).set(auth(customer)).expect(403);
      await http.post(`${API}/sms/test`).set(auth(driver)).send({}).expect(403);
    });
  });

  describe('dispatch planning', () => {
    /** Places + confirms an order for `who` at their address in `area`. */
    const confirmedOrderAt = async (who: Session, area: string) => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(who))).body.products[0];
      const addr = (await http.get(`${API}/addresses`).set(auth(who))).body.addresses.find((a: any) => a.area === area);
      await http.post(`${API}/cart/items`).set(auth(who)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(who)).send({ addressId: addr.id }).expect(201)).body.order;
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      return order.id as string;
    };

    it('groups orders around the oldest one and assigns the whole group to one driver', async () => {
      const ganesh = await login('shreeganesh.traders@gmail.com');
      const bazaar = await login('kitebazaar.hadapsar@gmail.com');
      const katraj = await confirmedOrderAt(customer, 'Katraj');
      const hadapsar = await confirmedOrderAt(bazaar, 'Hadapsar');
      const bibwewadi = await confirmedOrderAt(ganesh, 'Bibwewadi');
      const dhankawadi = await confirmedOrderAt(customer, 'Dhankawadi');
      // Make the Katraj order the oldest waiting one, so it starts the first group.
      await prisma.order.updateMany({
        where: { status: 'CONFIRMED', id: { notIn: [katraj, hadapsar, bibwewadi, dhankawadi] } },
        data: { placedAt: new Date(Date.now() + 86_400_000) },
      });
      await prisma.order.update({ where: { id: katraj }, data: { placedAt: new Date(Date.now() - 3_600_000) } });

      // The group radius is an admin setting: a wide one pulls Hadapsar (≈7 km) into the Katraj group.
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dispatchRadiusKm: 20, dispatchMaxOrders: 40 }).expect(200);
      const wide = (await http.get(`${API}/dispatch/plan`).set(auth(admin)).expect(200)).body;
      expect(wide).toMatchObject({ radiusKm: 20, maxPerDriver: 40 });
      const wideKatraj = wide.groups.find((g: any) => g.orders.some((o: any) => o.id === katraj));
      expect(wideKatraj.orders.map((o: any) => o.id)).toEqual(expect.arrayContaining([katraj, hadapsar, bibwewadi, dhankawadi]));
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dispatchRadiusKm: 4, dispatchMaxOrders: 8 }).expect(200);

      const plan = (await http.get(`${API}/dispatch/plan`).set(auth(admin)).query({ radiusKm: 4 }).expect(200)).body;
      const groupOf = (id: string) => plan.groups.find((g: any) => g.orders.some((o: any) => o.id === id));
      const katrajGroup = groupOf(katraj);
      const ids = katrajGroup.orders.map((o: any) => o.id);
      expect(ids).toEqual(expect.arrayContaining([katraj, bibwewadi, dhankawadi]));
      expect(ids).not.toContain(hadapsar); // ≈7 km away: its own group
      expect(groupOf(hadapsar)).not.toBe(katrajGroup);
      expect(katrajGroup.route.distanceKm).toBeGreaterThan(0);
      expect(katrajGroup.suggestedDriver).toMatchObject({ id: expect.any(String), reason: expect.any(String) });
      expect(katrajGroup.suggestedDriver.fareTotal).toBeGreaterThan(0);
      // Each driver is suggested for at most one group.
      const suggested = plan.groups.map((g: any) => g.suggestedDriver?.id).filter(Boolean);
      expect(new Set(suggested).size).toBe(suggested.length);

      // One tap: the whole group to one driver.
      const res = (
        await http.post(`${API}/dispatch/assign`).set(auth(admin)).send({ driverId: katrajGroup.suggestedDriver.id, orderIds: ids }).expect(200)
      ).body;
      expect(res.assigned).toBe(ids.length);
      const assigned = await prisma.delivery.findMany({ where: { orderId: { in: ids } } });
      expect(new Set(assigned.map((d) => d.driverId))).toEqual(new Set([katrajGroup.suggestedDriver.id]));

      // For a single order, drivers already working nearby are ranked first.
      const ranked = (await http.get(`${API}/orders/${hadapsar}/driver-suggestions`).set(auth(admin)).expect(200)).body.drivers;
      expect(ranked.length).toBeGreaterThan(0);
      expect(ranked[0]).toMatchObject({ driverId: expect.any(String), reason: expect.any(String) });

      await http.get(`${API}/dispatch/plan`).set(auth(customer)).expect(403);
    });
  });

  describe('online payment of the delivery charge (Razorpay)', () => {
    const sign = (secret: string, payload: string) => createHmac('sha256', secret).update(payload).digest('hex');
    const rzpPayments = new Map<string, RzpPayment>();
    let rzpOrders = 0;
    let rzp: RazorpayClient;
    let restore: jest.SpyInstance[] = [];

    beforeAll(() => {
      rzp = app.get(RazorpayClient);
      const payments = app.get(PaymentsService);
      restore = [
        jest.spyOn(payments, 'enabled', 'get').mockReturnValue(true),
        jest.spyOn(rzp, 'createOrder').mockImplementation(async (amount) => ({
          id: `order_E2E${++rzpOrders}`,
          amount,
          currency: 'INR',
          status: 'created',
        })),
        jest.spyOn(rzp, 'fetchPayment').mockImplementation(async (id) => {
          const p = rzpPayments.get(id);
          if (!p) throw new Error('no such payment');
          return p;
        }),
        jest.spyOn(rzp, 'capture').mockImplementation(async (id) => {
          const p = { ...rzpPayments.get(id)!, status: 'captured' as const };
          rzpPayments.set(id, p);
          return p;
        }),
        jest.spyOn(rzp, 'refund').mockImplementation(async () => ({ id: `rfnd_E2E${rzpOrders}`, status: 'processed' })),
        jest.spyOn(rzp, 'orderPayments').mockResolvedValue([]),
      ];
    });
    afterAll(() => restore.forEach((r) => r.mockRestore()));

    const placeUnpaid = async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const body = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201)).body;
      return { ...body, productId: kite.id as string };
    };

    it('customer pays only the delivery charge online; the rest is cash on delivery', async () => {
      const { order, checkout } = await placeUnpaid();
      expect(order.status).toBe('awaitingPayment');
      expect(order.paymentDueBy).toEqual(expect.any(String));
      // Amount comes from the server's order, in paise.
      // Online: delivery charge + 18% GST + Razorpay fee (2% + GST on it) passed on; items stay cash on delivery.
      const online = Math.round((order.deliveryCharge + order.deliveryTax + order.paymentFee) * 100) / 100;
      expect(order.deliveryTax).toBe(Math.round(order.deliveryCharge * 18) / 100);
      expect(order.paymentFee).toBeGreaterThan(0);
      expect(order.total).toBeCloseTo(order.subtotal + online, 2);
      expect(checkout).toMatchObject({ provider: 'razorpay', keyId: 'rzp_test_e2e', amount: Math.round(online * 100), currency: 'INR' });
      expect(checkout.orderId).toMatch(/^order_/);
      expect(checkout.prefill.contact).toBeTruthy();
      // Not visible to the admin as a real order yet.
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(409);

      // Reopening checkout reuses the same Razorpay order; other customers cannot.
      const again = (await http.post(`${API}/orders/${order.id}/payment`).set(auth(customer)).expect(200)).body.checkout;
      expect(again.orderId).toBe(checkout.orderId);
      const other = await login('shreeganesh.traders@gmail.com');
      await http.post(`${API}/orders/${order.id}/payment`).set(auth(other)).expect(404);

      // A forged signature is refused.
      rzpPayments.set('pay_E2E1', { id: 'pay_E2E1', order_id: checkout.orderId, amount: checkout.amount, currency: 'INR', status: 'authorized', method: 'upi' });
      await http
        .post(`${API}/orders/${order.id}/payment/verify`)
        .set(auth(customer))
        .send({ razorpayOrderId: checkout.orderId, razorpayPaymentId: 'pay_E2E1', razorpaySignature: 'f'.repeat(64) })
        .expect(400);

      const verify = {
        razorpayOrderId: checkout.orderId,
        razorpayPaymentId: 'pay_E2E1',
        razorpaySignature: sign('rzp-test-secret', `${checkout.orderId}|pay_E2E1`),
      };
      const paid = (await http.post(`${API}/orders/${order.id}/payment/verify`).set(auth(customer)).send(verify).expect(200)).body.order;
      expect(paid.status).toBe('pending');
      expect(paid.paymentMethod).toBe('deliveryPrepaid');
      expect(paid.paidOnline).toBe(online);
      expect(paid.dueOnDelivery).toBe(order.subtotal);
      expect(paid.payment).toMatchObject({ status: 'paid', method: 'upi', reference: 'pay_E2E1', amount: online });
      expect(rzp.capture).toHaveBeenCalledWith('pay_E2E1', checkout.amount);

      // Verify + webhook both arriving is harmless.
      await http.post(`${API}/orders/${order.id}/payment/verify`).set(auth(customer)).send(verify).expect(200);
      const event = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: rzpPayments.get('pay_E2E1') } } });
      await http.post(`${API}/webhooks/razorpay`).set('Content-Type', 'application/json').set('X-Razorpay-Signature', 'bad').send(event).expect(401);
      await http
        .post(`${API}/webhooks/razorpay`)
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', sign('rzp-webhook-secret', event))
        .send(event)
        .expect(200);
      const history = (await http.get(`${API}/orders/${order.id}`).set(auth(customer)).expect(200)).body.order.history;
      expect(history.map((h: any) => h.status)).toEqual(['awaitingPayment', 'pending']);

      // Cancelling refunds the delivery charge.
      const cancelled = (await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200)).body.order;
      expect(cancelled.status).toBe('cancelled');
      expect(rzp.refund).toHaveBeenCalledWith('pay_E2E1', checkout.amount, expect.any(Object));
      expect(cancelled.payment.status).toBe('refunded');
      expect(cancelled.paidOnline).toBe(0);
    });

    it('the Razorpay webhook alone confirms a payment (app closed before returning)', async () => {
      const { order, checkout } = await placeUnpaid();
      rzpPayments.set('pay_E2E2', { id: 'pay_E2E2', order_id: checkout.orderId, amount: checkout.amount, currency: 'INR', status: 'captured', method: 'card' });
      const event = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: rzpPayments.get('pay_E2E2') } } });
      await http
        .post(`${API}/webhooks/razorpay`)
        .set('Content-Type', 'application/json')
        .set('X-Razorpay-Signature', sign('rzp-webhook-secret', event))
        .send(event)
        .expect(200);
      const now = (await http.get(`${API}/orders/${order.id}`).set(auth(customer)).expect(200)).body.order;
      expect(now).toMatchObject({ status: 'pending', paidOnline: checkout.amount / 100, payment: { status: 'paid', method: 'card' } });
      // A wrong amount is never accepted.
      const { order: o2, checkout: c2 } = await placeUnpaid();
      rzpPayments.set('pay_E2E3', { id: 'pay_E2E3', order_id: c2.orderId, amount: 100, currency: 'INR', status: 'captured' });
      await http
        .post(`${API}/orders/${o2.id}/payment/verify`)
        .set(auth(customer))
        .send({ razorpayOrderId: c2.orderId, razorpayPaymentId: 'pay_E2E3', razorpaySignature: sign('rzp-test-secret', `${c2.orderId}|pay_E2E3`) })
        .expect(400);
      await http.post(`${API}/orders/${o2.id}/cancel`).set(auth(customer)).expect(200);
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
    });

    it('admin sees payments and refunds; refunds, retries a failed refund and checks its status', async () => {
      const payWithWebhook = async (payId: string) => {
        const { order, checkout } = await placeUnpaid();
        rzpPayments.set(payId, { id: payId, order_id: checkout.orderId, amount: checkout.amount, currency: 'INR', status: 'captured', method: 'upi' });
        const event = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: rzpPayments.get(payId) } } });
        await http.post(`${API}/webhooks/razorpay`).set('Content-Type', 'application/json').set('X-Razorpay-Signature', sign('rzp-webhook-secret', event)).send(event).expect(200);
        return { order, checkout };
      };
      // Only admins.
      await http.get(`${API}/payments`).set(auth(customer)).expect(403);

      const { order } = await payWithWebhook('pay_E2E10');
      const list = (await http.get(`${API}/payments?orderId=${order.id}`).set(auth(admin)).expect(200)).body;
      expect(list.payments).toHaveLength(1);
      const pay = list.payments[0];
      expect(pay).toMatchObject({ status: 'paid', paymentId: 'pay_E2E10', method: 'upi', orderCode: order.code, orderStatus: 'pending' });
      expect(list.summary).toMatchObject({ kept: pay.amount, counts: { paid: 1 } });
      const all = (await http.get(`${API}/payments?status=paid&limit=5`).set(auth(admin)).expect(200)).body;
      expect(all.payments.every((p: any) => p.status === 'paid')).toBe(true);

      // A refund that fails at the bank is recorded, then retried successfully.
      (rzp.refund as jest.Mock).mockRejectedValueOnce(new Error('Bank is down'));
      const failed = (await http.post(`${API}/payments/${pay.id}/refund`).set(auth(admin)).send({ reason: 'Customer asked' }).expect(200)).body.payment;
      expect(failed).toMatchObject({ status: 'refundFailed', error: 'Bank is down' });
      expect((await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.order.paidOnline).toBe(0);
      const retried = (await http.post(`${API}/payments/${pay.id}/refund`).set(auth(admin)).send({}).expect(200)).body.payment;
      expect(retried.status).toBe('refunded');
      expect(retried.refundId).toMatch(/^rfnd_/);
      await http.post(`${API}/payments/${pay.id}/refund`).set(auth(admin)).send({}).expect(409);

      // Check status with Razorpay (e.g. the refund webhook was missed).
      const fetchRefund = jest.spyOn(rzp, 'fetchRefund').mockResolvedValue({ id: retried.refundId, status: 'processed' });
      const synced = (await http.post(`${API}/payments/${pay.id}/sync`).set(auth(admin)).expect(200)).body.payment;
      expect(synced.status).toBe('refunded');
      expect(fetchRefund).toHaveBeenCalledWith('pay_E2E10', retried.refundId);
      fetchRefund.mockRestore();
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);

      // The customer sees their own payments (not other customers'); admins use /payments.
      const mine = (await http.get(`${API}/my/payments`).set(auth(customer)).expect(200)).body.payments;
      expect(mine.find((p: any) => p.id === pay.id)).toMatchObject({ status: 'refunded', orderCode: order.code });
      const other = await login('shreeganesh.traders@gmail.com');
      expect((await http.get(`${API}/my/payments`).set(auth(other)).expect(200)).body.payments.some((p: any) => p.id === pay.id)).toBe(false);
      await http.get(`${API}/my/payments`).set(auth(admin)).expect(403);
    });

    it('unpaid orders are cancelled after the time limit', async () => {
      const { order } = await placeUnpaid();
      await prisma.order.update({ where: { id: order.id }, data: { paymentDueBy: new Date(Date.now() - 1000) } });
      expect(await app.get(PaymentsService).expireStale()).toBeGreaterThanOrEqual(1);
      const now = (await http.get(`${API}/orders/${order.id}`).set(auth(customer)).expect(200)).body.order;
      expect(now.status).toBe('cancelled');
      expect(now.rejectionReason).toContain('Payment not completed');
      await http.post(`${API}/orders/${order.id}/payment`).set(auth(customer)).expect(409);
    });
  });

  describe('cancellation', () => {
    it('admin reject frees the driver', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id })).body.order;
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: otherDriver.user.driverId }).expect(200);
      const rej = await http.post(`${API}/orders/${order.id}/reject`).set(auth(admin)).send({ reason: 'Customer asked' }).expect(200);
      expect(rej.body.order.status).toBe('cancelled');
      expect(rej.body.order.driver).toBeNull();
      await http.get(`${API}/deliveries/${order.id}`).set(auth(otherDriver)).expect(404);
    });

    it('customer can cancel only while pending', async () => {
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id })).body.order;
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(409);
    });
  });

  describe('editing order items', () => {
    let kite: any;
    let tape: any;
    let addressId: string;

    /** A fresh pending order of [qty] Premium kites (₹25 each up to 500). */
    const place = async (qty = 100, offerId?: string) => {
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty }).expect(201);
      return (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId, offerId }).expect(201)).body.order;
    };
    const edit = (s: Session, id: string, items: { productId: string; qty: number }[]) =>
      http.post(`${API}/orders/${id}/items`).set(auth(s)).send({ items });

    beforeAll(async () => {
      kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      tape = (await http.get(`${API}/products?q=tape`).set(auth(customer))).body.products[0];
      addressId = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses[0].id;
    });

    it('customer changes quantities and adds products while pending; totals are worked out again', async () => {
      const order = await place(100);
      expect(order.subtotal).toBe(2500);
      const res = await edit(customer, order.id, [
        { productId: kite.id, qty: 150 },
        { productId: tape.id, qty: 2 },
        { productId: tape.id, qty: 3 }, // same product twice: added up
      ]).expect(200);
      const o = res.body.order;
      expect(o.status).toBe('pending');
      expect(o.items).toHaveLength(2);
      const k = o.items.find((i: any) => i.productId === kite.id);
      const t = o.items.find((i: any) => i.productId === tape.id);
      expect(k).toMatchObject({ qty: 150, unitPrice: 25 });
      expect(t.qty).toBe(5);
      expect(o.subtotal).toBe(150 * 25 + 5 * t.unitPrice);
      expect(o.total).toBe(o.subtotal + o.deliveryCharge);
      expect(o.deliveryCharge).toBe(order.deliveryCharge);
      expect(o.history.some((h: any) => h.note === 'Items changed by customer')).toBe(true);

      // Remove a product.
      const fewer = (await edit(customer, order.id, [{ productId: kite.id, qty: 150 }]).expect(200)).body.order;
      expect(fewer.items.map((i: any) => i.productId)).toEqual([kite.id]);
      expect(fewer.subtotal).toBe(3750);
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
    });

    it('customer edits only until confirmed; admin until out for delivery', async () => {
      const order = await place(100);
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      const refused = await edit(customer, order.id, [{ productId: kite.id, qty: 200 }]).expect(409);
      expect(refused.body.error.message).toContain('already confirmed');

      // Admin: confirmed and assigned orders can still change.
      const byAdmin = (await edit(admin, order.id, [{ productId: kite.id, qty: 200 }]).expect(200)).body.order;
      expect(byAdmin).toMatchObject({ status: 'confirmed', subtotal: 5000 });
      expect(byAdmin.history.some((h: any) => h.note === 'Items changed by GD Kite Center')).toBe(true);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: otherDriver.user.driverId }).expect(200);
      const assigned = (await edit(admin, order.id, [{ productId: kite.id, qty: 120 }]).expect(200)).body.order;
      expect(assigned).toMatchObject({ status: 'assigned', subtotal: 3000 });
      expect(assigned.driver).not.toBeNull();

      // Drivers never edit.
      await edit(driver, order.id, [{ productId: kite.id, qty: 50 }]).expect(403);
      await http.post(`${API}/orders/${order.id}/reject`).set(auth(admin)).send({ reason: 'Test done' }).expect(200);
      // Cancelled: nobody edits.
      await edit(admin, order.id, [{ productId: kite.id, qty: 50 }]).expect(409);
    });

    it('no edits once out for delivery or delivered', async () => {
      const order = await place(100);
      try {
        for (const status of ['OUT_FOR_DELIVERY', 'DELIVERED'] as const) {
          await prisma.order.update({ where: { id: order.id }, data: { status } });
          await edit(admin, order.id, [{ productId: kite.id, qty: 50 }]).expect(409);
          await edit(customer, order.id, [{ productId: kite.id, qty: 50 }]).expect(409);
        }
        const unchanged = (await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.order;
        expect(unchanged.subtotal).toBe(2500);
      } finally {
        await prisma.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
      }
    });

    it('only the owner can edit; bad lists are refused', async () => {
      const order = await place(100);
      const ganesh = await login('shreeganesh.traders@gmail.com');
      await edit(ganesh, order.id, [{ productId: kite.id, qty: 50 }]).expect(404);
      await edit(customer, order.id, []).expect(400);
      await edit(customer, order.id, [{ productId: kite.id, qty: 0 }]).expect(400);
      await edit(customer, order.id, [{ productId: 'not-a-uuid', qty: 1 }]).expect(400);
      await edit(customer, order.id, [{ productId: '00000000-0000-4000-8000-000000000000', qty: 1 }]).expect(400);
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
    });

    it('stock and minimum order are checked; an unchanged line keeps its price even if out of stock now', async () => {
      const order = await place(100);
      const manjha = (await http.get(`${API}/products?q=Cotton%20Manjha`).set(auth(customer))).body.products[0];
      expect(manjha.inStock).toBe(false);
      try {
        const out = await edit(customer, order.id, [{ productId: kite.id, qty: 100 }, { productId: manjha.id, qty: 1 }]).expect(409);
        expect(out.body.error.message).toContain('out of stock');

        // The kite goes out of stock after the order: keeping it as it is still works.
        await http.patch(`${API}/products/${kite.id}`).set(auth(admin)).send({ inStock: false }).expect(200);
        const kept = (await edit(customer, order.id, [{ productId: kite.id, qty: 100 }, { productId: tape.id, qty: 1 }]).expect(200)).body.order;
        expect(kept.items.find((i: any) => i.productId === kite.id)).toMatchObject({ qty: 100, unitPrice: 25 });
        // ...but more of it can't be added.
        await edit(customer, order.id, [{ productId: kite.id, qty: 200 }]).expect(409);
        await http.patch(`${API}/products/${kite.id}`).set(auth(admin)).send({ inStock: true }).expect(200);

        await http.patch(`${API}/settings`).set(auth(admin)).send({ minOrderValue: 3000 }).expect(200);
        const short = await edit(customer, order.id, [{ productId: kite.id, qty: 100 }]).expect(422);
        expect(short.body.error.code).toBe('below_minimum_order');
        expect(short.body.error.details.shortBy).toBe(500);
        // Nothing changed on a refused edit.
        const still = (await http.get(`${API}/orders/${order.id}`).set(auth(customer))).body.order;
        expect(still.items).toHaveLength(2);
      } finally {
        await http.patch(`${API}/products/${kite.id}`).set(auth(admin)).send({ inStock: true }).expect(200);
        await http.patch(`${API}/settings`).set(auth(admin)).send({ minOrderValue: 0 }).expect(200);
        await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
      }
    });

    it('the offer discount follows the new goods total, and its minimum is kept', async () => {
      const offer = (await http.post(`${API}/admin/offers`).set(auth(admin)).send({
        title: 'Edit test 10%', kind: 'percent', value: 10, maxDiscount: 1000, minOrder: 2000, customerIds: [customer.user.id],
      }).expect(201)).body.offer;
      let orderId = '';
      try {
        const order = await place(100, offer.id);
        orderId = order.id;
        expect(order.discount).toBe(250);
        const more = (await edit(customer, order.id, [{ productId: kite.id, qty: 200 }]).expect(200)).body.order;
        expect(more).toMatchObject({ subtotal: 5000, discount: 500, offerTitle: 'Edit test 10%' });
        expect(more.total).toBe(5000 - 500 + more.deliveryCharge);
        const below = await edit(customer, order.id, [{ productId: kite.id, qty: 40 }]).expect(409);
        expect(below.body.error.message).toContain('Edit test 10%');
      } finally {
        if (orderId) await http.post(`${API}/orders/${orderId}/cancel`).set(auth(customer)).expect(200);
        await http.delete(`${API}/admin/offers/${offer.id}`).set(auth(admin)).expect(204);
      }
    });

    it('a courier order paid in full online cannot be edited', async () => {
      const order = await place(100);
      try {
        await prisma.order.update({ where: { id: order.id }, data: { deliveryMode: 'COURIER', paidOnline: order.total } });
        const res = await edit(admin, order.id, [{ productId: kite.id, qty: 200 }]).expect(409);
        expect(res.body.error.message).toContain('paid in full');
      } finally {
        await prisma.order.update({ where: { id: order.id }, data: { deliveryMode: 'LOCAL', paidOnline: 0, status: 'CANCELLED' } });
      }
    });

    it('a changed order is pushed to the customer in realtime', async () => {
      const order = await place(100);
      const socket = io(baseUrl, { transports: ['websocket'], auth: { token: customer.accessToken } });
      try {
        await new Promise<void>((r) => socket.on('connect', () => r()));
        const got = new Promise<any>((r) => socket.on('order:updated', (e: any) => e.order.id === order.id && r(e.order)));
        await edit(admin, order.id, [{ productId: kite.id, qty: 160 }]).expect(200);
        expect((await got).subtotal).toBe(4000);
      } finally {
        socket.close();
        await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
      }
    });
  });

  describe('customer offers', () => {
    it('only the chosen customers see and use an offer; the server works out the discount', async () => {
      const ganesh = await login('shreeganesh.traders@gmail.com');
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      const ids = [] as string[];
      try {
        // Admin only; customers are found by name, shop or mobile.
        await http.get(`${API}/admin/offers`).set(auth(customer)).expect(403);
        const found = (await http.get(`${API}/admin/offers/customers`).set(auth(admin)).query({ q: '98220' }).expect(200)).body.customers;
        expect(found.map((c: any) => c.id)).toContain(customer.user.id);
        await http.post(`${API}/admin/offers`).set(auth(admin))
          .send({ title: 'Too much', kind: 'percent', value: 95, customerIds: [customer.user.id] }).expect(400);

        const mine = (await http.post(`${API}/admin/offers`).set(auth(admin)).send({
          title: 'Diwali 10% off', kind: 'percent', value: 10, maxDiscount: 100, minOrder: 500, customerIds: [customer.user.id],
        }).expect(201)).body.offer;
        const theirs = (await http.post(`${API}/admin/offers`).set(auth(admin))
          .send({ title: 'Ganesh ₹50 off', kind: 'flat', value: 50, customerIds: [ganesh.user.id] }).expect(201)).body.offer;
        ids.push(mine.id, theirs.id);
        expect(mine.customers.map((c: any) => c.id)).toEqual([customer.user.id]);

        // 100 × ₹25 = ₹2,500: 10% is ₹250, capped at ₹100.
        await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 100 }).expect(201);
        let offers = (await http.get(`${API}/offers`).set(auth(customer)).expect(200)).body.offers;
        expect(offers.map((o: any) => o.id)).toEqual([mine.id]);
        expect(offers[0]).toMatchObject({ eligible: true, discount: 100, usesLeft: 1 });
        expect((await http.get(`${API}/offers`).set(auth(ganesh)).expect(200)).body.offers.map((o: any) => o.id)).toEqual([theirs.id]);

        // Someone else's offer: refused, and the cart is left as it was.
        await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id, offerId: theirs.id }).expect(404);
        expect((await http.get(`${API}/cart`).set(auth(customer))).body.cart.itemCount).toBe(1);

        const order = (await http.post(`${API}/orders`).set(auth(customer))
          .send({ addressId: addresses[0].id, offerId: mine.id }).expect(201)).body.order;
        expect(order).toMatchObject({ subtotal: 2500, discount: 100, offerTitle: 'Diwali 10% off' });
        expect(order.total).toBe(2500 - 100 + order.deliveryCharge);
        expect(order.dueOnDelivery).toBe(order.total);

        // One use per customer: gone from the list and refused at checkout.
        expect((await http.get(`${API}/offers`).set(auth(customer))).body.offers).toEqual([]);
        await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 100 }).expect(201);
        await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id, offerId: mine.id }).expect(409);
        const admins = (await http.get(`${API}/admin/offers`).set(auth(admin))).body.offers;
        expect(admins.find((o: any) => o.id === mine.id)).toMatchObject({ usedOrders: 1, discountGiven: 100 });

        // A cancelled order gives the use back.
        await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
        offers = (await http.get(`${API}/offers`).set(auth(customer))).body.offers;
        expect(offers.map((o: any) => o.id)).toEqual([mine.id]);

        // Below the offer's minimum: shown, not usable.
        await http.patch(`${API}/cart/items/${kite.id}`).set(auth(customer)).send({ qty: 10 }).expect(200);
        offers = (await http.get(`${API}/offers`).set(auth(customer))).body.offers;
        expect(offers[0]).toMatchObject({ eligible: false, shortBy: 250, discount: 0 });
        await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id, offerId: mine.id }).expect(409);

        // Switched off or the customer removed: no longer theirs.
        await http.patch(`${API}/admin/offers/${mine.id}`).set(auth(admin)).send({ isActive: false }).expect(200);
        expect((await http.get(`${API}/offers`).set(auth(customer))).body.offers).toEqual([]);
        await http.patch(`${API}/admin/offers/${mine.id}`).set(auth(admin)).send({ isActive: true, customerIds: [ganesh.user.id] }).expect(200);
        expect((await http.get(`${API}/offers`).set(auth(customer))).body.offers).toEqual([]);
      } finally {
        await http.delete(`${API}/cart/items/${kite.id}`).set(auth(customer));
        for (const id of ids) await http.delete(`${API}/admin/offers/${id}`).set(auth(admin)).expect(204);
      }
    });

    it('an offer for every customer: everyone sees and uses it once; customers can be notified', async () => {
      const ganesh = await login('shreeganesh.traders@gmail.com');
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      let id = '';
      try {
        const created = (await http.post(`${API}/admin/offers`).set(auth(admin))
          .send({ title: 'Sankranti ₹75 off', kind: 'flat', value: 75, customerIds: [], forEveryone: true, notify: true }).expect(201)).body;
        id = created.offer.id;
        expect(created.offer).toMatchObject({ forEveryone: true, customers: [], notifiedAt: expect.any(String) });
        expect(created.notified.customers).toBeGreaterThanOrEqual(2);

        // Both customers see it, with nobody picked.
        await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 100 }).expect(201);
        expect((await http.get(`${API}/offers`).set(auth(customer))).body.offers.map((o: any) => o.id)).toContain(id);
        expect((await http.get(`${API}/offers`).set(auth(ganesh))).body.offers.map((o: any) => o.id)).toContain(id);

        const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id, offerId: id }).expect(201)).body.order;
        expect(order).toMatchObject({ discount: 75, offerTitle: 'Sankranti ₹75 off' });
        await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 100 }).expect(201);
        await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id, offerId: id }).expect(409);
        await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);

        // Send again later; a switched-off offer can't be sent; customers can't send.
        expect((await http.post(`${API}/admin/offers/${id}/notify`).set(auth(admin)).expect(200)).body.notified.customers).toBeGreaterThanOrEqual(2);
        await http.post(`${API}/admin/offers/${id}/notify`).set(auth(customer)).expect(403);
        await http.patch(`${API}/admin/offers/${id}`).set(auth(admin)).send({ isActive: false }).expect(200);
        await http.post(`${API}/admin/offers/${id}/notify`).set(auth(admin)).expect(400);
        expect((await http.get(`${API}/offers`).set(auth(ganesh))).body.offers.map((o: any) => o.id)).not.toContain(id);
      } finally {
        await http.delete(`${API}/cart/items/${kite.id}`).set(auth(customer));
        if (id) await http.delete(`${API}/admin/offers/${id}`).set(auth(admin)).expect(204);
      }
    });
  });

  describe('service areas (geofence)', () => {
    const ahmednagarShop = { lat: 19.09, lng: 74.74 };
    const addressBody = { label: 'Branch', area: 'Market', line: 'Shop 2, Main Road', pincode: '414001', ...ahmednagarShop };
    let ahilyanagarId: string;

    it('lists only active areas to customers; admins can see all', async () => {
      const cust = (await http.get(`${API}/service-areas`).set(auth(customer)).expect(200)).body.serviceAreas;
      expect(cust.map((a: any) => a.name)).toEqual(['Pune']);
      const all = (await http.get(`${API}/service-areas?all=true`).set(auth(admin)).expect(200)).body.serviceAreas;
      expect(all.map((a: any) => a.name).sort()).toEqual(['Ahilyanagar', 'Pune']);
      ahilyanagarId = all.find((a: any) => a.name === 'Ahilyanagar').id;
      await http.post(`${API}/service-areas`).set(auth(customer)).send({}).expect(403);
    });

    it('rejects addresses outside every active area', async () => {
      const quote = (await http.get(`${API}/addresses/quote?lat=${ahmednagarShop.lat}&lng=${ahmednagarShop.lng}`).set(auth(customer)).expect(200)).body;
      expect(quote).toMatchObject({ serviceable: false, servedAreas: ['Pune'] });
      const res = await http.post(`${API}/addresses`).set(auth(customer)).send(addressBody).expect(422);
      expect(res.body.error.message).toContain('Pune');
    });

    it('admin switches on a new city; charges use that city’s hub', async () => {
      await http.patch(`${API}/service-areas/${ahilyanagarId}`).set(auth(admin)).send({ isActive: true }).expect(200);
      const quote = (await http.get(`${API}/addresses/quote?lat=${ahmednagarShop.lat}&lng=${ahmednagarShop.lng}`).set(auth(customer)).expect(200)).body;
      expect(quote.serviceable).toBe(true);
      expect(quote.serviceArea.name).toBe('Ahilyanagar');
      expect(quote.distanceKm).toBeLessThan(5); // measured from the local hub, not Pune (~120 km)
      const saved = (await http.post(`${API}/addresses`).set(auth(customer)).send(addressBody).expect(201)).body.address;
      expect(saved).toMatchObject({ serviceable: true, serviceArea: { name: 'Ahilyanagar' } });
    });

    it('keeps drivers inside their own area', async () => {
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      const branch = addresses.find((a: any) => a.label === 'Branch');
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: branch.id }).expect(201)).body.order;
      expect(order.serviceArea.name).toBe('Ahilyanagar');
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      const res = await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(409);
      expect(res.body.error.message).toContain('different service area');
      const filtered = (await http.get(`${API}/orders?serviceAreaId=${order.serviceArea.id}`).set(auth(admin)).expect(200)).body.orders;
      expect(filtered.every((o: any) => o.serviceArea.name === 'Ahilyanagar')).toBe(true);
    });

    it('service notice: admin posts it, everyone (even signed out) reads it, admin removes it', async () => {
      expect((await http.get(`${API}/notice`).expect(200)).body.notice).toBeNull();
      await http.put(`${API}/notice`).set(auth(customer)).send({ text: 'WhatsApp is down' }).expect(403);
      await http.put(`${API}/notice`).send({ text: 'WhatsApp is down' }).expect(401);
      await http.put(`${API}/notice`).set(auth(admin)).send({ text: 'x' }).expect(400);
      await http.put(`${API}/notice`).set(auth(admin)).send({ text: 'Hi there', audience: 'EVERYONE' }).expect(400);

      const posted = (
        await http
          .put(`${API}/notice`)
          .set(auth(admin))
          .send({ text: '  WhatsApp is down: sign-in codes may be late.  ', audience: 'CUSTOMERS', hours: 2, push: true })
          .expect(200)
      ).body;
      expect(posted.notice).toMatchObject({ text: 'WhatsApp is down: sign-in codes may be late.', level: 'WARNING', audience: 'CUSTOMERS' });
      expect(typeof posted.pushed).toBe('number');
      expect(new Date(posted.notice.until).getTime()).toBeGreaterThan(Date.now() + 3_500_000);
      expect((await http.get(`${API}/notice`).expect(200)).body.notice.text).toContain('WhatsApp is down');

      // Ran out: hidden without the admin doing anything.
      await prisma.appSettings.update({ where: { id: 1 }, data: { noticeUntil: new Date(Date.now() - 1000) } });
      expect((await http.get(`${API}/notice`).expect(200)).body.notice).toBeNull();

      await http.put(`${API}/notice`).set(auth(admin)).send({ text: 'Back to normal soon', level: 'INFO' }).expect(200);
      expect((await http.get(`${API}/notice`).expect(200)).body.notice).toMatchObject({ level: 'INFO', audience: 'ALL', until: null });
      await http.delete(`${API}/notice`).set(auth(customer)).expect(403);
      await http.delete(`${API}/notice`).set(auth(admin)).expect(200);
      expect((await http.get(`${API}/notice`).expect(200)).body.notice).toBeNull();
    });

    it('admin sets the max radius (default 100 km) and areas must respect it', async () => {
      await http.get(`${API}/settings`).set(auth(customer)).expect(403);
      const s = (await http.get(`${API}/settings`).set(auth(admin)).expect(200)).body.settings;
      expect(s.maxServiceRadiusKm).toBe(100);
      const body = { name: 'Nashik', city: 'Nashik', centerLat: 19.9975, centerLng: 73.7898, radiusKm: 150, isActive: false };
      const tooBig = await http.post(`${API}/service-areas`).set(auth(admin)).send(body).expect(400);
      expect(tooBig.body.error.message).toContain('100 km');
      await http.patch(`${API}/settings`).set(auth(admin)).send({ maxServiceRadiusKm: 150 }).expect(200);
      await http.post(`${API}/service-areas`).set(auth(admin)).send(body).expect(201);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ maxServiceRadiusKm: 100 }).expect(200);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ maxServiceRadiusKm: 5000 }).expect(400);
      // Partial updates keep the other settings.
      const kept = (await http.patch(`${API}/settings`).set(auth(admin)).send({ dispatchRadiusKm: 12.5 }).expect(200)).body.settings;
      expect(kept).toMatchObject({ maxServiceRadiusKm: 100, dispatchRadiusKm: 12.5, dispatchMaxOrders: 8, deliveryGstPercent: 18, gatewayFeePercent: 2 });
      await http.patch(`${API}/settings`).set(auth(admin)).send({ deliveryGstPercent: 30 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ gatewayFeePercent: 6 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dispatchMaxOrders: 0 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dispatchRadiusKm: 4 }).expect(200);
    });

    it('delivery charge = the Tempo rate (settings); driver fare = the assigned driver’s vehicle/custom rates', async () => {
      // The delivery vehicle (Tempo: ₹50 + ₹10/km for 5 km, then ₹8/km) sets the customer delivery charge.
      const settings = (await http.get(`${API}/settings`).set(auth(admin)).expect(200)).body.settings;
      expect(settings.deliveryVehicleType).toMatchObject({ name: 'Tempo', baseFare: 50, perKm: 10, tierKm: 5, perKmAfter: 8 });
      const tempoId = settings.deliveryVehicleType.id;
      let q = (await http.get(`${API}/addresses/quote?lat=18.4529&lng=73.8652`).set(auth(customer)).expect(200)).body;
      const km = q.distanceKm;
      expect(q.deliveryCharge).toBe(Math.round(km <= 5 ? 50 + 10 * km : 50 + 50 + 8 * (km - 5)));

      // Editing the Tempo rate changes the charge; areas have no delivery rates any more.
      await http.patch(`${API}/vehicle-types/${tempoId}`).set(auth(admin)).send({ baseFare: 100, perKm: 10 }).expect(200);
      q = (await http.get(`${API}/addresses/quote?lat=18.4529&lng=73.8652`).set(auth(customer)).expect(200)).body;
      expect(q.deliveryCharge).toBe(Math.round(100 + 10 * q.distanceKm));
      const all = (await http.get(`${API}/service-areas?all=true`).set(auth(admin))).body.serviceAreas;
      const pune = all.find((a: any) => a.name === 'Pune');
      expect(pune.rates).toBeUndefined();
      await http.patch(`${API}/service-areas/${pune.id}`).set(auth(admin)).send({ deliveryBaseCharge: 100 }).expect(400);
      await http.patch(`${API}/service-areas/${pune.id}`).set(auth(admin)).send({ driverBaseFare: 50 }).expect(400);
      // The delivery vehicle can't be switched off while it sets the charge.
      await http.patch(`${API}/vehicle-types/${tempoId}`).set(auth(admin)).send({ isActive: false }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ deliveryVehicleTypeId: 'not-a-uuid' }).expect(400);

      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      const shop = addresses.find((a: any) => a.serviceArea?.name === 'Pune');
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: shop.id }).expect(201)).body.order;
      expect(order.deliveryCharge).toBe(Math.round(100 + 10 * order.address.distanceKm));
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      const assigned = (
        await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: otherDriver.user.driverId }).expect(200)
      ).body.order;
      // Suresh drives the Tempo: his pay equals the delivery charge.
      expect(assigned.driver.vehicleType.name).toBe('Tempo');
      expect(assigned.driverFare).toBe(order.deliveryCharge);

      // Re-assign to Rahul (Bike ₹40 + ₹13/km): the fare follows the driver's vehicle.
      const bikeFare = (
        await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(200)
      ).body.order.driverFare;
      expect(bikeFare).toBe(Math.round(40 + 13 * order.address.distanceKm));

      // Changing rates later never rewrites placed orders.
      await http.patch(`${API}/vehicle-types/${tempoId}`).set(auth(admin)).send({ baseFare: 50, perKm: 10, tierKm: 5, perKmAfter: 8 }).expect(200);
      await http.patch(`${API}/vehicle-types/${tempoId}`).set(auth(admin)).send({ tierKm: 5 }).expect(400);
      const types = (await http.get(`${API}/vehicle-types`).set(auth(admin)).expect(200)).body.vehicleTypes;
      const bikeType = types.find((t: any) => t.name === 'Bike');
      await http.patch(`${API}/vehicle-types/${bikeType.id}`).set(auth(admin)).send({ perKm: 99 }).expect(200);
      const again = (await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.order;
      expect(again.deliveryCharge).toBe(order.deliveryCharge);
      expect(again.driverFare).toBe(bikeFare);
      await http.patch(`${API}/vehicle-types/${bikeType.id}`).set(auth(admin)).send({ perKm: 13 }).expect(200);
      await http.post(`${API}/orders/${order.id}/reject`).set(auth(admin)).send({ reason: 'Test cleanup' }).expect(200);
    });

    it('switching an area off blocks new checkouts there but keeps the address', async () => {
      await http.patch(`${API}/service-areas/${ahilyanagarId}`).set(auth(admin)).send({ isActive: false }).expect(200);
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      const branch = addresses.find((a: any) => a.label === 'Branch');
      expect(branch.serviceable).toBe(false);
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: branch.id }).expect(422);
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
    });
  });

  describe('driver route', () => {
    it('returns the driver’s open deliveries in an optimised order with totals', async () => {
      await http.get(`${API}/deliveries/route`).set(auth(customer)).expect(403);
      const res = await http.get(`${API}/deliveries/route`).set(auth(driver)).expect(200);
      const r = res.body;
      expect(['driver', 'hub']).toContain(r.origin.source);
      expect(r.stops.length).toBeGreaterThan(0);
      expect(r.stops.map((s: any) => s.sequence)).toEqual(r.stops.map((_: any, i: number) => i + 1));
      expect(r.stops.every((s: any) => ['assigned', 'outForDelivery'].includes(s.order.status))).toBe(true);
      expect(r.totalFare).toBeCloseTo(r.stops.reduce((sum: number, s: any) => sum + s.order.driverFare, 0));
      expect(r.geometry.length).toBeGreaterThanOrEqual(2);
      // Arrival times are cumulative.
      for (let i = 1; i < r.stops.length; i++) expect(r.stops[i].arrivalMinutes).toBeGreaterThanOrEqual(r.stops[i - 1].arrivalMinutes);
      // The route ends back at the hub, after the last delivery, and the totals include that drive.
      const back = r.returnToHub;
      expect(back.name).toBeTruthy();
      expect(back.distanceKm).toBeGreaterThan(0);
      expect(back.arrivalMinutes).toBeGreaterThanOrEqual(r.stops[r.stops.length - 1].arrivalMinutes);
      const legsKm = r.stops.reduce((sum: number, s: any) => sum + s.legDistanceKm, 0) + back.distanceKm;
      expect(r.totalDistanceKm).toBeCloseTo(legsKm, 0);
    });
  });

  describe('vehicle types & per-driver fares', () => {
    it('only admins manage vehicle types', async () => {
      await http.get(`${API}/vehicle-types`).set(auth(customer)).expect(403);
      await http.get(`${API}/vehicle-types`).set(auth(driver)).expect(403);
      const res = await http.post(`${API}/vehicle-types`).set(auth(admin)).send({ name: 'Mini truck', baseFare: 250, perKm: 32 }).expect(201);
      expect(res.body.vehicleType).toMatchObject({ name: 'Mini truck', baseFare: 250, perKm: 32 });
      await http.post(`${API}/vehicle-types`).set(auth(admin)).send({ name: 'Bad', baseFare: -1, perKm: 2 }).expect(400);
    });

    it('custom driver fare overrides the vehicle rate and can be cleared', async () => {
      const id = driver.user.driverId;
      await http.patch(`${API}/drivers/${id}`).set(auth(admin)).send({ customBaseFare: 55 }).expect(400); // needs both
      const custom = (await http.patch(`${API}/drivers/${id}`).set(auth(admin)).send({ customBaseFare: 55, customPerKm: 11.5 }).expect(200)).body.driver;
      expect(custom.fare).toEqual({ baseFare: 55, perKm: 11.5, tierKm: null, perKmAfter: null, source: 'custom' });
      const cleared = (await http.patch(`${API}/drivers/${id}`).set(auth(admin)).send({ customBaseFare: null, customPerKm: null }).expect(200)).body.driver;
      expect(cleared.fare).toMatchObject({ baseFare: 40, perKm: 13, source: 'vehicle' });
      expect(cleared.vehicleType.name).toBe('Bike');
    });

    it('amit (external) uses his negotiated rate', async () => {
      const drivers = (await http.get(`${API}/drivers`).set(auth(admin))).body.drivers;
      const amit = drivers.find((d: any) => d.name === 'Amit Jadhav');
      expect(amit.fare).toEqual({ baseFare: 60, perKm: 16, tierKm: null, perKmAfter: null, source: 'custom' });
      expect(amit.vehicleType.name).toBe('Auto rickshaw');
    });
  });

  describe('reverse geocoding', () => {
    it('returns an address for a point; requires auth and valid coordinates', async () => {
      await http.get(`${API}/geo/reverse?lat=18.48&lng=73.86`).expect(401);
      await http.get(`${API}/geo/reverse?lat=200&lng=73.86`).set(auth(admin)).expect(400);
      const res = await http.get(`${API}/geo/reverse?lat=18.4866&lng=73.8656`).set(auth(customer)).expect(200);
      expect(res.body.place).toMatchObject({ label: 'Marketyard, Mukund Nagar, Pune', pincode: '411001' });
    });

    it('reports address search as off without a Google key', async () => {
      expect((await http.get(`${API}/geo/config`).set(auth(customer)).expect(200)).body).toEqual({ search: false });
      const res = await http.get(`${API}/geo/autocomplete?q=katraj&session=test-session-1`).set(auth(customer)).expect(200);
      expect(res.body).toEqual({ enabled: false, suggestions: [] });
      await http.get(`${API}/geo/autocomplete?q=k&session=bad`).set(auth(customer)).expect(400);
    });
  });

  describe('admin management', () => {
    // Here, not under authentication: the sign-in rate limit (5 a minute) is used up there.
    it('store review number signs in with the fixed code, gets no SMS, and only as a customer', async () => {
      // The reviewer's phone is its own client (own sign-in rate limit).
      const reviewer = { 'X-Forwarded-For': '203.0.113.7' };
      await prisma.otpChallenge.deleteMany({});
      await http.post(`${API}/auth/otp/request`).set(reviewer).send({ phone: '95550 00111' }).expect(200);
      expect(await prisma.smsMessage.count({ where: { event: 'loginOtp', to: '919555000111' } })).toBe(0);
      await http.post(`${API}/auth/otp/verify`).set(reviewer).send({ phone: '9555000111', code: '123456', name: 'Play Review' }).expect(400);
      const s = (await http.post(`${API}/auth/otp/verify`).set(reviewer).send({ phone: '9555000111', code: '424242', name: 'Play Review' }).expect(200)).body;
      expect(s.user.role).toBe('customer');

      // Pointed at a driver's number by mistake: it never signs in as that driver.
      const rahul = await prisma.user.findFirstOrThrow({ where: { email: 'rahul.patil@gdkitecenter.in' } });
      await prisma.user.update({ where: { id: s.user.id }, data: { phoneVerified: null, phone: null } });
      await prisma.user.update({ where: { id: rahul.id }, data: { phoneVerified: '919555000111' } });
      try {
        // (Code created directly: another request would trip the sign-in rate limit for later tests.)
        await prisma.otpChallenge.deleteMany({});
        await prisma.otpChallenge.create({
          data: { phone: '919555000111', codeHash: hashOtp(process.env.JWT_ACCESS_SECRET!, '919555000111', '424242'), expiresAt: new Date(Date.now() + 60_000) },
        });
        await http.post(`${API}/auth/otp/verify`).send({ phone: '9555000111', code: '424242' }).expect(403);
      } finally {
        await prisma.user.update({ where: { id: rahul.id }, data: { phoneVerified: rahul.phoneVerified } });
      }
    });

    it('categories: admins add (slug made from the name), rename and hide only empty ones', async () => {
      await http.post(`${API}/categories`).set(auth(customer)).send({ name: 'Nope' }).expect(403);
      const made = (await http.post(`${API}/categories`).set(auth(admin)).send({ name: 'Paper Kites & More' }).expect(201)).body.category;
      expect(made.slug).toBe('paperKitesMore');
      await http.post(`${API}/categories`).set(auth(admin)).send({ name: 'paper kites & more' }).expect(409);
      await http.patch(`${API}/categories/${made.id}`).set(auth(admin)).send({ name: 'Paper Kites' }).expect(200);

      const all = (await http.get(`${API}/categories?all=true`).set(auth(admin)).expect(200)).body.categories;
      const fighter = all.find((c: any) => c.slug === 'fighterKites');
      expect(fighter.products).toBeGreaterThan(0);
      // Customers never get hidden ones or counts, even when asking.
      const mine = (await http.get(`${API}/categories?all=true`).set(auth(customer)).expect(200)).body.categories;
      expect(mine[0].products).toBeUndefined();

      const refused = await http.patch(`${API}/categories/${fighter.id}`).set(auth(admin)).send({ isActive: false }).expect(409);
      expect(refused.body.error.message).toContain('Move them');
      await http.patch(`${API}/categories/${made.id}`).set(auth(admin)).send({ isActive: false }).expect(200);
      expect((await http.get(`${API}/categories`).set(auth(customer))).body.categories.some((c: any) => c.id === made.id)).toBe(false);
      // A new category with the same name later gets its own slug.
      await prisma.category.update({ where: { id: made.id }, data: { name: 'Old paper' } });
      const again = (await http.post(`${API}/categories`).set(auth(admin)).send({ name: 'Paper Kites More' }).expect(201)).body.category;
      expect(again.slug).toBe('paperKitesMore2');
      await prisma.category.deleteMany({ where: { id: { in: [made.id, again.id] } } });
    });

    it('drivers: removed only without open deliveries; signed out, blocked, and can be added again', async () => {
      const email = 'leaving.driver@example.com';
      const created = (await http.post(`${API}/drivers`).set(auth(admin))
        .send({ name: 'Leaving Driver', email, phone: '+91 97000 11223', type: 'external', vehicleNumber: 'MH12 LV 0001' }).expect(201)).body.driver;
      const s = await login(email);

      // An open delivery blocks removal.
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 10 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201)).body.order;
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      await prisma.driverProfile.update({ where: { id: created.id }, data: { availability: 'AVAILABLE' } });
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: created.id }).expect(200);
      await http.delete(`${API}/drivers/${created.id}`).set(auth(customer)).expect(403);
      expect((await http.delete(`${API}/drivers/${created.id}`).set(auth(admin)).expect(409)).body.error.message).toContain('open delivery');
      await http.post(`${API}/orders/${order.id}/reject`).set(auth(admin)).send({ reason: 'Test over' }).expect(200);

      await http.delete(`${API}/drivers/${created.id}`).set(auth(admin)).expect(204);
      await http.get(`${API}/deliveries`).set(auth(s)).expect(401);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
      const list = (await http.get(`${API}/drivers`).set(auth(admin))).body.drivers;
      expect(list.some((d: any) => d.id === created.id)).toBe(false);
      await http.delete(`${API}/drivers/${created.id}`).set(auth(admin)).expect(404);

      // Back again with the same email: same profile, active.
      const back = (await http.post(`${API}/drivers`).set(auth(admin))
        .send({ name: 'Leaving Driver', email, phone: '+91 97000 11223', type: 'gd', vehicleNumber: 'MH12 LV 0002' }).expect(201)).body.driver;
      expect(back.id).toBe(created.id);
      expect(back.vehicleNumber).toBe('MH12 LV 0002');
      await http.delete(`${API}/drivers/${created.id}`).set(auth(admin)).expect(204);
    });

    it('creates, updates and soft-deletes a product', async () => {
      const created = await http
        .post(`${API}/products`)
        .set(auth(admin))
        .send({ name: 'Test Kite', category: 'fighterKites', price: 30, slabQty: 100, slabPrice: 28 })
        .expect(201);
      const id = created.body.product.id;
      await http.patch(`${API}/products/${id}`).set(auth(admin)).send({ slabPrice: 35 }).expect(400); // must be below price
      expect(created.body.product).toMatchObject({ inStock: true, isDamaged: false, size: null, displayName: 'Test Kite' });
      const big = (await http.get(`${API}/sizes`).set(auth(admin))).body.sizes.find((x: any) => x.name === 'Big');
      const upd = await http
        .patch(`${API}/products/${id}`)
        .set(auth(admin))
        .send({ price: 32, sizeId: big.id, isDamaged: true, damageNote: 'Bent spine' })
        .expect(200);
      expect(upd.body.product).toMatchObject({ price: 32, displayName: 'Test Kite (Big)', isDamaged: true, damageNote: 'Bent spine' });
      // Back to regular stock: the damage note goes away.
      const fixed = await http.patch(`${API}/products/${id}`).set(auth(admin)).send({ isDamaged: false }).expect(200);
      expect(fixed.body.product).toMatchObject({ isDamaged: false, damageNote: null });
      await http.delete(`${API}/products/${id}`).set(auth(admin)).expect(204);
      await http.get(`${API}/products/${id}`).set(auth(customer)).expect(404);
    });

    it('finds orders by number however it is typed or spoken, and by driver name', async () => {
      const all = (await http.get(`${API}/orders`).set(auth(admin)).query({ limit: 100 }).expect(200)).body.orders;
      const withDriver = all.find((o: any) => o.driver?.name);
      const code = all[0].code as string;
      const n = Number(code.replace(/\D/g, ''));
      for (const q of [`${n}`, `#${n}`, `GD${n}`, `GD ${n}`, `order ${n}`]) {
        const found = (await http.get(`${API}/orders`).set(auth(admin)).query({ q }).expect(200)).body.orders;
        expect(found.map((o: any) => o.code)).toContain(code);
      }
      const byDriver = (await http.get(`${API}/orders`).set(auth(admin)).query({ q: withDriver.driver.name.split(' ')[0] }).expect(200)).body.orders;
      expect(byDriver.map((o: any) => o.id)).toContain(withDriver.id);
      // Customers only ever search their own orders.
      const me = (await http.get(`${API}/auth/me`).set(auth(customer)).expect(200)).body.user.id;
      const mine = (await http.get(`${API}/orders`).set(auth(customer)).query({ q: withDriver.customerName }).expect(200)).body.orders;
      expect(mine.every((o: any) => o.customerId === me)).toBe(true);
    });

    it('pages orders, products and drivers with a stable cursor', async () => {
      const all = (await http.get(`${API}/orders`).set(auth(admin)).query({ limit: 100 }).expect(200)).body;
      expect(all.nextCursor).toBeNull();
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await http.get(`${API}/orders`).set(auth(admin)).query({ limit: 2, ...(cursor ? { cursor } : {}) }).expect(200)).body;
        expect(page.orders.length).toBeLessThanOrEqual(2);
        seen.push(...page.orders.map((o: any) => o.id));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual(all.orders.map((o: any) => o.id)); // same order, no gaps or duplicates

      const p1 = (await http.get(`${API}/products`).set(auth(customer)).query({ limit: 1 }).expect(200)).body;
      expect(p1.products).toHaveLength(1);
      const p2 = (await http.get(`${API}/products`).set(auth(customer)).query({ limit: 1, cursor: p1.nextCursor }).expect(200)).body;
      expect(p2.products[0].id).not.toBe(p1.products[0].id);

      const d1 = (await http.get(`${API}/drivers`).set(auth(admin)).query({ limit: 2 }).expect(200)).body;
      expect(d1.drivers).toHaveLength(2);
      expect(d1.nextCursor).toBe(d1.drivers[1].id);
      await http.get(`${API}/orders`).set(auth(admin)).query({ limit: 500 }).expect(400);
      await http.get(`${API}/orders`).set(auth(admin)).query({ cursor: 'nope' }).expect(400);
    });

    it('driver detail: open orders + true totals; history pages by driverId', async () => {
      const rahulId = (await http.get(`${API}/drivers/me`).set(auth(driver)).expect(200)).body.driver.id;
      const d = (await http.get(`${API}/drivers/${rahulId}`).set(auth(admin)).expect(200)).body;
      expect(d.orders.every((o: any) => ['assigned', 'outForDelivery'].includes(o.status))).toBe(true);

      const history: any[] = [];
      let cursor: string | undefined;
      do {
        const page = (
          await http
            .get(`${API}/orders`)
            .set(auth(admin))
            .query({ driverId: rahulId, status: 'delivered', limit: 2, ...(cursor ? { cursor } : {}) })
            .expect(200)
        ).body;
        history.push(...page.orders);
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      expect(history.length).toBe(d.totals.completedDeliveries);
      expect(history.every((o) => o.status === 'delivered' && o.driver.id === rahulId)).toBe(true);
      expect(d.totals.totalFares).toBe(history.reduce((s, o) => s + o.driverFare, 0));
      await http.get(`${API}/orders`).set(auth(admin)).query({ driverId: 'x' }).expect(400);
    });

    it('tracks driver location only while on duty; admins see it', async () => {
      await http.patch(`${API}/drivers/me/availability`).set(auth(otherDriver)).send({ availability: 'available' }).expect(200);
      await http.post(`${API}/drivers/me/location`).set(auth(otherDriver)).send({ lat: 18.51, lng: 73.86 }).expect(200);
      const list = (await http.get(`${API}/drivers`).set(auth(admin)).expect(200)).body.drivers;
      const suresh = list.find((d: any) => d.name.startsWith('Suresh'));
      expect(suresh.lastLocation).toMatchObject({ lat: 18.51, lng: 73.86 });
      // Customers follow orders by status only: their orders never carry the driver's position.
      await http.post(`${API}/drivers/me/location`).set(auth(driver)).send({ lat: 18.5, lng: 73.85 });
      const mine = (await http.get(`${API}/orders`).set(auth(customer)).query({ limit: 100 }).expect(200)).body.orders;
      expect(mine.some((o: any) => o.driver)).toBe(true);
      expect(mine.every((o: any) => !o.driver || o.driver.lastLocation === null)).toBe(true);
      const withDriver = mine.find((o: any) => o.driver);
      expect((await http.get(`${API}/orders/${withDriver.id}`).set(auth(customer)).expect(200)).body.order.driver.lastLocation).toBeNull();

      await http.patch(`${API}/drivers/me/availability`).set(auth(otherDriver)).send({ availability: 'offline' }).expect(200);
      await http.post(`${API}/drivers/me/location`).set(auth(otherDriver)).send({ lat: 18.6, lng: 73.9 }).expect(409);
      await http.post(`${API}/drivers/me/location`).set(auth(customer)).send({ lat: 18.6, lng: 73.9 }).expect(403);
      await http.patch(`${API}/drivers/me/availability`).set(auth(otherDriver)).send({ availability: 'available' }).expect(200);
    });

    it('registers a driver who then gets the DRIVER role', async () => {
      const res = await http
        .post(`${API}/drivers`)
        .set(auth(admin))
        .send({ name: 'Vikas Shinde', email: 'vikas@example.com', phone: '+91 90000 33344', type: 'external', vehicleNumber: 'mh12 ab 1234' })
        .expect(201);
      expect(res.body.driver.vehicleNumber).toBe('MH12 AB 1234');
      const s = await login('vikas@example.com');
      expect(s.user.role).toBe('driver');
    });

    it('dashboard and reports return numbers', async () => {
      // Default period: today (IST).
      const d = (await http.get(`${API}/admin/dashboard`).set(auth(admin)).expect(200)).body.stats;
      expect(d.period.from).toBe(d.period.to);
      expect(d.completed).toBeGreaterThanOrEqual(1);
      // Custom range: the last 30 days include the older seeded deliveries.
      const day = (offset: number) => new Date(Date.now() + 330 * 60_000 - offset * 86_400_000).toISOString().slice(0, 10);
      const month = (await http.get(`${API}/admin/dashboard`).set(auth(admin)).query({ from: day(30), to: day(0) }).expect(200)).body.stats;
      expect(month.period).toEqual({ from: day(30), to: day(0) });
      expect(month.sales).toBeGreaterThanOrEqual(d.sales);
      expect(month.completed).toBeGreaterThan(d.completed);
      expect(month.deliveryEarnings).toBeCloseTo(month.deliveryCharges - month.driverFares, 2);
      // Trend: 24 hours for a day, one bar per day for a month; it adds up to the sales figure.
      expect(d.trendUnit).toBe('hour');
      expect(d.trend).toHaveLength(24);
      expect(month.trendUnit).toBe('day');
      expect(month.trend).toHaveLength(31);
      expect(month.trend[30].key).toBe(day(0));
      expect(month.trend.reduce((t: number, b: any) => t + b.sales, 0)).toBeCloseTo(month.sales, 2);
      expect(month.topProducts.length).toBeGreaterThan(0);
      // Best customers: by sales, highest first, with a name and order count.
      expect(month.topCustomers.length).toBeGreaterThan(0);
      expect(month.topCustomers[0]).toMatchObject({ id: expect.any(String), name: expect.any(String), orders: expect.any(Number) });
      expect(month.topCustomers[0].sales).toBeGreaterThanOrEqual(month.topCustomers[month.topCustomers.length - 1].sales);
      // Top areas: delivery areas by sales, highest first (no shop counter), at most five.
      expect(month.topAreas.length).toBeGreaterThan(0);
      expect(month.topAreas.length).toBeLessThanOrEqual(5);
      expect(month.topAreas[0]).toMatchObject({
        area: expect.any(String),
        city: expect.any(String),
        orders: expect.any(Number),
        customers: expect.any(Number),
      });
      expect(month.topAreas.map((a: any) => a.area)).not.toContain('Shop counter');
      expect(month.topAreas[0].sales).toBeGreaterThanOrEqual(month.topAreas[month.topAreas.length - 1].sales);
      expect(month.customers).toBeGreaterThan(0);
      await http.get(`${API}/admin/dashboard`).set(auth(admin)).query({ from: day(0), to: day(5) }).expect(400);
      await http.get(`${API}/admin/dashboard`).set(auth(admin)).query({ from: '04-10-2026' }).expect(400);
      const sales = (await http.get(`${API}/reports/sales`).set(auth(admin)).expect(200)).body;
      expect(sales.totals.orders).toBeGreaterThan(0);
      const top = (await http.get(`${API}/reports/products`).set(auth(admin)).expect(200)).body.products;
      expect(top[0].qty).toBeGreaterThan(0);
      const drivers = (await http.get(`${API}/reports/drivers`).set(auth(admin)).expect(200)).body.drivers;
      expect(drivers.find((x: any) => x.name === 'Rahul Patil').deliveries).toBeGreaterThanOrEqual(1);

      // Area-wise demand: app orders by delivery area, with a map point; counter sales only with source=all.
      const demand = (await http.get(`${API}/reports/demand`).set(auth(admin)).expect(200)).body;
      expect(demand.areas.length).toBeGreaterThan(0);
      expect(demand.areas[0]).toMatchObject({ shopCounter: false, area: expect.any(String), lat: expect.any(Number), lng: expect.any(Number) });
      expect(demand.areas[0].sales).toBeGreaterThanOrEqual(demand.areas[demand.areas.length - 1].sales);
      expect(demand.totals.sales).toBeCloseTo(demand.areas.reduce((t: number, a: any) => t + a.sales, 0), 2);
      expect(demand.areas.some((a: any) => a.shopCounter)).toBe(false);
      await http.get(`${API}/reports/demand?source=shop`).set(auth(admin)).expect(400);
    });
  });

  describe('prices with paise, cost price and profit', () => {
    it('stores paise, hides the cost from customers and reports profit', async () => {
      const big = (await http.get(`${API}/sizes`).set(auth(admin))).body.sizes.find((x: any) => x.name === 'Big');
      const created = (
        await http
          .post(`${API}/products`)
          .set(auth(admin))
          .send({ name: 'Pona', category: 'fighterKites', price: 9.2, costPrice: 7.5, sizeId: big.id })
          .expect(201)
      ).body.product;
      expect(created).toMatchObject({ price: 9.2, costPrice: 7.5, displayName: 'Pona (Big)' });
      await http.post(`${API}/products`).set(auth(admin)).send({ name: 'X', category: 'manjha', price: 1.234 }).expect(400);

      // Customers never see the cost.
      const seen = (await http.get(`${API}/products/${created.id}`).set(auth(customer)).expect(200)).body.product;
      expect(seen.price).toBe(9.2);
      expect(seen).not.toHaveProperty('costPrice');
      expect((await http.get(`${API}/products/${created.id}`).set(auth(admin))).body.product.costPrice).toBe(7.5);

      const day = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
      const before = (await http.get(`${API}/admin/dashboard`).set(auth(admin)).query({ from: day })).body.stats;
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: created.id, qty: 200 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201)).body.order;
      expect(order.subtotal).toBe(1840);
      const after = (await http.get(`${API}/admin/dashboard`).set(auth(admin)).query({ from: day })).body.stats;
      expect(after.profit - before.profit).toBeCloseTo(200 * (9.2 - 7.5), 2);
      expect(after.costedSales - before.costedSales).toBeCloseTo(1840, 2);
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
      await http.delete(`${API}/products/${created.id}`).set(auth(admin)).expect(204);
    });
  });

  describe('combos', () => {
    it('lists combos with their contents and saving; sold and ordered like any product', async () => {
      const combos = (await http.get(`${API}/products?combo=true`).set(auth(customer)).expect(200)).body.products;
      expect(combos).toHaveLength(1);
      const c = combos[0];
      expect(c).toMatchObject({ isCombo: true, price: 2600, worth: 2980, inStock: true });
      expect(c.comboItems.map((i: any) => `${i.qty} × ${i.name}`)).toEqual([
        '100 × Premium Fighter Kite (Medium)',
        '2 × Bareilly Manjha 9 Cord',
        '1 × Wooden Charkha 12 in.',
      ]);
      const regular = (await http.get(`${API}/products?combo=false`).set(auth(customer))).body.products;
      expect(regular.some((p: any) => p.isCombo)).toBe(false);

      // Order it: the line keeps what the combo contained; profit uses its items' cost.
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: c.id, qty: 1 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201)).body.order;
      expect(order.items[0]).toMatchObject({ name: 'Festival Starter Combo', qty: 1, lineTotal: 2600 });
      expect(order.items[0].contents).toBe('100 × Premium Fighter Kite (Medium), 2 × Bareilly Manjha 9 Cord, 1 × Wooden Charkha 12 in.');
      await http.post(`${API}/orders/${order.id}/cancel`).set(auth(customer)).expect(200);
    });

    it('a combo is out of stock when anything inside it is', async () => {
      const c = (await http.get(`${API}/products?combo=true`).set(auth(admin))).body.products[0];
      const manjha = c.comboItems.find((i: any) => i.name.startsWith('Bareilly')).productId;
      await http.patch(`${API}/products/${manjha}`).set(auth(admin)).send({ inStock: false }).expect(200);
      const off = (await http.get(`${API}/products/${c.id}`).set(auth(customer))).body.product;
      expect(off.inStock).toBe(false);
      expect(off.comboItems.find((i: any) => i.productId === manjha).inStock).toBe(false);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: c.id, qty: 1 }).expect(400);
      await http.patch(`${API}/products/${manjha}`).set(auth(admin)).send({ inStock: true }).expect(200);
      expect((await http.get(`${API}/products/${c.id}`).set(auth(customer))).body.product.inStock).toBe(true);
    });

    it('admin creates, edits and validates combos', async () => {
      const products = (await http.get(`${API}/products?combo=false`).set(auth(admin))).body.products;
      const [a, b] = products;
      const created = (
        await http
          .post(`${API}/products`)
          .set(auth(admin))
          .send({ name: 'Mini Combo', category: 'fighterKites', price: 50, isCombo: true, comboItems: [{ productId: a.id, qty: 2 }, { productId: b.id, qty: 1 }] })
          .expect(201)
      ).body.product;
      expect(created.comboItems).toHaveLength(2);
      const edited = (
        await http.patch(`${API}/products/${created.id}`).set(auth(admin)).send({ comboItems: [{ productId: a.id, qty: 5 }] }).expect(200)
      ).body.product;
      expect(edited.comboItems).toEqual([expect.objectContaining({ productId: a.id, qty: 5 })]);

      const bad = (body: object) => http.post(`${API}/products`).set(auth(admin)).send({ name: 'Bad', category: 'fighterKites', price: 10, isCombo: true, ...body }).expect(400);
      await bad({});
      await bad({ comboItems: [{ productId: a.id, qty: 1 }] });
      await bad({ comboItems: [{ productId: a.id, qty: 1 }, { productId: a.id, qty: 2 }] });
      await bad({ comboItems: [{ productId: created.id, qty: 2 }] });
      // A product inside a combo can't become a combo itself.
      await http.patch(`${API}/products/${a.id}`).set(auth(admin)).send({ isCombo: true, comboItems: [{ productId: b.id, qty: 2 }] }).expect(400);

      const plain = (await http.patch(`${API}/products/${created.id}`).set(auth(admin)).send({ isCombo: false }).expect(200)).body.product;
      expect(plain).toMatchObject({ isCombo: false, comboItems: [], worth: null });
      await http.delete(`${API}/products/${created.id}`).set(auth(admin)).expect(204);
    });
  });

  describe('product page: gallery, highlights and specifications', () => {
    it('admin saves a photo/video gallery; the first photo is the cover', async () => {
      const img = 'https://api.gdkites.in/uploads/a.jpg';
      const vid = 'https://api.gdkites.in/uploads/b.mp4';
      const created = (
        await http
          .post(`${API}/products`)
          .set(auth(admin))
          .send({
            name: 'Gallery Kite',
            category: 'designerKites',
            price: 30,
            media: [{ type: 'video', url: vid }, { type: 'image', url: img }],
            highlights: ['  Hand-made in Bareilly ', ''],
            specs: [{ label: 'Paper', value: 'Tissue' }],
            description: 'Long text. '.repeat(300),
          })
          .expect(201)
      ).body.product;
      expect(created.media).toEqual([{ type: 'video', url: vid }, { type: 'image', url: img }]);
      expect(created.imageUrl).toBe(img);
      expect(created.highlights).toEqual(['Hand-made in Bareilly']);
      expect(created.specs).toEqual([{ label: 'Paper', value: 'Tissue' }]);

      // Customers see the same; an older client sending only imageUrl gets a one-photo gallery.
      const seen = (await http.get(`${API}/products/${created.id}`).set(auth(customer)).expect(200)).body.product;
      expect(seen.media).toHaveLength(2);
      const old = (await http.post(`${API}/products`).set(auth(admin)).send({ name: 'Old Kite', category: 'fighterKites', price: 9, imageUrl: img }).expect(201)).body.product;
      expect(old.media).toEqual([{ type: 'image', url: img }]);

      const bad = (body: object) => http.patch(`${API}/products/${created.id}`).set(auth(admin)).send(body).expect(400);
      await bad({ media: [{ type: 'audio', url: img }] });
      await bad({ specs: [{ label: '', value: 'x' }] });
      await bad({ highlights: Array(11).fill('x') });

      for (const id of [created.id, old.id]) await http.delete(`${API}/products/${id}`).set(auth(admin)).expect(204);
    });
  });

  describe('admin who also delivers', () => {
    it('gets a driver profile (pay ₹0), takes an order through the delivery screens, then stops', async () => {
      const tempo = (await http.get(`${API}/vehicle-types`).set(auth(admin))).body.vehicleTypes.find((t: any) => t.name === 'Tempo');
      // Before: admins can't use the delivery screens.
      await http.get(`${API}/deliveries`).set(auth(admin)).expect(403);
      await http.put(`${API}/drivers/me/self-driving`).set(auth(customer)).send({ vehicleTypeId: tempo.id }).expect(403);

      const me = (await http.put(`${API}/drivers/me/self-driving`).set(auth(admin)).send({ vehicleTypeId: tempo.id }).expect(200)).body.driver;
      expect(me).toMatchObject({ name: 'GD Kite Center', vehicleType: { name: 'Tempo' } });
      const profile = (await http.get(`${API}/auth/me`).set(auth(admin)).expect(200)).body.user;
      expect(profile).toMatchObject({ role: 'admin', driverId: me.id });
      const drivers = (await http.get(`${API}/drivers`).set(auth(admin))).body.drivers;
      expect(drivers.some((d: any) => d.id === me.id)).toBe(true);

      // Order assigned to themselves: the vehicle's fare (shown apart from the delivery charge), and no
      // "new delivery" message to themselves.
      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      const addresses = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: addresses[0].id }).expect(201)).body.order;
      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: me.id }).expect(200);
      const assigned = (await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.order;
      expect(assigned.driverFare).toBeGreaterThan(0);
      const adminUser = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@gdkitecenter.in' } });
      await app.get(SmsService).drain();
      expect(await prisma.smsMessage.count({ where: { orderId: order.id, event: 'deliveryAssigned', userId: adminUser.id } })).toBe(0);

      // The delivery screens work for them.
      const mine = (await http.get(`${API}/deliveries?scope=active`).set(auth(admin)).expect(200)).body.orders;
      expect(mine.map((o: any) => o.id)).toContain(order.id);
      await http.get(`${API}/drivers/me`).set(auth(admin)).expect(200);
      await http.post(`${API}/drivers/me/location`).set(auth(admin)).send({ lat: 18.45, lng: 73.87 }).expect(200);
      await http.post(`${API}/deliveries/${order.id}/start`).set(auth(admin)).expect(200);
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      await http.post(`${API}/deliveries/${order.id}/proof`).set(auth(admin)).attach('file', png, { filename: 'p.png', contentType: 'image/png' }).expect(201);
      // Can't stop delivering with a trip open.
      await http.delete(`${API}/drivers/me/self-driving`).set(auth(admin)).expect(409);
      const otp = (await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.deliveryOtp;
      await http.post(`${API}/deliveries/${order.id}/complete`).set(auth(admin)).send({ customerReceived: true, cashCollected: true, otp }).expect(200);
      expect((await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.order.status).toBe('delivered');

      // Stop delivering: hidden from drivers, delivery screens closed, history kept.
      await http.delete(`${API}/drivers/me/self-driving`).set(auth(admin)).expect(204);
      expect((await http.get(`${API}/auth/me`).set(auth(admin))).body.user.driverId).toBeNull();
      expect((await http.get(`${API}/drivers`).set(auth(admin))).body.drivers.some((d: any) => d.id === me.id)).toBe(false);
      await http.get(`${API}/deliveries`).set(auth(admin)).expect(403);
      expect((await http.get(`${API}/orders/${order.id}`).set(auth(admin))).body.order.status).toBe('delivered');
    });
  });

  describe('minimum order quantity', () => {
    it('charkhas are ordered 6 at least; admins set the minimum per product', async () => {
      const charkha = (await http.get(`${API}/products?q=Charkha`).set(auth(customer))).body.products[0];
      expect(charkha.minQty).toBe(6);
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      const low = await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: charkha.id, qty: 3 }).expect(400);
      expect(low.body.error.message).toContain('minimum order');
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: charkha.id, qty: 6 }).expect(201);
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      // Admin changes it; null removes it.
      expect((await http.patch(`${API}/products/${charkha.id}`).set(auth(admin)).send({ minQty: 12 }).expect(200)).body.product.minQty).toBe(12);
      await http.patch(`${API}/products/${charkha.id}`).set(auth(admin)).send({ minQty: 0 }).expect(400);
      expect((await http.patch(`${API}/products/${charkha.id}`).set(auth(admin)).send({ minQty: null }).expect(200)).body.product.minQty).toBeNull();
      await http.patch(`${API}/products/${charkha.id}`).set(auth(admin)).send({ minQty: 6 }).expect(200);
    });
  });

  describe('notifications', () => {
    it('order history says who made each change; opening notifications marks them read', async () => {
      const orders = (await http.get(`${API}/orders`).set(auth(customer)).expect(200)).body.orders;
      const placed = orders.flatMap((o: any) => o.history).find((e: any) => e.status === 'pending');
      expect(placed).toHaveProperty('actorId');
      const before = Date.now();
      const user = (await http.post(`${API}/users/me/notifications-seen`).set(auth(customer)).expect(200)).body.user;
      expect(new Date(user.notificationsSeenAt).getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect((await http.get(`${API}/auth/me`).set(auth(customer))).body.user.notificationsSeenAt).toBe(user.notificationsSeenAt);
    });
  });

  describe('address book', () => {
    const pune = { lat: 18.4529, lng: 73.8652 };
    const body = {
      label: 'Godown',
      contactName: 'Mayur Sutar',
      contactPhone: '9822011122',
      alternatePhone: '+91 98220 33344',
      houseNumber: 'Shop 4',
      buildingName: 'Laxmi Market',
      street: 'Satara Road',
      area: 'Katraj',
      landmark: 'Hanuman Temple',
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '411046',
      instructions: 'Call before delivery',
      ...pune,
    };

    it('saves structured details, landmark, alternate mobile and instructions', async () => {
      const a = (await http.post(`${API}/addresses`).set(auth(customer)).send(body).expect(201)).body.address;
      expect(a).toMatchObject({
        line: 'Shop 4, Laxmi Market, Satara Road',
        contactPhone: '+91 98220 11122',
        alternatePhone: '+91 98220 33344',
        landmark: 'Hanuman Temple',
        state: 'Maharashtra',
        country: 'India',
        isDefault: false,
        formattedAddress: 'Shop 4, Laxmi Market, Satara Road, Katraj, near Hanuman Temple, Pune, Maharashtra 411046',
      });
      await http.delete(`${API}/addresses/${a.id}`).set(auth(customer)).expect(204);
    });

    it('validates mobiles and PIN; the alternate must differ from the primary', async () => {
      await http.post(`${API}/addresses`).set(auth(customer)).send({ ...body, contactPhone: '12345' }).expect(400);
      await http.post(`${API}/addresses`).set(auth(customer)).send({ ...body, pincode: '012345' }).expect(400);
      const same = await http.post(`${API}/addresses`).set(auth(customer)).send({ ...body, alternatePhone: '+91 9822011122' }).expect(400);
      expect(same.body.error.message).toMatch(/different/);
    });

    it('edits an address, moves the default and keeps one default per customer', async () => {
      const before = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      const original = before.find((a: any) => a.isDefault);
      expect(before.filter((a: any) => a.isDefault)).toHaveLength(1);

      const created = (await http.post(`${API}/addresses`).set(auth(customer)).send({ ...body, isDefault: true }).expect(201)).body.address;
      expect(created.isDefault).toBe(true);
      let list = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      expect(list[0].id).toBe(created.id);
      expect(list.filter((a: any) => a.isDefault)).toHaveLength(1);

      const edited = (
        await http.patch(`${API}/addresses/${created.id}`).set(auth(customer)).send({ landmark: 'Bharati College', alternatePhone: '' }).expect(200)
      ).body.address;
      expect(edited).toMatchObject({ landmark: 'Bharati College', alternatePhone: null, street: 'Satara Road' });
      // Moving the pin outside every area is refused.
      await http.patch(`${API}/addresses/${created.id}`).set(auth(customer)).send({ lat: 21.1458, lng: 79.0882 }).expect(422);
      await http.patch(`${API}/addresses/${created.id}`).set(auth(customer)).send({ lat: 18.46 }).expect(400);

      // Another customer can't touch it.
      await http.patch(`${API}/addresses/${created.id}`).set(auth(admin)).send({ landmark: 'x' }).expect(403);

      await http.post(`${API}/addresses/${original.id}/default`).set(auth(customer)).expect(201);
      list = (await http.get(`${API}/addresses`).set(auth(customer))).body.addresses;
      expect(list[0].id).toBe(original.id);
      await http.delete(`${API}/addresses/${created.id}`).set(auth(customer)).expect(204);
    });
  });

  describe('driver delivery limit', () => {
    it('assigns to a driver already on a delivery; an optional limit caps open deliveries', async () => {
      const drivers = (await http.get(`${API}/drivers`).set(auth(admin)).expect(200)).body.drivers;
      expect(drivers[0]).toHaveProperty('maxActiveDeliveries', null);
      const d = drivers[0];
      await http.patch(`${API}/drivers/${d.id}`).set(auth(admin)).send({ maxActiveDeliveries: 0 }).expect(400);
      const set = (await http.patch(`${API}/drivers/${d.id}`).set(auth(admin)).send({ maxActiveDeliveries: 3 }).expect(200)).body.driver;
      expect(set.maxActiveDeliveries).toBe(3);
      const cleared = (await http.patch(`${API}/drivers/${d.id}`).set(auth(admin)).send({ maxActiveDeliveries: null }).expect(200)).body.driver;
      expect(cleared.maxActiveDeliveries).toBeNull();
    });
  });

  describe('send by courier', () => {
    it('drops at a courier office: packing charge only, no OTP, docket sent to the customer', async () => {
      // Courier office address (inside the Pune area), no shop number needed.
      const office = (
        await http
          .post(`${API}/addresses`)
          .set(auth(customer))
          .send({ kind: 'courier', courierName: 'Shree Maruti Courier, Katraj', area: 'Katraj', city: 'Pune', pincode: '411046', lat: 18.4529, lng: 73.8652 })
          .expect(201)
      ).body.address;
      expect(office).toMatchObject({ kind: 'courier', courierName: 'Shree Maruti Courier, Katraj', label: 'Shree Maruti Courier, Katraj', isDefault: false });
      await http.post(`${API}/addresses`).set(auth(customer)).send({ kind: 'courier', area: 'Katraj', pincode: '411046', lat: 18.4529, lng: 73.8652 }).expect(400);

      const quote = (await http.get(`${API}/addresses/quote?lat=18.4529&lng=73.8652&courier=1`).set(auth(customer)).expect(200)).body;
      expect(quote).toMatchObject({ courier: true, deliveryCharge: 0, packingCharge: 200 });

      const kite = (await http.get(`${API}/products?q=Premium`).set(auth(customer))).body.products[0];
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: kite.id, qty: 50 }).expect(201);
      const order = (await http.post(`${API}/orders`).set(auth(customer)).send({ addressId: office.id }).expect(201)).body.order;
      expect(order).toMatchObject({ deliveryMode: 'courier', deliveryCharge: 0, packingCharge: 200, courierName: 'Shree Maruti Courier, Katraj' });
      expect(order.total).toBeCloseTo(order.subtotal + 200, 2);

      await http.post(`${API}/orders/${order.id}/confirm`).set(auth(admin)).expect(200);
      await http.post(`${API}/orders/${order.id}/assign`).set(auth(admin)).send({ driverId: driver.user.driverId }).expect(200);
      await http.post(`${API}/deliveries/${order.id}/start`).set(auth(driver)).expect(200);
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        'base64',
      );
      await http.post(`${API}/deliveries/${order.id}/proof`).set(auth(driver)).attach('file', png, { filename: 'r.png', contentType: 'image/png' }).expect(201);
      // No customer at the courier office: no OTP needed, and the driver can't resend one.
      await http.post(`${API}/deliveries/${order.id}/otp/resend`).set(auth(driver)).expect(409);
      const done = (
        await http
          .post(`${API}/deliveries/${order.id}/complete`)
          .set(auth(driver))
          .send({ customerReceived: true, cashCollected: true, courierDocket: ' SM 123456 ' })
          .expect(200)
      ).body.order;
      expect(done).toMatchObject({ status: 'delivered', courierDocket: 'SM 123456' });

      await app.get(SmsService).drain();
      const events = (await prisma.smsMessage.findMany({ where: { orderId: order.id } })).map((m) => m.event);
      expect(events).toEqual(expect.arrayContaining(['courierOnTheWay', 'courierDropped']));
      expect(events).not.toContain('outForDelivery');
      await http.delete(`${API}/addresses/${office.id}`).set(auth(customer)).expect(204);
    });
  });

  describe('app updates', () => {
    it('the app learns the newest build and the force-update minimum set by the admin', async () => {
      const v = (await http.get(`${API}/app/version`).expect(200)).body.android;
      expect(v).toMatchObject({ minBuild: 0, message: null });
      expect(v.url).toMatch(/\.apk$/);
      await http.patch(`${API}/settings`).set(auth(customer)).send({ androidMinBuild: 5 }).expect(403);
      const s = (await http.patch(`${API}/settings`).set(auth(admin)).send({ androidMinBuild: 42, updateMessage: '  New photos  ' }).expect(200))
        .body.settings;
      expect(s).toMatchObject({ androidMinBuild: 42, updateMessage: 'New photos' });
      expect((await http.get(`${API}/app/version`).expect(200)).body.android).toMatchObject({ minBuild: 42, message: 'New photos' });
      await http.patch(`${API}/settings`).set(auth(admin)).send({ androidMinBuild: -1 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ androidMinBuild: 0, updateMessage: '' }).expect(200);
      expect((await http.get(`${API}/app/version`)).body.android).toMatchObject({ minBuild: 0, message: null });

      // Live on Google Play: website installs are sent to Play to update.
      expect((await http.get(`${API}/app/version`)).body.android).toMatchObject({
        playStoreLive: false,
        playStoreUrl: 'https://play.google.com/store/apps/details?id=in.gdkites.app',
      });
      await http.patch(`${API}/settings`).set(auth(customer)).send({ playStoreLive: true }).expect(403);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ playStoreLive: 'yes' }).expect(400);
      expect((await http.patch(`${API}/settings`).set(auth(admin)).send({ playStoreLive: true }).expect(200)).body.settings).toMatchObject({
        playStoreLive: true,
      });
      const live = (await http.get(`${API}/app/version`)).body.android;
      expect(live.playStoreLive).toBe(true);
      // Website installs then follow the build marked live on Play (minBuild), not the website APK.
      expect(live.latestBuild).toBeNull();
      expect(live).toHaveProperty('websiteBuild');
      await http.patch(`${API}/settings`).set(auth(admin)).send({ playStoreLive: false }).expect(200);
    });
    it('optional update: the admin sets a skippable build and whether new builds are required', async () => {
      const v = (await http.get(`${API}/app/version`).expect(200)).body.android;
      expect(v).toMatchObject({ optionalBuild: 0, newBuildsRequired: true });
      await http.patch(`${API}/settings`).set(auth(customer)).send({ androidOptionalBuild: 5 }).expect(403);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ androidOptionalBuild: -1 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ newBuildsRequired: 'no' }).expect(400);
      try {
        const s = (await http.patch(`${API}/settings`).set(auth(admin)).send({ androidOptionalBuild: 80, newBuildsRequired: false }).expect(200))
          .body.settings;
        expect(s).toMatchObject({ androidOptionalBuild: 80, newBuildsRequired: false, androidMinBuild: 0 });
        expect((await http.get(`${API}/app/version`)).body.android).toMatchObject({ optionalBuild: 80, newBuildsRequired: false, minBuild: 0 });
      } finally {
        await http.patch(`${API}/settings`).set(auth(admin)).send({ androidOptionalBuild: 0, newBuildsRequired: true }).expect(200);
      }
    });
  });

  describe('admin team', () => {
    it('admins add and remove other admins by Google email', async () => {
      const added = (await http.post(`${API}/admin/team`).set(auth(admin)).send({ name: 'Second Admin', email: 'Second.Admin@Example.com' }).expect(201)).body;
      const second = added.admins.find((a: any) => a.email === 'second.admin@example.com');
      expect(second).toMatchObject({ name: 'Second Admin', joined: false, owner: false });
      await http.post(`${API}/admin/team`).set(auth(admin)).send({ name: 'Again', email: 'second.admin@example.com' }).expect(409);
      // Drivers and customers with orders can't be turned into admins.
      await http.post(`${API}/admin/team`).set(auth(admin)).send({ name: 'Rahul', email: 'rahul.patil@gdkitecenter.in' }).expect(409);
      await http.post(`${API}/admin/team`).set(auth(admin)).send({ name: 'Mayur', email: 'mayur.traders@gmail.com' }).expect(409);
      // Only admins manage the team; nobody removes themselves.
      await http.get(`${API}/admin/team`).set(auth(customer)).expect(403);
      const me = (await http.get(`${API}/auth/me`).set(auth(admin)).expect(200)).body.user.id;
      await http.delete(`${API}/admin/team/${me}`).set(auth(admin)).expect(400);

      // The new admin signs in, then loses access as soon as they are removed.
      const user = await prisma.user.findUniqueOrThrow({ where: { email: 'second.admin@example.com' }, include: { driverProfile: true } });
      const { refreshTokenId: _, ...s } = await app.get(AuthService).startSession(user);
      expect((await http.get(`${API}/admin/team`).set(auth(s)).expect(200)).body.admins.length).toBeGreaterThanOrEqual(2);
      await http.delete(`${API}/admin/team/${second.id}`).set(auth(admin)).expect(204);
      await http.get(`${API}/admin/team`).set(auth(s)).expect(401);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
    });
  });

  describe('admin users', () => {
    it('lists customers with email, mobile and sign-in method, and switches accounts off and on', async () => {
      const s = await login('shreeganesh.traders@gmail.com');
      await http.get(`${API}/admin/users`).set(auth(customer)).expect(403);
      const all = (await http.get(`${API}/admin/users`).set(auth(admin)).expect(200)).body;
      const ganesh = all.users.find((u: any) => u.id === s.user.id);
      expect(ganesh).toMatchObject({ email: 'shreeganesh.traders@gmail.com', isActive: true });
      expect(ganesh.signIn).toEqual([]); // seeded: never signed in with Google or OTP
      const otp = (await http.get(`${API}/admin/users`).set(auth(admin))).body.users.find((u: any) => u.id === customer.user.id);
      expect(otp).toBeDefined();
      expect(all.users.every((u: any) => u.id !== driver.user.id && u.id !== admin.user.id)).toBe(true);
      expect(all.counts.active).toBeGreaterThan(0);
      expect((await http.get(`${API}/admin/users`).set(auth(admin)).query({ q: 'shreeganesh' })).body.users.map((u: any) => u.id)).toEqual([s.user.id]);

      // Off: signed out everywhere, can't sign in, gone from the offer customer picker.
      await http.patch(`${API}/admin/users/${driver.user.id}`).set(auth(admin)).send({ isActive: false }).expect(404);
      await http.patch(`${API}/admin/users/${s.user.id}`).set(auth(admin)).send({ isActive: 'no' }).expect(400);
      const off = (await http.patch(`${API}/admin/users/${s.user.id}`).set(auth(admin)).send({ isActive: false }).expect(200)).body.user;
      expect(off.isActive).toBe(false);
      await http.get(`${API}/auth/me`).set(auth(s)).expect(401);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);
      const picker = (await http.get(`${API}/admin/offers/customers`).set(auth(admin)).query({ q: 'shreeganesh' })).body.customers;
      expect(picker).toEqual([]);
      const inactive = (await http.get(`${API}/admin/users`).set(auth(admin)).query({ status: 'inactive' })).body.users;
      expect(inactive.map((u: any) => u.id)).toContain(s.user.id);

      // On again: back in the picker and able to sign in.
      await http.patch(`${API}/admin/users/${s.user.id}`).set(auth(admin)).send({ isActive: true }).expect(200);
      expect((await http.get(`${API}/admin/offers/customers`).set(auth(admin)).query({ q: 'shreeganesh' })).body.customers).toHaveLength(1);
      const again = await login('shreeganesh.traders@gmail.com');
      await http.get(`${API}/auth/me`).set(auth(again)).expect(200);
    });
  });

  describe('shop counter', () => {
    it('in-app review sheet: every customer once, again after a later delivery (15 days on), never after rating', async () => {
      const link = 'https://share.google/3B2SduHzPbttRgvyn';
      const me = customer.user.id;
      const prompt = async () => (await http.get(`${API}/users/me/review-prompt`).set(auth(customer)).expect(200)).body;
      const reset = { reviewPrompts: 0, reviewPromptedAt: null, reviewedAt: null };
      await prisma.user.update({ where: { id: me }, data: reset });

      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: '' }).expect(200);
      expect((await prompt()).show).toBe(false); // no link: never
      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: link }).expect(200);
      expect(await prompt()).toEqual({ show: true, url: link }); // first time: everyone
      await http.get(`${API}/users/me/review-prompt`).set(auth(admin)).expect(200).expect((r) => expect(r.body.show).toBe(false));

      await http.post(`${API}/users/me/review-prompt`).set(auth(customer)).send({ action: 'nope' }).expect(400);
      await http.post(`${API}/users/me/review-prompt`).set(auth(customer)).send({ action: 'shown' }).expect(200);
      await http.post(`${API}/users/me/review-prompt`).set(auth(customer)).send({ action: 'later' }).expect(200);
      expect((await prompt()).show).toBe(false); // just shown

      // 16 days later with a delivery since: shown again; without a delivery since: not.
      const old = new Date(Date.now() - 16 * 86_400_000);
      await prisma.user.update({ where: { id: me }, data: { reviewPromptedAt: old } });
      const delivered = await prisma.order.findFirst({ where: { customerId: me, status: 'DELIVERED' } });
      if (delivered) {
        await prisma.order.update({ where: { id: delivered.id }, data: { deliveredAt: new Date() } });
        expect((await prompt()).show).toBe(true);
      }
      await prisma.order.updateMany({ where: { customerId: me, status: 'DELIVERED' }, data: { deliveredAt: new Date(old.getTime() - 86_400_000) } });
      expect((await prompt()).show).toBe(false);

      // Rated: never again.
      if (delivered) await prisma.order.update({ where: { id: delivered.id }, data: { deliveredAt: new Date() } });
      await http.post(`${API}/users/me/review-prompt`).set(auth(customer)).send({ action: 'rated' }).expect(200);
      expect((await prompt()).show).toBe(false);

      // At most 4 times in all.
      await prisma.user.update({ where: { id: me }, data: { reviewedAt: null, reviewPrompts: 4, reviewPromptedAt: old } });
      expect((await prompt()).show).toBe(false);
      await prisma.user.update({ where: { id: me }, data: reset });
      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: null }).expect(200);
    });

    it('asks a customer once for a Google review after their first bill, only while a link is set', async () => {
      const catalog = (await http.get(`${API}/shop/catalog`).expect(200)).body.products;
      const bill = (phone: string) =>
        http.post(`${API}/shop/bills`).set(auth(admin)).send({ name: 'Review Test', phone, items: [{ productId: catalog[0].id, qty: 1 }] }).expect(201);
      const asked = async (phone: string) => {
        await new Promise((r) => setTimeout(r, 400));
        await app.get(SmsService).drain();
        return prisma.smsMessage.findMany({ where: { event: 'reviewRequest', to: phone } });
      };

      // No link: nobody is asked.
      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: '' }).expect(200);
      await bill('9876509001');
      expect(await asked('919876509001')).toHaveLength(0);

      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: 'http://example.com' }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: 'not a link' }).expect(400);
      const link = 'https://share.google/3B2SduHzPbttRgvyn';
      expect((await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: link }).expect(200)).body.settings.googleReviewUrl).toBe(link);
      expect((await http.get(`${API}/auth/config`).expect(200)).body.googleReviewUrl).toBe(link);

      // A new customer's first bill: asked once, with the link; the next bill: not again.
      await bill('9876509002');
      const first = await asked('919876509002');
      expect(first).toHaveLength(1);
      expect(first[0].body).toContain(link);
      await bill('9876509002');
      expect(await asked('919876509002')).toHaveLength(1);

      await http.patch(`${API}/settings`).set(auth(admin)).send({ googleReviewUrl: null }).expect(200);
      expect((await http.get(`${API}/auth/config`).expect(200)).body.googleReviewUrl).toBeNull();
    });

    it('"Buy at the shop" in the app: only inside the shop, the cart goes to the counter', async () => {
      const hub = await prisma.serviceArea.findFirstOrThrow({ where: { isActive: true }, orderBy: { createdAt: 'asc' } });
      const product = await prisma.product.findFirstOrThrow({ where: { isActive: true, inStock: true, isCombo: false, isDamaged: false } });
      const me = await prisma.user.update({ where: { id: customer.user.id }, data: { phone: '+91 98765 04321' } });
      const number = me.phoneVerified ?? '919876504321'; // a verified number wins over the typed one
      await prisma.shopRequest.deleteMany({ where: { phone: number } });
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      const pack = Math.max(product.minQty ?? 1, 1);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: product.id, qty: pack }).expect((r) => expect(r.status).toBeLessThan(300));

      // Not for drivers/admins; outside the shop radius (default 100 m): refused, cart kept.
      await http.post(`${API}/shop/app-requests`).set(auth(admin)).send({ lat: hub.hubLat, lng: hub.hubLng }).expect(403);
      const far = await http.post(`${API}/shop/app-requests`).set(auth(customer)).send({ lat: hub.hubLat + 0.01, lng: hub.hubLng }).expect(400);
      expect(far.body.error.message).toContain('within 100 m');
      expect((await http.get(`${API}/cart`).set(auth(customer)).expect(200)).body.cart.items).toHaveLength(1);

      // In the shop (~30 m away): a waiting counter order with the account's name and number; cart emptied.
      const placed = (
        await http.post(`${API}/shop/app-requests`).set(auth(customer)).send({ lat: hub.hubLat + 0.00027, lng: hub.hubLng }).expect(201)
      ).body;
      expect(placed.status).toBe('waiting');
      const queue = (await http.get(`${API}/shop/requests`).set(auth(admin)).expect(200)).body.requests;
      const row = queue.find((r: any) => r.id === placed.id);
      expect(row.phone).toBe(`+91 ${number.slice(2, 7)} ${number.slice(7)}`);
      expect(row.items).toEqual([expect.objectContaining({ productId: product.id, qty: pack })]);
      expect((await http.get(`${API}/cart`).set(auth(customer)).expect(200)).body.cart.items).toHaveLength(0);
      expect((await http.get(`${API}/shop/requests/${placed.id}/status?token=${placed.token}`).expect(200)).body.status).toBe('waiting');
      await http.post(`${API}/shop/app-requests`).set(auth(customer)).send({ lat: hub.hubLat, lng: hub.hubLng }).expect(400); // cart empty

      // Radius is an admin setting.
      expect((await http.patch(`${API}/settings`).set(auth(admin)).send({ shopRadiusM: 2000 }).expect(200)).body.settings.shopRadiusM).toBe(2000);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ shopRadiusM: 5 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ shopRadiusM: 100 }).expect(200);
      await http.post(`${API}/shop/requests/${placed.id}/reject`).set(auth(admin)).expect(200);
    });

    it('the QR page lists products, takes a walk-in order and shows when it is billed', async () => {
      const catalog = (await http.get(`${API}/shop/catalog`).expect(200)).body.products;
      expect(catalog.length).toBeGreaterThan(0);
      const kite = catalog.find((p: any) => p.pack === 50) ?? catalog[0];
      expect(kite).toMatchObject({
        id: expect.any(String),
        price: expect.any(Number),
        pack: expect.any(Number),
        images: expect.any(Array),
        description: expect.any(String),
      });
      const png = await http.get(`${API}/shop/qr.png`).expect(200);
      expect(png.headers['content-type']).toContain('image/png');
      const poster = await http.get(`${API}/shop/qr-poster.pdf`).buffer(true).expect(200);
      expect(poster.headers['content-type']).toContain('application/pdf');

      // Bad number / nothing chosen.
      await http.post(`${API}/shop/requests`).send({ name: 'Walk In', phone: '12345', items: [{ productId: kite.id, qty: kite.pack }] }).expect(400);
      await http.post(`${API}/shop/requests`).send({ name: 'Walk In', phone: '9876501234', items: [] }).expect(400);

      const placed = (
        await http
          .post(`${API}/shop/requests`)
          .send({ name: 'Ravi Kite Corner', phone: '98765 01234', items: [{ productId: kite.id, qty: kite.pack }] })
          .expect(201)
      ).body;
      expect(placed).toMatchObject({ id: expect.any(String), token: expect.any(String), status: 'waiting' });
      await http.get(`${API}/shop/requests/${placed.id}/status?token=wrong`).expect(404);
      expect((await http.get(`${API}/shop/requests/${placed.id}/status?token=${placed.token}`).expect(200)).body.status).toBe('waiting');

      // Only admins see and bill the queue.
      await http.get(`${API}/shop/requests`).set(auth(customer)).expect(403);
      const queue = (await http.get(`${API}/shop/requests`).set(auth(admin)).expect(200)).body.requests;
      const req = queue.find((r: any) => r.id === placed.id);
      expect(req).toMatchObject({ name: 'Ravi Kite Corner', phone: '+91 98765 01234', status: 'waiting' });
      expect(req.total).toBe(kite.price * kite.pack);

      const billed = (
        await http
          .post(`${API}/shop/bills`)
          .set(auth(admin))
          .send({ name: req.name, phone: req.phone, items: req.items.map((i: any) => ({ productId: i.productId, qty: i.qty })), requestId: req.id })
          .expect(201)
      ).body.order;
      expect(billed).toMatchObject({ status: 'delivered', deliveryMode: 'counter' });
      expect(billed.deliveryCharge).toBe(0);
      expect(billed.total).toBe(kite.price * kite.pack);
      const status = (await http.get(`${API}/shop/requests/${placed.id}/status?token=${placed.token}`).expect(200)).body;
      expect(status).toEqual({ status: 'billed', orderCode: billed.code });
      // Can't be billed twice.
      await http
        .post(`${API}/shop/bills`)
        .set(auth(admin))
        .send({ name: req.name, phone: req.phone, items: [{ productId: kite.id, qty: kite.pack }], requestId: req.id })
        .expect(400);

      // The bill goes on WhatsApp; the customer is saved by number and found next time.
      await app.get(SmsService).drain();
      await new Promise((r) => setTimeout(r, 300));
      await app.get(SmsService).drain();
      const sent = await prisma.smsMessage.findMany({ where: { orderId: billed.id, event: 'orderBill' } });
      expect(sent).toHaveLength(1);
      expect(sent[0].to).toBe('919876501234');
      const found = (await http.get(`${API}/shop/customer?phone=9876501234`).set(auth(admin)).expect(200)).body.customer;
      expect(found).toMatchObject({ name: 'Ravi Kite Corner', orders: 1 });
      expect((await http.get(`${API}/shop/customer?phone=9000000999`).set(auth(admin)).expect(200)).body.customer).toBeNull();
      // The QR page fills in the saved name; WhatsApp status is unknown without WhatsApp Web.
      expect((await http.get(`${API}/shop/check?phone=9876501234`).expect(200)).body).toEqual({ name: 'Ravi Kite Corner', whatsapp: null });
      expect((await http.get(`${API}/shop/check?phone=9000000999`).expect(200)).body).toEqual({ name: null, whatsapp: null });
      await http.get(`${API}/shop/check?phone=12345`).expect(400);

      // A counter bill made by the owner for the same number joins that customer.
      const again = (
        await http
          .post(`${API}/shop/bills`)
          .set(auth(admin))
          .send({ name: 'Ravi Kite Corner', phone: '+91 9876501234', items: [{ productId: kite.id, qty: kite.pack * 2 }] })
          .expect(201)
      ).body.order;
      expect(again.customerId ?? again.customer?.id ?? null).toBe(billed.customerId ?? billed.customer?.id ?? null);
      expect((await http.get(`${API}/shop/customer?phone=9876501234`).set(auth(admin)).expect(200)).body.customer.orders).toBe(2);

      // Admin orders: "Shop" lists only counter bills, "Online" only app orders.
      const shopOnly = (await http.get(`${API}/orders?source=shop&limit=100`).set(auth(admin)).expect(200)).body.orders;
      expect(shopOnly.map((o: any) => o.id)).toEqual(expect.arrayContaining([billed.id, again.id]));
      expect(shopOnly.every((o: any) => o.deliveryMode === 'counter')).toBe(true);
      const online = (await http.get(`${API}/orders?source=online&limit=100`).set(auth(admin)).expect(200)).body.orders;
      expect(online.some((o: any) => o.deliveryMode === 'counter')).toBe(false);
      await http.get(`${API}/orders?source=walkin`).set(auth(admin)).expect(400);
    });

    it('sells any quantity at the shop, below the online minimum too (online keeps it)', async () => {
      const withMin = await prisma.product.findFirstOrThrow({ where: { minQty: { gt: 1 }, isActive: true, inStock: true, isCombo: false } });
      const catalog = (await http.get(`${API}/shop/catalog`).expect(200)).body.products;
      expect(catalog.every((p: any) => p.pack === 1)).toBe(true);
      for (const qty of [1, 7, 20]) {
        const order = (
          await http
            .post(`${API}/shop/bills`)
            .set(auth(admin))
            .send({ name: 'Any Qty', phone: '9876501277', items: [{ productId: withMin.id, qty }] })
            .expect(201)
        ).body.order;
        expect(order.items[0].qty).toBe(qty);
      }
      const req = await http
        .post(`${API}/shop/requests`)
        .send({ name: 'Any Qty', phone: '9876501277', items: [{ productId: withMin.id, qty: 1 }] })
        .expect(201);
      await http.post(`${API}/shop/requests/${req.body.id}/reject`).set(auth(admin)).expect(200);
      // Online still needs the minimum.
      await http.delete(`${API}/cart`).set(auth(customer)).expect(200);
      await http.post(`${API}/cart/items`).set(auth(customer)).send({ productId: withMin.id, qty: 1 }).expect(400);
    });

    it('turns down a QR order and refuses out-of-stock items', async () => {
      const catalog = (await http.get(`${API}/shop/catalog`).expect(200)).body.products;
      const p = catalog[0];
      const placed = (
        await http.post(`${API}/shop/requests`).send({ name: 'Turned Down', phone: '9876501299', items: [{ productId: p.id, qty: p.pack }] }).expect(201)
      ).body;
      await http.post(`${API}/shop/requests/${placed.id}/reject`).set(auth(admin)).expect(200);
      expect((await http.get(`${API}/shop/requests/${placed.id}/status?token=${placed.token}`).expect(200)).body.status).toBe('rejected');
      await http.post(`${API}/shop/requests/${placed.id}/reject`).set(auth(admin)).expect(404);

      await prisma.product.update({ where: { id: p.id }, data: { inStock: false } });
      try {
        const res = await http
          .post(`${API}/shop/bills`)
          .set(auth(admin))
          .send({ name: 'Someone', phone: '9876501298', items: [{ productId: p.id, qty: p.pack }] })
          .expect(400);
        expect(res.body.error.message).toContain('out of stock');
      } finally {
        await prisma.product.update({ where: { id: p.id }, data: { inStock: true } });
      }
    });
  });

  describe('report a problem & error log', () => {
    it('takes reports from anyone, and the admin lists, filters and resolves them', async () => {
      await http.post(`${API}/support/reports`).send({ kind: 'bug', message: 'x', source: 'website' }).expect(400);
      await http.post(`${API}/support/reports`).send({ kind: 'nope', message: 'Map does not load', source: 'website' }).expect(400);
      const guest = (
        await http
          .post(`${API}/support/reports`)
          .send({ kind: 'bug', message: 'Map does not load on the website', source: 'website', name: 'Visitor', phone: '9876500001', screen: '/' })
          .expect(201)
      ).body;
      expect(guest.ref).toHaveLength(8);
      const mine = (
        await http
          .post(`${API}/support/reports`)
          .set(auth(customer))
          .send({ kind: 'delivery', message: 'Driver could not find my shop', source: 'app', screen: '/orders', platform: 'android', appVersion: '1.0.0+68' })
          .expect(201)
      ).body;

      await http.get(`${API}/support/reports`).set(auth(customer)).expect(403);
      const all = (await http.get(`${API}/support/reports?status=open`).set(auth(admin)).expect(200)).body;
      expect(all.open).toBeGreaterThanOrEqual(2);
      const r = all.reports.find((x: any) => x.id === mine.id);
      expect(r).toMatchObject({ kind: 'delivery', source: 'app', status: 'open', user: { id: expect.any(String) } });
      expect(all.reports.find((x: any) => x.id === guest.id)).toMatchObject({ name: 'Visitor', user: null });

      await http.patch(`${API}/support/reports/${mine.id}`).set(auth(admin)).send({ status: 'resolved', adminNote: 'Called the customer' }).expect(200);
      const resolved = (await http.get(`${API}/support/reports?status=resolved`).set(auth(admin)).expect(200)).body.reports;
      expect(resolved.find((x: any) => x.id === mine.id)).toMatchObject({ status: 'resolved', adminNote: 'Called the customer' });
      const byUser = (await http.get(`${API}/support/reports?userId=${r.user.id}`).set(auth(admin)).expect(200)).body.reports;
      expect(byUser.every((x: any) => x.user?.id === r.user.id)).toBe(true);
    });

    it('logs app errors per user; the admin filters by user, source and text', async () => {
      await http.post(`${API}/support/errors`).send({ source: 'app', errors: [] }).expect(400);
      await http
        .post(`${API}/support/errors`)
        .set(auth(customer))
        .send({ source: 'app', platform: 'android', appVersion: '1.0.0+68', errors: [{ message: 'Null check operator used on a null value', screen: '/cart', stack: '#0 main' }] })
        .expect(200);
      await http.post(`${API}/support/errors`).send({ source: 'website', errors: [{ message: 'TypeError: map is undefined', screen: '/' }] }).expect(200);

      await http.get(`${API}/support/errors`).set(auth(driver)).expect(403);
      const users = (await http.get(`${API}/support/errors/users`).set(auth(admin)).expect(200)).body.users;
      const me = users.find((u: any) => u.id && u.count >= 1 && u.role === 'CUSTOMER');
      expect(me).toBeTruthy();
      expect(users.some((u: any) => u.id === null)).toBe(true);

      const mine = (await http.get(`${API}/support/errors?userId=${me.id}`).set(auth(admin)).expect(200)).body.errors;
      expect(mine.length).toBeGreaterThan(0);
      expect(mine.every((e: any) => e.userId === me.id)).toBe(true);
      expect(mine[0]).toMatchObject({ source: 'app', screen: '/cart', user: { id: me.id } });
      const guests = (await http.get(`${API}/support/errors?who=guest&source=website`).set(auth(admin)).expect(200)).body.errors;
      expect(guests.some((e: any) => e.message.includes('map is undefined'))).toBe(true);
      const found = (await http.get(`${API}/support/errors?q=null%20check`).set(auth(admin)).expect(200)).body.errors;
      expect(found.length).toBeGreaterThan(0);

      expect((await http.delete(`${API}/support/errors`).set(auth(admin)).expect(200)).body.deleted).toBeGreaterThan(0);
    });
  });

  describe('daily sales summary and dashboard', () => {
    it('the owner number is a setting; the summary previews, sends on WhatsApp and matches the dashboard', async () => {
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dailySummaryTo: '12345' }).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dailySummaryHour: 24 }).expect(400);
      await http.patch(`${API}/settings`).set(auth(customer)).send({ dailySummaryTo: '9860838860' }).expect(403);
      const set = (
        await http.patch(`${API}/settings`).set(auth(admin)).send({ dailySummaryTo: '9860838860, +91 98220 11122', dailySummaryHour: 21 }).expect(200)
      ).body.settings;
      expect(set).toMatchObject({ dailySummaryTo: ['9860838860', '9822011122'], dailySummaryHour: 21 });

      await http.get(`${API}/reports/daily-summary`).set(auth(customer)).expect(403);
      const preview = (await http.get(`${API}/reports/daily-summary`).set(auth(admin)).expect(200)).body;
      expect(preview.text).toContain('Daily summary');
      const dash = (await http.get(`${API}/admin/dashboard`).set(auth(admin)).expect(200)).body.stats;
      expect(preview.summary.sales).toBeCloseTo(dash.sales, 2);
      expect(dash.online.sales + dash.shop.sales).toBeCloseTo(dash.sales, 2);
      expect(dash).toMatchObject({ cashCollected: expect.any(Number), cashBy: expect.any(Array), newCustomers: expect.any(Number), qrWaiting: expect.any(Number) });

      const sent = (await http.post(`${API}/reports/daily-summary/send`).set(auth(admin)).expect(200)).body.results;
      expect(sent.map((r: any) => r.to)).toEqual(['919860838860', '919822011122']);
      const logged = await prisma.smsMessage.findFirst({ where: { event: 'dailySummary', to: '919860838860' }, orderBy: { createdAt: 'desc' } });
      expect(logged?.body).toContain('*Cash collected: Rs');

      // Empty turns it off.
      expect((await http.patch(`${API}/settings`).set(auth(admin)).send({ dailySummaryTo: '' }).expect(200)).body.settings.dailySummaryTo).toEqual([]);
      await http.post(`${API}/reports/daily-summary/send`).set(auth(admin)).expect(400);
      await http.patch(`${API}/settings`).set(auth(admin)).send({ dailySummaryHour: 22 }).expect(200);
    });
  });

  describe('account deletion', () => {
    it('is for customers only', async () => {
      await http.delete(`${API}/users/me`).set(auth(driver)).expect(403);
      await http.delete(`${API}/users/me`).set(auth(admin)).expect(403);
    });

    it('is refused while the customer has orders in progress', async () => {
      const open = await prisma.order.findFirstOrThrow({
        where: { status: { in: ['PENDING', 'CONFIRMED', 'ASSIGNED', 'OUT_FOR_DELIVERY'] }, customer: { email: { not: null } } },
        include: { customer: true },
      });
      const s = await login(open.customer.email!);
      await http.delete(`${API}/users/me`).set(auth(s)).expect(409);
    });

    it('erases personal data, ends every session and frees the Google identity', async () => {
      const s = (await http.post(`${API}/auth/google`).send({ idToken: 'valid-google-token-new-user' }).expect(200)).body;
      await prisma.order.updateMany({
        where: { customerId: s.user.id, status: { notIn: ['DELIVERED', 'CANCELLED'] } },
        data: { status: 'CANCELLED' },
      });

      await http.delete(`${API}/users/me`).set(auth(s)).expect(204);

      const gone = await prisma.user.findUniqueOrThrow({ where: { id: s.user.id } });
      expect(gone).toMatchObject({ name: 'Deleted user', email: null, phone: null, googleSub: null, isActive: false });
      expect(await prisma.address.count({ where: { userId: s.user.id } })).toBe(0);
      expect(await prisma.refreshToken.count({ where: { userId: s.user.id } })).toBe(0);
      expect(await prisma.smsMessage.count({ where: { userId: s.user.id } })).toBe(0);
      await http.get(`${API}/auth/me`).set(auth(s)).expect(401);
      await http.post(`${API}/auth/refresh`).send({ refreshToken: s.refreshToken }).expect(401);

      // Signing in with the same Google account again starts a fresh customer account.
      const again = (await googleSignUp('valid-google-token-new-user', '9300000103')).body;
      expect(again.user.id).not.toBe(s.user.id);
      expect(again.user.role).toBe('customer');
    });
  });

  describe('merging duplicate accounts', () => {
    const session = async (id: string) => {
      const u = await prisma.user.findUniqueOrThrow({ where: { id }, include: { driverProfile: true } });
      const { refreshTokenId: _, ...s } = await app.get(AuthService).startSession(u);
      return s;
    };
    const address = (userId: string) => ({
      userId,
      label: 'Shop',
      area: 'Katraj',
      line: 'Main road',
      city: 'Pune',
      pincode: '411046',
      lat: 18.45,
      lng: 73.86,
      distanceKm: 3,
      isDefault: true,
    });

    it('Google account adding a number that has its own account: merge it, keeping either name', async () => {
      const product = await prisma.product.findFirstOrThrow({ where: { isActive: true } });
      const g = await prisma.user.create({
        data: { name: 'Google Name', email: 'merge.g1@example.com', googleSub: 'google-sub-merge.g1@example.com', role: 'CUSTOMER', cart: { create: {} } },
      });
      const p = await prisma.user.create({
        data: {
          name: 'Phone Name',
          phone: '+91 97000 00001',
          phoneVerified: '919700000001',
          role: 'CUSTOMER',
          cart: { create: { items: { create: { productId: product.id, qty: 3 } } } },
        },
      });
      await prisma.address.create({ data: address(p.id) });
      await prisma.address.create({ data: address(g.id) });
      const gs = await session(g.id);
      const ps = await session(p.id);
      const otp = app.get(PhoneOtpService);
      await prisma.otpChallenge.deleteMany({ where: { phone: '919700000001' } });
      await otp.request('9700000001');

      // The code proves the number: the app sees the other account's name and can merge.
      const taken = (await http.post(`${API}/auth/phone/verify`).set(auth(gs)).send({ phone: '9700000001', code: '123456' }).expect(409)).body;
      expect(taken.error).toMatchObject({ code: 'phone_taken', details: { canMerge: true, otherName: 'Phone Name' } });
      await http.post(`${API}/auth/phone/verify`).set(auth(gs)).send({ phone: '9700000001', code: '123456', merge: 'BOTH' }).expect(400);

      const merged = (await http.post(`${API}/auth/phone/verify`).set(auth(gs)).send({ phone: '9700000001', code: '123456', merge: 'OTHER' }).expect(200)).body.user;
      expect(merged).toMatchObject({ id: g.id, name: 'Phone Name', email: 'merge.g1@example.com', phone: '+91 97000 00001', phoneVerified: true });
      // Everything moved; one default address; the other account is closed and signed out.
      const addrs = await prisma.address.findMany({ where: { userId: g.id } });
      expect(addrs).toHaveLength(2);
      expect(addrs.filter((a) => a.isDefault)).toHaveLength(1);
      const cart = await prisma.cart.findUniqueOrThrow({ where: { userId: g.id }, include: { items: true } });
      expect(cart.items).toEqual([expect.objectContaining({ productId: product.id, qty: 3 })]);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: p.id } })).toMatchObject({ isActive: false, phoneVerified: null, phone: null });
      await http.get(`${API}/auth/me`).set(auth(ps)).expect(401);
      // Signing in with that number now opens the merged account.
      await prisma.otpChallenge.deleteMany({ where: { phone: '919700000001' } });
      await otp.request('9700000001');
      const again = await otp.verify('9700000001', '123456');
      expect(again.id).toBe(g.id);
    });

    it('number account adding an email that has a Google account: confirm with Google, then merge', async () => {
      const g = await prisma.user.create({
        data: { name: 'Gmail Shop', email: 'merge.g2@example.com', googleSub: 'google-sub-merge.g2@example.com', role: 'CUSTOMER', cart: { create: {} } },
      });
      const p = await prisma.user.create({
        data: { name: 'Mobile Shop', phone: '+91 97000 00002', phoneVerified: '919700000002', role: 'CUSTOMER', cart: { create: {} } },
      });
      const ps = await session(p.id);
      const typed = (await http.patch(`${API}/users/me`).set(auth(ps)).send({ email: 'merge.g2@example.com' }).expect(409)).body;
      expect(typed.error.code).toBe('email_taken');
      expect(typed.error.details).toBeUndefined(); // no name before Google proves the email

      // A Google account with no other GD Kites account is simply linked.
      const linked = (await http.post(`${API}/auth/google/link`).set(auth(ps)).send({ idToken: 'google:someone.else@example.com' }).expect(200)).body.user;
      expect(linked.email).toBe('someone.else@example.com');
      await prisma.user.update({ where: { id: p.id }, data: { email: null, googleSub: null } });

      const ask = (await http.post(`${API}/auth/google/link`).set(auth(ps)).send({ idToken: 'google:merge.g2@example.com' }).expect(409)).body;
      expect(ask.error).toMatchObject({ code: 'email_taken', details: { canMerge: true, otherName: 'Gmail Shop' } });
      const merged = (await http.post(`${API}/auth/google/link`).set(auth(ps)).send({ idToken: 'google:merge.g2@example.com', merge: 'THIS' }).expect(200)).body.user;
      expect(merged).toMatchObject({ id: p.id, name: 'Mobile Shop', email: 'merge.g2@example.com', phoneVerified: true });
      expect((await prisma.user.findUniqueOrThrow({ where: { id: g.id } })).isActive).toBe(false);
      // Google sign-in now opens the merged account.
      const viaGoogle = (await http.post(`${API}/auth/google`).send({ idToken: 'google:merge.g2@example.com' }).expect(200)).body;
      expect(viaGoogle.user.id).toBe(p.id);
    });

    it('Google sign-up with a number that already has an account adds Google to it (no duplicate)', async () => {
      const m = await prisma.user.create({
        data: { name: 'Number First', phone: '+91 93000 00105', phoneVerified: '919300000105', role: 'CUSTOMER', cart: { create: {} } },
      });
      const before = await prisma.user.count();
      const res = (await googleSignUp('google:number.first@example.com', '9300000105')).body;
      expect(res.user).toMatchObject({ id: m.id, name: 'Number First', email: 'number.first@example.com' });
      expect(await prisma.user.count()).toBe(before);
      // A number whose account proved a different Google email is not taken over.
      const other = (await googleSignUp('google:someone.new@example.com', '9300000105', 409)).body;
      expect(other.error.code).toBe('phone_taken');
      expect(await prisma.user.count({ where: { email: 'someone.new@example.com' } })).toBe(0);
    });

    it('mobile sign-up with a Google account that already has an account adds the number to it', async () => {
      const g = await prisma.user.create({
        data: { name: 'Email First', email: 'email.first@example.com', googleSub: 'google-sub-email.first@example.com', role: 'CUSTOMER', cart: { create: {} } },
      });
      await prisma.otpChallenge.deleteMany({ where: { phone: '919300000106' } });
      await app.get(PhoneOtpService).request('9300000106');
      const res = (await http.post(`${API}/auth/otp/verify`).send({ phone: '9300000106', code: '123456', idToken: 'google:email.first@example.com' }).expect(200)).body;
      expect(res.user).toMatchObject({ id: g.id, name: 'Email First', phone: '+91 93000 00106', phoneVerified: true });
      // A code that ran out (slow Google step) says so, so the app can ask for a new one.
      await prisma.otpChallenge.updateMany({ where: { phone: '919300000106' }, data: { consumedAt: null, expiresAt: new Date(0) } });
      const late = (await http.post(`${API}/auth/otp/verify`).send({ phone: '9300000106', code: '123456' }).expect(400)).body;
      expect(late.error.code).toBe('otp_expired');
    });

    it('staff accounts are never merged', async () => {
      const g = await prisma.user.create({
        data: { name: 'G Staff Test', email: 'merge.g3@example.com', googleSub: 'google-sub-merge.g3@example.com', role: 'CUSTOMER', cart: { create: {} } },
      });
      const gs = await session(g.id);
      const otp = app.get(PhoneOtpService);
      await prisma.otpChallenge.deleteMany({ where: { phone: '919822011122' } });
      await otp.request('9822011122'); // Rahul, a driver
      const res = (await http.post(`${API}/auth/phone/verify`).set(auth(gs)).send({ phone: '9822011122', code: '123456' }).expect(409)).body;
      expect(res.error.details).toEqual({ canMerge: false, otherName: null });
      await http.post(`${API}/auth/phone/verify`).set(auth(gs)).send({ phone: '9822011122', code: '123456', merge: 'THIS' }).expect(403);
    });

    it('admin deletes a customer account; its email can sign up again', async () => {
      const u = await prisma.user.create({
        data: { name: 'Mistake Account', email: 'merge.del@example.com', googleSub: 'google-sub-merge.del@example.com', role: 'CUSTOMER', cart: { create: {} } },
      });
      const us = await session(u.id);
      await http.delete(`${API}/admin/users/${u.id}`).set(auth(customer)).expect(403);
      await http.delete(`${API}/admin/users/${driver.user.id}`).set(auth(admin)).expect(404);
      await http.delete(`${API}/admin/users/${u.id}`).set(auth(admin)).expect(204);
      expect(await prisma.user.findUniqueOrThrow({ where: { id: u.id } })).toMatchObject({ name: 'Deleted user', email: null, googleSub: null, isActive: false });
      await http.get(`${API}/auth/me`).set(auth(us)).expect(401);
      await http.delete(`${API}/admin/users/${u.id}`).set(auth(admin)).expect(404); // already deleted
      // In-process: this block already used up the per-minute limit on Google sign-in.
      await prisma.otpChallenge.deleteMany({ where: { phone: '919300000104' } });
      await app.get(PhoneOtpService).request('9300000104');
      const fresh = await app.get(AuthService).signInWithGoogle('google:merge.del@example.com', undefined, '9300000104', '123456');
      expect(fresh.user.id).not.toBe(u.id);
    });
  });
});
