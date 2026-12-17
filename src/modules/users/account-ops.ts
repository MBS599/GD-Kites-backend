import { ConflictException, ForbiddenException } from '@nestjs/common';
import type { OrderStatus, Prisma, User } from '@prisma/client';
import { normalizeIndianMobile } from '../sms/sms.service';
import type { PrismaService } from '../../prisma/prisma.service';

/** Orders that still need the customer: closing the account would strand them. */
export const OPEN_ORDER_STATUSES: OrderStatus[] = ['AWAITING_PAYMENT', 'PENDING', 'CONFIRMED', 'ASSIGNED', 'OUT_FOR_DELIVERY'];

/** Whose name the merged account keeps: the signed-in account's, or the other one's. */
export type KeepName = 'THIS' | 'OTHER';

type Tx = Prisma.TransactionClient;

/**
 * Closes a customer account: personal data cleared (so its email and mobile number can be used
 * again), sign-ins and devices removed, orders kept for the shop's reports. Used by "Delete my
 * account" and by an admin.
 */
export async function closeAccount(prisma: PrismaService, user: Pick<User, 'id' | 'role' | 'phone' | 'phoneVerified'>) {
  if (user.role !== 'CUSTOMER') {
    throw new ForbiddenException('Driver and admin accounts are closed by GD Kite Center. Please contact support.');
  }
  const open = await prisma.order.count({ where: { customerId: user.id, status: { in: OPEN_ORDER_STATUSES } } });
  if (open > 0) {
    throw new ConflictException('This account has orders in progress. Close it after they are delivered or cancelled.');
  }
  // Message log: everything sent for this account, plus anything to its own numbers.
  const numbers = [user.phone, user.phoneVerified, normalizeIndianMobile(user.phone)].filter((n): n is string => !!n);
  await prisma.$transaction([
    prisma.smsMessage.deleteMany({ where: { OR: [{ userId: user.id }, { to: { in: numbers } }] } }),
    prisma.address.deleteMany({ where: { userId: user.id } }),
    prisma.cart.deleteMany({ where: { userId: user.id } }),
    prisma.deviceToken.deleteMany({ where: { userId: user.id } }),
    prisma.refreshToken.deleteMany({ where: { userId: user.id } }),
    prisma.offerCustomer.deleteMany({ where: { userId: user.id } }),
    prisma.problemReport.deleteMany({ where: { userId: user.id } }),
    prisma.errorLog.deleteMany({ where: { userId: user.id } }),
    ...(user.phoneVerified ? [prisma.otpChallenge.deleteMany({ where: { phone: user.phoneVerified } })] : []),
    prisma.user.update({ where: { id: user.id }, data: ANONYMOUS }),
  ]);
}

const ANONYMOUS = {
  name: 'Deleted user',
  email: null,
  emailUnverified: false,
  phone: null,
  phoneVerified: null,
  businessName: null,
  photoUrl: null,
  googleSub: null,
  smsEnabled: false,
  isActive: false,
} satisfies Prisma.UserUpdateInput;

/**
 * Merges [otherId] into [keepId] (the signed-in account): its orders, addresses, cart, offers,
 * devices and message log move over; its sign-in methods (email/Google, mobile number) are
 * added to the kept account where that has none; then it is closed. Only customer accounts.
 */
export async function mergeAccounts(prisma: PrismaService, keepId: string, otherId: string, keepName: KeepName) {
  if (keepId === otherId) throw new ConflictException('These are the same account.');
  const [keep, other] = await Promise.all([
    prisma.user.findUniqueOrThrow({ where: { id: keepId } }),
    prisma.user.findUniqueOrThrow({ where: { id: otherId } }),
  ]);
  if (keep.role !== 'CUSTOMER' || other.role !== 'CUSTOMER') {
    throw new ForbiddenException('Only customer accounts can be merged. Please contact GD Kite Center.');
  }
  if (!other.isActive) throw new ForbiddenException('The other account has been deactivated. Please contact GD Kite Center.');

  return prisma.$transaction(async (tx) => {
    await moveData(tx, other.id, keep.id);
    // Free the other account's unique sign-ins first, then give them to the kept account.
    await tx.user.update({ where: { id: other.id }, data: ANONYMOUS });
    const takeEmail = !keep.email || (keep.emailUnverified && !!other.email && !other.emailUnverified);
    return tx.user.update({
      where: { id: keep.id },
      data: {
        name: keepName === 'OTHER' ? other.name : keep.name,
        ...(takeEmail && other.email ? { email: other.email, emailUnverified: other.emailUnverified } : {}),
        googleSub: keep.googleSub ?? other.googleSub,
        ...(!keep.phoneVerified && other.phoneVerified ? { phone: other.phone, phoneVerified: other.phoneVerified } : {}),
        ...(!keep.phone && !other.phoneVerified && other.phone ? { phone: other.phone } : {}),
        businessName: keep.businessName ?? other.businessName,
        photoUrl: keep.photoUrl ?? other.photoUrl,
        reviewedAt: keep.reviewedAt ?? other.reviewedAt,
        reviewAskedAt: keep.reviewAskedAt ?? other.reviewAskedAt,
        createdAt: keep.createdAt < other.createdAt ? keep.createdAt : other.createdAt,
      },
      include: { driverProfile: true },
    });
  });
}

async function moveData(tx: Tx, from: string, to: string) {
  await tx.order.updateMany({ where: { customerId: from }, data: { customerId: to } });
  // One default address: the kept account's stays the default if it has one.
  const hasDefault = await tx.address.count({ where: { userId: to, isDefault: true } });
  await tx.address.updateMany({ where: { userId: from }, data: { userId: to, ...(hasDefault ? { isDefault: false } : {}) } });

  // Cart: lines add up (same product = quantities summed).
  const fromCart = await tx.cart.findUnique({ where: { userId: from }, include: { items: true } });
  if (fromCart?.items.length) {
    const toCart = await tx.cart.upsert({ where: { userId: to }, create: { userId: to }, update: {} });
    for (const i of fromCart.items) {
      await tx.cartItem.upsert({
        where: { cartId_productId: { cartId: toCart.id, productId: i.productId } },
        create: { cartId: toCart.id, productId: i.productId, qty: i.qty },
        update: { qty: { increment: i.qty } },
      });
    }
  }
  await tx.cart.deleteMany({ where: { userId: from } });

  const offers = await tx.offerCustomer.findMany({ where: { userId: from }, select: { offerId: true } });
  if (offers.length) {
    await tx.offerCustomer.createMany({ data: offers.map((o) => ({ offerId: o.offerId, userId: to })), skipDuplicates: true });
  }
  await tx.offerCustomer.deleteMany({ where: { userId: from } });

  await tx.deviceToken.updateMany({ where: { userId: from }, data: { userId: to } });
  await tx.refreshToken.deleteMany({ where: { userId: from } });
  await tx.smsMessage.updateMany({ where: { userId: from }, data: { userId: to } });
  await tx.otpChallenge.updateMany({ where: { userId: from }, data: { userId: to } });
  await tx.problemReport.updateMany({ where: { userId: from }, data: { userId: to } });
  await tx.errorLog.updateMany({ where: { userId: from }, data: { userId: to } });
}
