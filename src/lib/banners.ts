/**
 * 후원샵 기본 배너.
 * 크리에이터가 배너를 설정하지 않으면 5종 중 하나가 크리에이터별로 고정 적용된다.
 * (매 방문마다 바뀌지 않도록 크리에이터 ID 해시로 결정한다)
 */

export const DEFAULT_BANNERS = [
  '/banners/donaido-live-banner-01-v2.png',
  '/banners/donaido-live-banner-02-v2.png',
  '/banners/donaido-live-banner-03-v2.png',
  '/banners/donaido-live-banner-04-v2.png',
  '/banners/donaido-live-banner-05-v2.png',
] as const;

export function defaultBannerFor(creatorId: string): string {
  let h = 0;
  for (let i = 0; i < creatorId.length; i += 1) h = (h * 31 + creatorId.charCodeAt(i)) >>> 0;
  return DEFAULT_BANNERS[h % DEFAULT_BANNERS.length];
}

/**
 * 화면 표시용 배너 경로 (2026-12-17 12차).
 * 기본 배너 PNG(장당 530~600KB)와 같은 그림을 WebP(장당 60~150KB)로 함께 둔다.
 * 저장 값·검증 규칙(`/banners/이름.png`)은 그대로 두고 화면에 그릴 때만 WebP 로 바꾼다.
 */
const BUILTIN_BANNER_PNG = /^\/banners\/(donaido-(?:live-)?banner-0[1-5](?:-v2)?)\.png$/;
export function bannerDisplaySrc(url: string): string {
  const m = BUILTIN_BANNER_PNG.exec(url);
  return m ? `/banners/${m[1]}.webp` : url;
}
