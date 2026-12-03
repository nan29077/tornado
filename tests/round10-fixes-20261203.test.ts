import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { resetDb, seedBasics, type Fixture } from './helpers';
import { selectResetKey } from '@/components/ui';
import { findTakenChannel } from '@/server/services/creator-application';
import { WITHDRAWN_APPLICATION_REASON } from '@/server/services/member-withdraw';
import { parseProductForm, saveProduct, getShopProduct } from '@/server/services/shop/catalog';
import { addToCart, listCart, placeOrder } from '@/server/services/shop/orders';

/**
 * 2026-12-03 10차 전체 점검 수정 회귀 테스트
 *  - P2-1 저장 후 드롭다운이 이전 값으로 보이던 문제 (키 규칙)
 *  - P2-2 크리에이터 신청 중 탈퇴하면 신청 · 채널 주소가 남던 문제
 *  - P2-3 정지된 크리에이터 샵 상품이 장바구니에서 계속 결제되던 문제
 */

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next/navigation')>();
  return {
    ...actual,
    redirect: vi.fn((to: string) => {
      throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${to}` });
    }),
  };
});
const session = vi.hoisted(() => ({ user: null as null | Record<string, unknown> }));
vi.mock('@/server/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/auth')>();
  return {
    ...actual,
    requireAdmin: vi.fn(async () => ({ id: 'admin-r10', email: null, name: '운영', role: 'ADMIN', avatarIndex: 0, adminPermission: 'SUPER_ADMIN' })),
    writeAudit: vi.fn(async () => undefined),
    getSessionUser: vi.fn(async () => session.user),
    destroySession: vi.fn(async () => undefined),
  };
});

const { updateCreatorStatus } = await import('@/app/actions/admin/accounts');
const { withdrawAccount } = await import('@/app/actions/donor');

const ADDR = { recipient: '홍길동', phone: '010-1234-5678', zipcode: '06236', address1: '서울특별시 강남구 테헤란로 123', address2: '101동 202호' };
let fx: Fixture;

beforeEach(async () => {
  await resetDb();
  fx = await seedBasics();
  session.user = null;
});

// --------------------------------------------------------------------------- P2-1

describe('[P2-1] 저장 후 드롭다운 다시 그리기 키', () => {
  it('저장된 값(defaultValue)이 바뀌면 키가 바뀌고, 같으면 그대로다', () => {
    expect(selectResetKey({ defaultValue: 'VIDEO' })).toBe(selectResetKey({ defaultValue: 'VIDEO' }));
    expect(selectResetKey({ defaultValue: 'VIDEO' })).not.toBe(selectResetKey({ defaultValue: 'SHOP' }));
    expect(selectResetKey({ defaultValue: '' })).not.toBe(selectResetKey({ defaultValue: 'news' }));
    expect(selectResetKey({ defaultValue: 4 })).not.toBe(selectResetKey({ defaultValue: 5 }));
  });

  it('value 로 제어하는 select 와 기본값이 없는 select 는 키를 붙이지 않는다 (다시 그리지 않음)', () => {
    expect(selectResetKey({ value: 'A', defaultValue: 'B' })).toBeUndefined();
    expect(selectResetKey({})).toBeUndefined();
  });
});

// --------------------------------------------------------------------------- P2-2

describe('[P2-2] 크리에이터 신청 중 회원 탈퇴', () => {
  async function applicant(status: 'PENDING' | 'REJECTED' = 'PENDING') {
    const tag = newId().slice(-6).toLowerCase();
    const user = await prisma.user.create({ data: { id: newId(), email: `ap-${newId()}@test.kr`, name: '신청자', role: 'DONOR' } });
    const creator = await prisma.creatorProfile.create({
      data: { id: newId(), userId: user.id, code: `TOR-${newId().slice(-4)}`, displayName: '신청채널', status, appliedVia: 'NEW' },
    });
    const urlKey = `youtube.com/@r10${tag}`;
    await prisma.creatorChannel.create({
      data: { id: newId(), creatorId: creator.id, platform: 'YOUTUBE', url: `https://www.${urlKey}`, urlKey, isPrimary: true },
    });
    return { user, creator, urlKey };
  }

  async function withdraw(user: { id: string }) {
    session.user = { id: user.id, role: 'DONOR', email: null, name: '신청자', avatarIndex: 0 };
    const fd = new FormData();
    fd.set('confirm', '탈퇴합니다');
    try {
      return await withdrawAccount({ ok: false }, fd);
    } catch (e) {
      if (String((e as { digest?: string }).digest ?? '').startsWith('NEXT_REDIRECT')) return { ok: true };
      throw e;
    }
  }

  for (const status of ['PENDING', 'REJECTED'] as const) {
    it(`${status} 신청자가 탈퇴하면 채널 주소가 풀리고 신청은 사유와 함께 반려로 닫힌다`, async () => {
      const a = await applicant(status);
      const r = await withdraw(a.user);
      expect(r.ok, (r as { message?: string }).message).toBe(true);

      expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).status).toBe('WITHDRAWN');
      const profile = await prisma.creatorProfile.findUniqueOrThrow({ where: { id: a.creator.id } });
      expect(profile.status).toBe('REJECTED');
      expect(profile.rejectReason).toBe(WITHDRAWN_APPLICATION_REASON);
      expect(await prisma.creatorChannel.count({ where: { creatorId: a.creator.id } })).toBe(0);
      // 같은 채널로 새로 신청할 수 있다
      const taken = await prisma.$transaction((tx) => findTakenChannel(tx, [{ urlKey: a.urlKey } as never], null));
      expect(taken).toBeNull();
    });
  }

  it('신청이 없는 일반회원 탈퇴는 그대로 동작한다', async () => {
    const user = await prisma.user.create({ data: { id: newId(), email: `n-${newId()}@test.kr`, name: '회원', role: 'DONOR' } });
    const r = await withdraw(user);
    expect(r.ok).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).status).toBe('WITHDRAWN');
  });

  it('탈퇴 · 정지 계정의 신청은 승인할 수 없다 (MO 번호도 발급되지 않는다)', async () => {
    for (const userStatus of ['WITHDRAWN', 'SUSPENDED'] as const) {
      const a = await applicant('PENDING');
      await prisma.user.update({ where: { id: a.user.id }, data: { status: userStatus } });
      const fd = new FormData();
      fd.set('creatorId', a.creator.id);
      fd.set('status', 'APPROVED');
      const r = await updateCreatorStatus({ ok: false }, fd);
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(userStatus === 'WITHDRAWN' ? /탈퇴한 회원/ : /정지된 회원/);
      expect((await prisma.creatorProfile.findUniqueOrThrow({ where: { id: a.creator.id } })).status).toBe('PENDING');
      expect(await prisma.creatorMoNumber.count({ where: { creatorId: a.creator.id } })).toBe(0);
    }
  });

  it('활동 중인 계정의 승인과 반려는 그대로 동작한다', async () => {
    const a = await applicant('PENDING');
    const fd = new FormData();
    fd.set('creatorId', a.creator.id);
    fd.set('status', 'APPROVED');
    const r = await updateCreatorStatus({ ok: false }, fd);
    expect(r.ok, r.message).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: a.user.id } })).role).toBe('CREATOR');

    // 탈퇴 계정이라도 반려는 할 수 있다 (목록 정리용)
    const b = await applicant('PENDING');
    await prisma.user.update({ where: { id: b.user.id }, data: { status: 'WITHDRAWN' } });
    const fd2 = new FormData();
    fd2.set('creatorId', b.creator.id);
    fd2.set('status', 'REJECTED');
    fd2.set('reason', '회원 탈퇴');
    expect((await updateCreatorStatus({ ok: false }, fd2)).ok).toBe(true);
  });
});

