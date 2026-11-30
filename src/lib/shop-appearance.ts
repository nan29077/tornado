/** 크리에이터 샵 전용 생성형 이미지. 사이트 공용 테마와 독립적으로 선택한다. */
export const SHOP_APPEARANCE_PRESETS = [
  { id: 'cloud-post', name: '구름 위 응원' },
  { id: 'star-mobile', name: '별빛 모빌' },
  { id: 'heart-ribbon', name: '하트 리본' },
  { id: 'flower-garden', name: '햇살 꽃정원' },
  { id: 'music-picnic', name: '음악 피크닉' },
  { id: 'cozy-cafe', name: '포근한 카페' },
  { id: 'gift-party', name: '선물 파티' },
  { id: 'sunset-sea', name: '노을 바다' },
  { id: 'creative-studio', name: '창작 스튜디오' },
  { id: 'moon-dream', name: '달빛 산책' },
] as const;

export type ShopAppearanceKind = 'banner' | 'margin';

export function shopAppearanceUrl(kind: ShopAppearanceKind, id: string): string {
  return `/shop-images/${kind}/${id}-v1.webp`;
}

export function isShopBannerUrl(value: string): boolean {
  return SHOP_APPEARANCE_PRESETS.some((p) => shopAppearanceUrl('banner', p.id) === value);
}

export function isShopMarginPreset(value: string): boolean {
  return SHOP_APPEARANCE_PRESETS.some((p) => `shop-${p.id}` === value);
}

export function shopMarginImageUrl(value: string): string | undefined {
  return isShopMarginPreset(value) ? shopAppearanceUrl('margin', value.slice(5)) : undefined;
}
