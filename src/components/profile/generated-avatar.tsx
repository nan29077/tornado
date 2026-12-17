import * as React from 'react';
import { cx } from '@/components/ui';

/**
 * 가입 시 생성되는 무작위 ULID를 50종 캐릭터 중 하나에 안정적으로 매핑한다.
 * 별도 개인정보나 외부 이미지 URL 없이도 같은 계정은 항상 같은 캐릭터를 본다.
 */
export function avatarIndexFromSeed(seed: string) {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash >>> 0) % 50;
}

export function normalizeAvatarIndex(index: number | null | undefined, seed: string) {
  return typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < 50
    ? index
    : avatarIndexFromSeed(seed || 'donaido');
}

/**
 * 화면 표시용 가벼운 캐릭터 이미지 (2026-12-17 12차).
 * 원본(512px PNG, 장당 약 130KB)은 그대로 두고, 화면에는 320px WebP(장당 약 11KB)를 쓴다.
 * 캐릭터는 화면에서 최대 64px 안팎으로 보여서, 3배 밀도 화면에서도 320px 이면 선명하다.
 * 저장된 값(avatarUrl)이 원본 경로여도 표시할 때만 바꾸므로 DB 는 손대지 않는다.
 */
const CHARACTER_PNG = /^\/avatars\/donaido-v2\/(avatar-\d{2})\.png$/;
export function characterDisplaySrc(url: string): string {
  const m = CHARACTER_PNG.exec(url);
  return m ? `/avatars/donaido-v2/sm/${m[1]}.webp` : url;
}

export function GeneratedAvatar({
  seed,
  avatarIndex,
  name,
  className,
}: {
  seed: string;
  avatarIndex?: number | null;
  name?: string | null;
  className?: string;
}) {
  const index = normalizeAvatarIndex(avatarIndex, seed);
  const avatarSrc = `/avatars/donaido-v2/sm/avatar-${String(index + 1).padStart(2, '0')}.webp`;

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={avatarSrc}
      alt={`${name || '사용자'} 프로필 캐릭터`}
      className={cx(
        'inline-block shrink-0 rounded-full bg-brand-50 object-contain shadow-[0_5px_14px_rgba(23,22,26,0.15)] ring-2 ring-white',
        className,
      )}
      data-avatar-index={index}
    />
  );
}

const CHARACTER_SHEETS = ['/avatars-donaido-a-v1.png', '/avatars-donaido-b-v1.png'];

/**
 * 앱 전역 프로필 표시 컴포넌트.
 * 직접 등록한 개별 이미지는 우선 사용하고, 과거 테스트 데이터처럼 캐릭터
 * 스프라이트 전체가 avatarUrl에 저장된 경우에는 계정별 생성 캐릭터로 복구한다.
 */
export function ProfileAvatar({
  seed,
  avatarIndex,
  name,
  imageUrl,
  className,
}: {
  seed: string;
  avatarIndex?: number | null;
  name?: string | null;
  imageUrl?: string | null;
  className?: string;
}) {
  const isCharacterSheet = CHARACTER_SHEETS.some((sheet) => imageUrl?.endsWith(sheet));

  if (imageUrl && !isCharacterSheet) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        src={characterDisplaySrc(imageUrl)}
        alt={`${name || '사용자'} 프로필`}
        className={cx(
          'inline-block shrink-0 rounded-full bg-brand-50 object-cover shadow-[0_5px_14px_rgba(23,22,26,0.15)] ring-2 ring-white',
          className,
        )}
      />
    );
  }

  return <GeneratedAvatar seed={seed} avatarIndex={avatarIndex} name={name} className={className} />;
}