// --------------------------------------------------------------------------- P2-3

describe('[P2-3] 정지 · 탈퇴한 크리에이터 샵의 상품', () => {
  async function member() {
    const u = await prisma.user.create({ data: { id: newId(), email: `m-${newId()}@test.kr`, name: '팬', role: 'DONOR' } });
    return { id: u.id, name: u.name };
  }
  async function adminProduct(shops: string[]) {
    const fd = new FormData();
    fd.set('name', `상품${newId().slice(-4)}`);
    fd.set('price', '10000');
    fd.set('shippingFee', '3000');
    fd.set('referralRate', '5');
    fd.set('status', 'ON_SALE');
    fd.set('variants', '단일 | 0 | 5');
    const id = await saveProduct(parseProductForm(fd, { forAdmin: true }), { type: 'ADMIN' });
    for (const s of shops) await prisma.creatorProduct.create({ data: { id: newId(), creatorId: s, productId: id } });
    const v = await prisma.productVariant.findFirstOrThrow({ where: { productId: id } });
    return { id, variantId: v.id };
  }
  async function directProduct(creatorId: string) {
    await prisma.creatorProfile.update({
      where: { id: creatorId },
      data: { sellerBizName: '상호', sellerBizNo: '123-45-67890', sellerCsPhone: '02-123-4567', sellerReturnAddress: '서울시 반품로 1' },
    });
    const fd = new FormData();
    fd.set('name', '내 굿즈');
    fd.set('price', '15000');
    fd.set('shippingFee', '0');
    fd.set('status', 'ON_SALE');
    fd.set('stock', '10');
    const id = await saveProduct(parseProductForm(fd, { forAdmin: false }), { type: 'CREATOR', creatorId });
    await prisma.product.update({ where: { id }, data: { reviewStatus: 'APPROVED' } });
    const v = await prisma.productVariant.findFirstOrThrow({ where: { productId: id } });
    return { id, variantId: v.id };
  }

  for (const close of ['SUSPENDED', 'REJECTED', 'PENDING', 'USER_WITHDRAWN'] as const) {
    it(`${close}: 담아 둔 상품은 구매 불가로 보이고 결제 · 새로 담기가 막힌다`, async () => {
      const d = await directProduct(fx.creatorId);
      const a = await adminProduct([fx.creatorId]);
      const u = await member();
      await addToCart(u.id, fx.creatorId, d.id, d.variantId, 1);
      await addToCart(u.id, fx.creatorId, a.id, a.variantId, 1);

      if (close === 'USER_WITHDRAWN') await prisma.user.update({ where: { id: fx.creatorUserId }, data: { status: 'WITHDRAWN' } });
      else await prisma.creatorProfile.update({ where: { id: fx.creatorId }, data: { status: close } });

      expect(await getShopProduct(fx.creatorId, a.id)).toBeNull();
      await expect(addToCart(u.id, fx.creatorId, a.id, a.variantId, 1)).rejects.toThrow(/판매하지 않는 상품/);

      const cart = await listCart(u.id);
      expect(cart).toHaveLength(2);
      expect(cart.every((c) => c.sellable === false && c.shopOpen === false)).toBe(true);

      const r = await placeOrder(u, { cartItemIds: cart.map((c) => c.id), address: ADDR });
      expect(r.ok).toBe(false);
      expect(await prisma.shopOrder.count({ where: { userId: u.id } })).toBe(0);
      expect(await prisma.referralCommission.count()).toBe(0);
    });
  }

  it('같은 상품을 다른 (열린) 샵에서 담은 것은 그대로 주문된다 · 다시 승인하면 원래 샵도 열린다', async () => {
    const other = await prisma.creatorProfile.create({
      data: {
        id: newId(),
        userId: (await prisma.user.create({ data: { id: newId(), email: `o-${newId()}@test.kr`, name: '다른', role: 'CREATOR' } })).id,
        code: `TOR-${newId().slice(-4)}`,
        displayName: '다른샵',
        status: 'APPROVED',
      },
    });
    const a = await adminProduct([fx.creatorId, other.id]);
    const u = await member();
    await addToCart(u.id, fx.creatorId, a.id, a.variantId, 1);
    await addToCart(u.id, other.id, a.id, a.variantId, 1);
    await prisma.creatorProfile.update({ where: { id: fx.creatorId }, data: { status: 'SUSPENDED' } });

    const cart = await listCart(u.id);
    const open = cart.filter((c) => c.sellable);
    expect(open).toHaveLength(1);
    expect(open[0].shopCreatorId).toBe(other.id);
    const r = await placeOrder(u, { cartItemIds: open.map((c) => c.id), address: ADDR });
    expect(r.ok, r.message).toBe(true);
    // 정지된 샵 쪽 장바구니 항목은 남는다
    expect(await prisma.cartItem.count({ where: { userId: u.id, shopCreatorId: fx.creatorId } })).toBe(1);

    await prisma.creatorProfile.update({ where: { id: fx.creatorId }, data: { status: 'APPROVED' } });
    expect(await getShopProduct(fx.creatorId, a.id)).not.toBeNull();
    expect((await listCart(u.id)).find((c) => c.shopCreatorId === fx.creatorId)?.sellable).toBe(true);
  });
});
