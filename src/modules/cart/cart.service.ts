import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lineTotal, unitPrice } from '../../common/pricing';
import { isAvailable, productDisplayName, productInclude, productOut } from '../../common/serializers';
import { PrismaService } from '../../prisma/prisma.service';

const cartInclude = { items: { include: { product: { include: productInclude } }, orderBy: { addedAt: 'asc' } } } as const;
type CartWithItems = Prisma.CartGetPayload<{ include: typeof cartInclude }>;

@Injectable()
export class CartService {
  constructor(private readonly prisma: PrismaService) {}

  /** The cart changed: the reminder push waits for the new delay again. */
  private touched(cartId: string) {
    return this.prisma.cart.update({ where: { id: cartId }, data: { remindedAt: null } });
  }

  private async cartFor(userId: string): Promise<CartWithItems> {
    return this.prisma.cart.upsert({
      where: { userId },
      create: { userId },
      update: {},
      include: cartInclude,
    });
  }

  /** Current prices are always recomputed from the catalogue — nothing is trusted from the client. */
  private view(cart: CartWithItems) {
    const items = cart.items
      .filter((i) => i.product.isActive)
      .map((i) => ({
        product: productOut(i.product),
        qty: i.qty,
        unitPrice: unitPrice(i.product, i.qty).toNumber(),
        lineTotal: lineTotal(i.product, i.qty).toNumber(),
        outOfStock: !isAvailable(i.product),
      }));
    const subtotal = items.reduce((s, i) => s + i.lineTotal, 0);
    return {
      cart: {
        items,
        itemCount: items.length,
        subtotal,
        isValid: items.length > 0 && items.every((i) => !i.outOfStock),
      },
    };
  }

  async get(userId: string) {
    return this.view(await this.cartFor(userId));
  }

  /** Quantities are free (the minimum order value covers small carts); the product must be in stock. */
  private async validQty(productId: string, qty: number) {
    const p = await this.prisma.product.findFirst({ where: { id: productId, isActive: true }, include: productInclude });
    if (!p) throw new NotFoundException('Product not found.');
    if (!isAvailable(p)) throw new BadRequestException(`${p.name} is out of stock right now.`);
    if (qty < 1) throw new BadRequestException('Quantity must be at least 1.');
    if (p.minQty && qty < p.minQty) {
      throw new BadRequestException(`The minimum order for ${productDisplayName(p)} is ${p.minQty} ${p.unit === 'piece' ? 'pieces' : `${p.unit}s`}.`);
    }
  }

  /** Adds [qty] to the existing line (or creates it). */
  async add(userId: string, productId: string, qty: number) {
    const cart = await this.cartFor(userId);
    const current = cart.items.find((i) => i.productId === productId)?.qty ?? 0;
    await this.validQty(productId, current + qty);
    await this.prisma.cartItem.upsert({
      where: { cartId_productId: { cartId: cart.id, productId } },
      create: { cartId: cart.id, productId, qty },
      update: { qty: { increment: qty } },
    });
    await this.touched(cart.id);
    return this.get(userId);
  }

  /** Sets the line quantity exactly. */
  async set(userId: string, productId: string, qty: number) {
    const cart = await this.cartFor(userId);
    await this.validQty(productId, qty);
    await this.prisma.cartItem.upsert({
      where: { cartId_productId: { cartId: cart.id, productId } },
      create: { cartId: cart.id, productId, qty },
      update: { qty },
    });
    await this.touched(cart.id);
    return this.get(userId);
  }

  async remove(userId: string, productId: string) {
    const cart = await this.cartFor(userId);
    await this.prisma.cartItem.deleteMany({ where: { cartId: cart.id, productId } });
    return this.get(userId);
  }

  async clear(userId: string) {
    const cart = await this.cartFor(userId);
    await this.prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
    return this.get(userId);
  }
}
