import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 2026-12-17 12차 점검 — 수정 회귀 테스트.
 * P2-1 팬 귀속(본인 · 관리자 제외, 화면 방문만으로 귀속하지 않음), P2-4 가벼운 이미지 경로,
 * P3-8 가입 동의 항목별 확인.
 */

vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;${to}` });
  },
}));

import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { resetDb, seedBasics, type Fixture } from './helpers';
import {
  attributeFanByCreatorCode,
  attributeFanFromReturnPath,
  attributeFanToCreator,
} from '@/server/services/creator-fans';
import { signupDonor } from '@/app/actions/auth';
import { bannerDisplaySrc, DEFAULT_BANNERS } from '@/lib/banners';
import { characterDisplaySrc } from '@/components/profile/generated-avatar';

let fx: Fixture;

beforeEach(async () => {
  await resetDb();
  fx = await seedBasics();
});

async function makeUser(role: 'DONOR' | 'CREATOR' | 'ADMIN') {
  return prisma.user.create({ data: { id: newId(), name: role, role, email: `${newId()}@test.kr` }, select: { id: true } });
}

async function fanState(userId: string) {
  const [account, user] = await Promise.all([
    prisma.creatorFanAccount.count({ where: { userId, creatorId: fx.creatorId } }),
    prisma.user.findUnique({ where: { id: userId }, select: { signupCreatorId: true } }),
  ]);
  return { account, signup: user?.signupCreatorId ?? null };
}

describe('P2-1 팬 귀속은 일반회원만', () => {
  it('일반회원은 귀속된다 (유입 크리에이터 + 팬 소속)', async () => {
    const u = await makeUser('DONOR');
    await attributeFanByCreatorCode(u.id, fx.creatorCode);
    expect(await fanState(u.id)).toEqual({ account: 1, signup: fx.creatorId });
  });

  it('크리에이터 본인은 자기 팬이 되지 않는다', async () => {
    await attributeFanToCreator(fx.creatorUserId, fx.creatorId);
    expect(await fanState(fx.creatorUserId)).toEqual({ account: 0, signup: null });
  });

  it('관리자 · 다른 크리에이터는 귀속되지 않는다', async () => {
    for (const role of ['ADMIN', 'CREATOR'] as const) {
      const u = await makeUser(role);
      await attributeFanByCreatorCode(u.id, fx.creatorCode);
      expect(await fanState(u.id)).toEqual({ account: 0, signup: null });
    }
  });

  it('같은 팬을 여러 번 귀속해도 오류 없이 한 번만 남는다', async () => {
    const u = await makeUser('DONOR');
    const spy = vi.spyOn(console, 'error');
    for (let i = 0; i < 3; i += 1) await attributeFanToCreator(u.id, fx.creatorId);
    expect(await prisma.creatorFanAccount.count({ where: { userId: u.id } })).toBe(1);
    expect(spy.mock.calls.some((c) => String(c[0]).includes('Unique constraint'))).toBe(false);
    spy.mockRestore();
  });

  it('로그인 · 가입 뒤 돌아갈 주소가 샵이면 그 샵에 귀속한다', async () => {
    const u = await makeUser('DONOR');
    await attributeFanFromReturnPath(u.id, '/vote');
    expect((await fanState(u.id)).account).toBe(0);
    await attributeFanFromReturnPath(u.id, `/c/${fx.creatorCode}/messages?x=1`);
    expect((await fanState(u.id)).account).toBe(1);
  });

  it('샵 화면 셸은 더 이상 방문만으로 귀속하지 않는다', () => {
    const shell = fs.readFileSync(path.resolve('src/components/public/creator-donate-shell.tsx'), 'utf8');
    expect(shell).not.toMatch(/attributeFan/);
  });
});

describe('P3-8 가입 동의는 항목별로 확인한다', () => {
  const base = { email: 'consent@test.local', name: '동의회원', password: 'password123', passwordConfirm: 'password123' };
  const form = (extra: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ ...base, ...extra })) f.set(k, v);
    return f;
  };

  it.each([
    [{ agreePrivacy: 'on', agreeAge: 'on' }, '이용약관'],
    [{ agreeTerms: 'on', agreeAge: 'on' }, '개인정보 수집·이용'],
    [{ agreeTerms: 'on', agreePrivacy: 'on' }, '만 19세'],
  ])('빠진 동의가 있으면 가입되지 않는다 (%o)', async (extra, message) => {
    const r = await signupDonor({ ok: false }, form(extra));
    expect(r.ok).toBe(false);
    expect(r.message).toContain(message);
    expect(await prisma.user.count({ where: { email: base.email } })).toBe(0);
  });

  it('세 항목에 모두 동의하면 가입된다', async () => {
    await expect(signupDonor({ ok: false }, form({ agreeTerms: 'on', agreePrivacy: 'on', agreeAge: 'on' }))).rejects.toThrow('NEXT_REDIRECT');
    expect(await prisma.user.count({ where: { email: base.email } })).toBe(1);
  });
});

describe('P2-4 화면용 가벼운 이미지', () => {
  it('기본 배너는 같은 이름의 WebP 로 그린다 (파일이 실제로 있다)', () => {
    for (const b of DEFAULT_BANNERS) {
      const shown = bannerDisplaySrc(b);
      expect(shown).toBe(b.replace(/\.png$/, '.webp'));
      expect(fs.existsSync(path.resolve('public' + shown))).toBe(true);
    }
    expect(bannerDisplaySrc('/uploads/my-banner.png')).toBe('/uploads/my-banner.png');
  });

  it('캐릭터 50종은 320px WebP 사본이 있고, 원본 경로를 그 사본으로 바꾼다', () => {
    for (let i = 1; i <= 50; i += 1) {
      const n = String(i).padStart(2, '0');
      const shown = characterDisplaySrc(`/avatars/donaido-v2/avatar-${n}.png`);
      expect(shown).toBe(`/avatars/donaido-v2/sm/avatar-${n}.webp`);
      expect(fs.existsSync(path.resolve('public' + shown))).toBe(true);
    }
    expect(characterDisplaySrc('/uploads/me.png')).toBe('/uploads/me.png');
  });
});
