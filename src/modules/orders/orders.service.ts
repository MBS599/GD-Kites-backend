import { pageArgs, toPage, type PageQuery } from '../../common/paging';
import { BadRequestException, ConflictException, HttpException, HttpStatus, Injectable, NotFoundException, UnprocessableEntityException } from '@nestjs/common';
import { Prisma, type OrderStatus } from '@prisma/client';
import type { AuthUser } from '../../common/auth.decorators';
import { lineTotal, unitPrice } from '../../common/pricing';
import { comboContents, comboCost, isAvailable, orderInclude, orderOut, productDisplayName, productInclude, type FullOrder, upperSnake } from '../../common/serializers';
import { deliveryChargeFor, driverFareFor, etaMinutes } from '../../domain/pricing';
import { PrismaService } from '../../prisma/prisma.service';
import { driverTariffOf } from '../../common/rates';
import { RealtimeService } from '../realtime/realtime.service';
import { SmsService } from '../sms/sms.service';
import { OtpGenerator } from '../sms/otp';
import {
  DELIVERY_OTP_DIGITS,
  DELIVERY_OTP_MAX_ATTEMPTS,
  DELIVERY_OTP_MAX_SENDS,
  DELIVERY_OTP_RESEND_MS,
} from '../deliveries/deliveries.service';

import { ServiceAreasService } from '../service-areas/service-areas.service';
import { assertTransition, moveOrder, refreshDriverAvailability } from './order-workflow';
import { checkEdit } from '../../domain/orderStateMachine';
import { discountFor } from '../offers/offers.service';
import { PaymentsService, type CheckoutSession } from '../payments/payments.service';
import { SettingsService } from '../settings/settings.controller';
import { OffersService } from '../offers/offers.service';

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeService,
    private readonly areas: ServiceAreasService,
    private readonly sms: SmsService,
    private readonly otp: OtpGenerator,
    private readonly payments: PaymentsService,
    private readonly settings: SettingsService,
    private readonly offers: OffersService,
  ) {}

  private load(id: string) {
    return this.prisma.order.findUniqueOrThrow({ where: { id }, include: orderInclude }) as Promise<FullOrder>;
  }

  private canView(user: AuthUser, o: FullOrder) {
    if (user.role === 'ADMIN') return true;
    if (user.role === 'CUSTOMER') return o.customerId === user.id;
    // Drivers only see orders currently assigned to them.
    return !!user.driverProfile && o.delivery?.driverId === user.driverProfile.id && o.delivery.status !== 'CANCELLED';
  }

  async list(user: AuthUser, statuses: string[], q?: string, paging: PageQuery = {}, filters: { serviceAreaId?: string; driverId?: string; source?: 'shop' | 'online' } = {}) {
    const { serviceAreaId, driverId, source } = filters;
    const { limit, args } = pageArgs(paging, 100);
    const scope: Prisma.OrderWhereInput =
      user.role === 'ADMIN'
        ? {}
        : user.role === 'CUSTOMER'
          ? { customerId: user.id }
          : { delivery: { driverId: user.driverProfile?.id ?? '__none__', status: { not: 'CANCELLED' } } };

    // Order numbers typed or spoken: "1042", "#1042", "GD1042", "GD 1042", "order 1042".
    const numberMatch = q?.replace(/\s+/g, '').match(/^(?:order)?#?(?:gd)?(\d+)$/i);
    const numeric = numberMatch ? Number(numberMatch[1]) : null;
    const text = (value: string) => ({ contains: value, mode: 'insensitive' as const });
    const search: Prisma.OrderWhereInput = q
      ? {
          OR: [
            { contactName: text(q) },
            { contactPhone: text(q) },
            { addrArea: text(q) },
            { addrLabel: text(q) },
            { addrLine: text(q) },
            { customer: { businessName: text(q) } },
            ...(user.role === 'ADMIN' ? [{ delivery: { driver: { user: { name: text(q) } } } }] : []),
            ...(numeric && numeric <= 2_147_483_647 ? [{ number: numeric }] : []),
          ],
        }
      : {};

    const orders = (await this.prisma.order.findMany({
      where: {
        AND: [
          scope,
          search,
          statuses.length ? { status: { in: statuses.map((s) => upperSnake(s) as OrderStatus) } } : {},
          serviceAreaId ? { serviceAreaId } : {},
          driverId ? { delivery: { driverId, status: { not: 'CANCELLED' } } } : {},
          source === 'shop' ? { deliveryMode: 'COUNTER' } : source === 'online' ? { deliveryMode: { not: 'COUNTER' } } : {},
        ],
      },
      include: orderInclude,
      orderBy: [{ placedAt: 'desc' }, { id: 'desc' }],
      ...args,
    })) as FullOrder[];
    const page = toPage(orders, limit);
    const admin = user.role === 'ADMIN';
    return { items: page.items.map((o) => orderOut(o, { driverLocation: admin })), nextCursor: page.nextCursor };
  }

  async get(user: AuthUser, id: string) {
    const o = (await this.prisma.order.findUnique({ where: { id }, include: orderInclude })) as FullOrder | null;
    if (!o || !this.canView(user, o)) throw new NotFoundException('Order not found.');
    const customerOrderCount =
      user.role === 'ADMIN' ? await this.prisma.order.count({ where: { customerId: o.customerId } }) : undefined;
    return {
      order: orderOut(o, { driverLocation: user.role === 'ADMIN' }),
      customerOrderCount,
      deliveryOtp: this.visibleOtp(user, o),
    };
  }

  /**
   * The delivery handover code, only for the order's customer (to tell the
   * driver) and admins (phone support). Never for drivers — they must get it
   * from the customer. Not part of orderOut, which is also broadcast to drivers.
   */
  private visibleOtp(user: AuthUser, o: FullOrder) {
    const d = o.delivery;
    if (!d?.otpCode || d.status !== 'IN_TRANSIT') return null;
    return user.role === 'ADMIN' || (user.role === 'CUSTOMER' && o.customerId === user.id) ? d.otpCode : null;
  }

  /**
   * Customer re-sends the delivery OTP by SMS (lost the message). Same code,
   * unless the driver was locked out by wrong guesses — then a fresh one.
   */
  async resendDeliveryOtp(customer: AuthUser, id: string) {
    const o = await this.prisma.order.findUnique({ where: { id }, include: { delivery: true } });
    if (!o || o.customerId !== customer.id) throw new NotFoundException('Order not found.');
    const d = o.delivery;
    if (!d || d.status !== 'IN_TRANSIT' || !d.otpCode) throw new ConflictException('The order is not out for delivery.');
    const wait = d.otpLastSentAt ? DELIVERY_OTP_RESEND_MS - (Date.now() - d.otpLastSentAt.getTime()) : 0;
    if (wait > 0) {
      throw new HttpException(
        { message: `Please wait ${Math.ceil(wait / 1000)} s before resending.`, code: 'too_many_requests', details: { retryAfterSec: Math.ceil(wait / 1000) } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (d.otpSentCount >= DELIVERY_OTP_MAX_SENDS) {
      throw new HttpException(
        { message: 'The OTP was already sent several times. It is also shown in your app.', code: 'too_many_requests' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    const locked = d.otpAttempts >= DELIVERY_OTP_MAX_ATTEMPTS;
    const code = locked ? this.otp.code(DELIVERY_OTP_DIGITS) : d.otpCode;
    await this.prisma.delivery.update({
      where: { id: d.id },
      data: {
        otpCode: code,
        otpAttempts: locked ? 0 : undefined,
        otpSentCount: { increment: 1 },
        otpLastSentAt: new Date(),
      },
    });
    this.sms.deliveryOtp(o, code);
    return { deliveryOtp: code, resendAfterSec: DELIVERY_OTP_RESEND_MS / 1000, newCode: locked };
  }

  /** Customer tracking view: status timeline, driver and live position. */
  async tracking(user: AuthUser, id: string) {
    const { order } = await this.get(user, id);
    const o = await this.load(id);
    const d = o.delivery && o.delivery.status !== 'CANCELLED' ? o.delivery.driver : null;
    return {
      orderId: order.id,
      code: order.code,
      status: order.status,
      history: order.history,
      driver: order.driver,
      driverLocation:
        d?.lastLat != null && d.lastLng != null
          ? { lat: d.lastLat, lng: d.lastLng, at: d.lastLocationAt?.toISOString() ?? null }
          : null,
      destination: order.address.location,
      distanceKm: order.address.distanceKm,
      etaMinutes: etaMinutes(order.address.distanceKm),
    };
  }

  /**
   * Places an order from the customer's server-side cart in one transaction:
   * checks every product is in stock and the minimum order value, snapshots
   * prices + address (product names include the size), then empties the cart.
   * [offerId]: one of the customer's offers; its discount comes off the goods (cash part).
   */
  async place(customer: AuthUser, addressId: string, offerId?: string) {
    let awaiting = false;
    // Look up the road distance before the transaction (a router call inside it could
    // outlast the transaction timeout); inside, the same lookup comes from the cache.
    const pin = await this.prisma.address.findFirst({ where: { id: addressId, userId: customer.id }, select: { lat: true, lng: true } });
    if (pin) await this.areas.resolve(pin.lat, pin.lng).catch(() => null);
    const order = await this.prisma.tx(async (tx) => {
      const address = await tx.address.findFirst({ where: { id: addressId, userId: customer.id, isDeleted: false } });
      if (!address) throw new BadRequestException('Please choose a valid delivery address.');
      // Re-check the geofence at checkout: the area may have been switched off since the address was saved.
      const coverage = await this.areas.require(address.lat, address.lng, tx);

      const cart = await tx.cart.findUnique({
        where: { userId: customer.id },
        include: { items: { include: { product: { include: productInclude } }, orderBy: { addedAt: 'asc' } } },
      });
      const lines = cart?.items ?? [];
      if (lines.length === 0) throw new BadRequestException('Your cart is empty.');

      let subtotal = new Prisma.Decimal(0);
      const itemRows: Prisma.OrderItemCreateManyOrderInput[] = [];

      for (const { product: p, qty } of lines) {
        const name = productDisplayName(p);
        if (!p.isActive) throw new BadRequestException(`${name} is no longer available. Remove it from your cart.`);
        if (!isAvailable(p)) throw new ConflictException(`${name} is out of stock right now. Remove it from your cart.`);
        if (p.minQty && qty < p.minQty) {
          throw new BadRequestException(`The minimum order for ${name} is ${p.minQty}. Change the quantity in your cart.`);
        }
        const total = lineTotal(p, qty);
        subtotal = subtotal.add(total);
        itemRows.push({
          productId: p.id,
          productName: name,
          unit: p.unit,
          qty,
          unitPrice: unitPrice(p, qty),
          lineTotal: total,
          // Combos: their own cost price, else what their items cost.
          unitCost: p.isCombo ? comboCost(p) : p.costPrice,
          contents: p.isCombo ? comboContents(p.comboItems) : null,
        });
      }

      // Minimum order value (admin setting).
      const settings = await tx.appSettings.findUnique({ where: { id: 1 }, select: { minOrderValue: true } });
      const minimum = settings?.minOrderValue ?? new Prisma.Decimal(1000);
      if (subtotal.lt(minimum)) {
        const short = minimum.sub(subtotal);
        throw new UnprocessableEntityException({
          message: `Minimum order value is ₹${minimum.toNumber().toLocaleString('en-IN')}. Add ₹${short.toNumber().toLocaleString('en-IN')} more to place this order.`,
          code: 'below_minimum_order',
          details: { minOrderValue: minimum.toNumber(), shortBy: short.toNumber() },
        });
      }

      // Customer offer: checked and worked out here, never taken from the app.
      const applied = offerId ? await this.offers.applyAtCheckout(tx, customer.id, offerId, subtotal) : null;
      const discount = applied?.discount ?? new Prisma.Decimal(0);

      // Courier drop-off: no delivery charge, only the packing charge (settings master), and
      // the whole order is paid online (no one pays the driver at the courier office).
      const courier = address.kind === 'COURIER';
      const courierSettings = courier
        ? await tx.appSettings.findUnique({ where: { id: 1 }, select: { courierEnabled: true, courierPackingCharge: true } })
        : null;
      if (courier && courierSettings && !courierSettings.courierEnabled) {
        throw new BadRequestException('Sending by courier is not available right now. Choose a delivery address.');
      }
      const packingCharge = courier ? (courierSettings?.courierPackingCharge ?? new Prisma.Decimal(200)) : new Prisma.Decimal(0);
      // Customer delivery charge: the delivery vehicle's (Tempo) rate × km, set in admin settings.
      const deliveryCharge = courier
        ? new Prisma.Decimal(0)
        : new Prisma.Decimal(deliveryChargeFor(coverage.distanceKm, await this.settings.deliveryTariff()));
      // With online payments on, the delivery charge is paid first; the order reaches the admin once paid.
      awaiting = courier ? this.payments.enabled : this.payments.requiresPayment(deliveryCharge);
      const status: OrderStatus = awaiting ? 'AWAITING_PAYMENT' : 'PENDING';
      // Paid online: GST on the delivery charge + the gateway fee (admin settings), added to the total.
      const online = awaiting && !courier ? await this.payments.onlineCharges(deliveryCharge) : { tax: 0, fee: 0 };
      const deliveryTax = new Prisma.Decimal(online.tax);
      const paymentFee = new Prisma.Decimal(online.fee);
      const created = await tx.order.create({
        data: {
          status,
          paymentDueBy: awaiting ? new Date(Date.now() + this.payments.timeoutMin * 60_000) : null,
          customerId: customer.id,
          addressId: address.id,
          serviceAreaId: coverage.area.id,
          subtotal,
          discount,
          offerId: applied?.offer.id ?? null,
          offerTitle: applied?.offer.title ?? null,
          deliveryCharge,
          deliveryTax,
          paymentFee,
          total: subtotal.sub(discount).add(deliveryCharge).add(deliveryTax).add(paymentFee).add(packingCharge),
          deliveryMode: courier ? 'COURIER' : 'LOCAL',
          packingCharge,
          courierName: courier ? address.courierName : null,
          addrLabel: address.label,
          addrArea: address.area,
          addrLine: address.line,
          addrCity: address.city,
          addrPincode: address.pincode,
          addrLat: address.lat,
          addrLng: address.lng,
          distanceKm: coverage.distanceKm,
          contactName: address.contactName ?? customer.businessName ?? customer.name,
          contactPhone: address.contactPhone ?? customer.phone ?? '',
          addrLandmark: address.landmark,
          addrInstructions: address.instructions,
          altPhone: address.alternatePhone,
          items: { createMany: { data: itemRows } },
          history: { create: { status, actorId: customer.id } },
        },
      });
      await tx.cartItem.deleteMany({ where: { cartId: cart!.id } });
      return created;
    });

    let checkout: CheckoutSession | null = null;
    if (awaiting) {
      // If Razorpay is unreachable the order still exists; the app offers "Pay now" to retry.
      checkout = await this.payments.checkout(customer, order.id).catch(() => null);
    }
    const full = await this.load(order.id);
    this.realtime.orderUpdated(full);
    if (!awaiting) this.sms.orderPlaced(full); // otherwise sent once paid
    return { order: orderOut(full), checkout };
  }

  async confirm(admin: AuthUser, id: string) {
    await this.prisma.tx(async (tx) => {
      const o = await tx.order.findUniqueOrThrow({ where: { id } });
      const to = assertTransition('confirm', o.status, admin.role);
      await moveOrder(tx, id, o.status, to, admin.id, 'by GD Kite Center');
    });
    return this.emit(id, (o) => this.sms.orderConfirmed(o));
  }

  /** Assigns (or re-assigns) a driver and fixes the fare from distance. */
  async assign(admin: AuthUser, id: string, driverId: string) {
    let previousDriver: string | null = null;
    await this.prisma.tx(async (tx) => {
      const o = await tx.order.findUniqueOrThrow({ where: { id }, include: { delivery: true, serviceArea: true } });
      const to = assertTransition('assign', o.status, admin.role);
      const driver = await tx.driverProfile.findUnique({
        where: { id: driverId },
        include: { user: true, vehicleType: true },
      });
      if (!driver || !driver.isActive || !driver.user.isActive) throw new NotFoundException('Driver not found.');
      if (driver.availability === 'OFFLINE') throw new ConflictException(`${driver.user.name} is offline.`);
      // Optional per-driver cap on open deliveries (none set = no limit).
      if (driver.maxActiveDeliveries != null) {
        const open = await tx.delivery.count({
          where: { driverId, status: { in: ['ASSIGNED', 'IN_TRANSIT'] }, NOT: { orderId: id } },
        });
        if (open >= driver.maxActiveDeliveries) {
          throw new ConflictException(
            `${driver.user.name} already has ${open} open ${open === 1 ? 'delivery' : 'deliveries'} (limit ${driver.maxActiveDeliveries}). Choose another driver or raise the limit.`,
          );
        }
      }
      if (driver.serviceAreaId && o.serviceAreaId && driver.serviceAreaId !== o.serviceAreaId) {
        throw new ConflictException(`${driver.user.name} works in a different service area.`);
      }
      if (o.delivery?.driverId === driverId && o.delivery.status === 'ASSIGNED') {
        throw new ConflictException(`${driver.user.name} is already assigned to this order.`);
      }
      previousDriver = o.delivery && o.delivery.status !== 'CANCELLED' ? o.delivery.driverId : null;
      // Fare = this driver's rate (vehicle type or custom) × distance, snapshotted on the delivery.
      const fare = new Prisma.Decimal(driverFareFor(o.distanceKm, driverTariffOf(driver).tariff));
      await tx.delivery.upsert({
        where: { orderId: id },
        create: { orderId: id, driverId, fare, status: 'ASSIGNED' },
        update: { driverId, fare, status: 'ASSIGNED', assignedAt: new Date(), startedAt: null },
      });
      await moveOrder(tx, id, o.status, to, admin.id, driver.user.name);
    });
    if (previousDriver && previousDriver !== driverId) this.realtime.orderRevoked(previousDriver, id);
    const replaced: string | null = previousDriver;
    return this.emit(id, (o) => this.sms.driverAssigned(o, replaced));
  }

  async reject(admin: AuthUser, id: string, reason: string) {
    return this.cancelInternal(admin, id, 'reject', reason);
  }

  async cancelByCustomer(customer: AuthUser, id: string) {
    const o = await this.prisma.order.findUnique({ where: { id } });
    if (!o || o.customerId !== customer.id) throw new NotFoundException('Order not found.');
    return this.cancelInternal(customer, id, 'cancel', 'Cancelled by customer');
  }

  private async cancelInternal(actor: AuthUser, id: string, action: 'reject' | 'cancel', reason: string) {
    let freed: Awaited<ReturnType<typeof refreshDriverAvailability>> | null = null;
    let revokedDriver: string | null = null;
    await this.prisma.tx(async (tx) => {
      const o = await tx.order.findUniqueOrThrow({ where: { id }, include: { delivery: true } });
      const to = assertTransition(action, o.status, actor.role);
      await moveOrder(tx, id, o.status, to, actor.id, reason, { rejectionReason: reason });
      if (o.delivery && o.delivery.status !== 'CANCELLED') {
        await tx.delivery.update({ where: { id: o.delivery.id }, data: { status: 'CANCELLED' } });
        revokedDriver = o.delivery.driverId;
        freed = await refreshDriverAvailability(tx, o.delivery.driverId);
      }
    });
    if (revokedDriver) this.realtime.orderRevoked(revokedDriver, id);
    if (freed) this.realtime.driverUpdated(freed);
    const revoked: string | null = revokedDriver;
    const refunded = await this.payments.refundPaid(id, reason);
    const told = refunded > 0 ? `${reason}. Your delivery charge of Rs ${refunded} will be refunded in 5-7 working days` : reason;
    return this.emit(id, (o) => this.sms.orderCancelled(o, told, revoked));
  }

  /**
   * Changes an order's items (quantities, removed or added products) and works the totals
   * out again. Customers: their own order, until the shop confirms it. Admins: until it is
   * out for delivery. Lines kept as they were keep their price; changed or new lines get
   * today's price and must be on sale and in stock. The delivery charge stays as it is
   * (it depends on the address only); the offer's discount is worked out again.
   */
  async editItems(actor: AuthUser, id: string, lines: { productId: string; qty: number }[]) {
    await this.prisma.tx(async (tx) => {
      const o = await tx.order.findUnique({ where: { id }, include: { items: true, offer: true } });
      if (!o || (actor.role === 'CUSTOMER' && o.customerId !== actor.id)) throw new NotFoundException('Order not found.');
      const check = checkEdit(o.status, actor.role);
      if (!check.ok) throw new ConflictException(check.reason);
      if (o.deliveryMode === 'COUNTER') throw new ConflictException('Shop bills cannot be changed here.');
      if (o.deliveryMode === 'COURIER' && o.paidOnline.gt(0)) {
        throw new ConflictException('This order is already paid in full online, so its items can no longer be changed.');
      }

      // Same product twice: one line with the quantities added up.
      const wanted = new Map<string, number>();
      for (const l of lines) wanted.set(l.productId, (wanted.get(l.productId) ?? 0) + l.qty);
      if (wanted.size === 0) throw new BadRequestException('Keep at least one item, or cancel the order instead.');

      const products = await tx.product.findMany({ where: { id: { in: [...wanted.keys()] } }, include: productInclude });
      const byId = new Map(products.map((p) => [p.id, p]));
      const before = new Map(o.items.map((i) => [i.productId, i]));

      let subtotal = new Prisma.Decimal(0);
      const itemRows: Prisma.OrderItemCreateManyInput[] = [];
      for (const [productId, qty] of wanted) {
        const old = before.get(productId);
        if (old && old.qty === qty) {
          // Unchanged line: keeps the price and name it was ordered at.
          subtotal = subtotal.add(old.lineTotal);
          itemRows.push({
            orderId: id,
            productId,
            productName: old.productName,
            unit: old.unit,
            qty,
            unitPrice: old.unitPrice,
            lineTotal: old.lineTotal,
            unitCost: old.unitCost,
            contents: old.contents,
          });
          continue;
        }
        const p = byId.get(productId);
        if (!p) throw new BadRequestException('One of the products was not found. Refresh and try again.');
        const name = productDisplayName(p);
        if (!p.isActive) throw new BadRequestException(`${name} is no longer available.`);
        if (!isAvailable(p)) throw new ConflictException(`${name} is out of stock right now.`);
        if (p.minQty && qty < p.minQty) throw new BadRequestException(`The minimum order for ${name} is ${p.minQty}.`);
        const total = lineTotal(p, qty);
        subtotal = subtotal.add(total);
        itemRows.push({
          orderId: id,
          productId,
          productName: name,
          unit: p.unit,
          qty,
          unitPrice: unitPrice(p, qty),
          lineTotal: total,
          unitCost: p.isCombo ? comboCost(p) : p.costPrice,
          contents: p.isCombo ? comboContents(p.comboItems) : null,
        });
      }

      const minimum =
        (await tx.appSettings.findUnique({ where: { id: 1 }, select: { minOrderValue: true } }))?.minOrderValue ?? new Prisma.Decimal(1000);
      if (subtotal.lt(minimum)) {
        const short = minimum.sub(subtotal);
        throw new UnprocessableEntityException({
          message: `Minimum order value is ₹${minimum.toNumber().toLocaleString('en-IN')}. Add ₹${short.toNumber().toLocaleString('en-IN')} more.`,
          code: 'below_minimum_order',
          details: { minOrderValue: minimum.toNumber(), shortBy: short.toNumber() },
        });
      }

      // The offer stays on the order; its discount follows the new goods total.
      let discount = new Prisma.Decimal(0);
      if (o.offer) {
        if (subtotal.lt(o.offer.minOrder)) {
          const short = o.offer.minOrder.sub(subtotal).toNumber().toLocaleString('en-IN');
          throw new ConflictException(`The offer "${o.offer.title}" needs ₹${short} more of goods.`);
        }
        discount = discountFor(o.offer, subtotal);
      } else if (o.discount.gt(0)) {
        // Offer deleted since: keep the rupees it took off, never more than the goods.
        discount = o.discount.gt(subtotal) ? subtotal : o.discount;
      }
      const total = subtotal.sub(discount).add(o.deliveryCharge).add(o.deliveryTax).add(o.paymentFee).add(o.packingCharge);

      // Only if nobody moved the order meanwhile (e.g. the driver just left).
      const res = await tx.order.updateMany({ where: { id, status: o.status }, data: { subtotal, discount, total } });
      if (res.count === 0) throw new ConflictException('This order was just updated by someone else. Refresh and try again.');
      await tx.orderItem.deleteMany({ where: { orderId: id } });
      await tx.orderItem.createMany({ data: itemRows });
      await tx.orderStatusHistory.create({
        data: {
          orderId: id,
          status: o.status,
          actorId: actor.id,
          note: actor.role === 'ADMIN' ? 'Items changed by GD Kite Center' : 'Items changed by customer',
        },
      });
    });
    return this.emit(id);
  }

  private async emit(id: string, notify?: (o: FullOrder) => void) {
    const full = await this.load(id);
    this.realtime.orderUpdated(full);
    notify?.(full);
    return orderOut(full);
  }
}
