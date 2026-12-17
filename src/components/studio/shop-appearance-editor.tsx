'use client';

import * as React from 'react';
import { saveShopAppearanceAction } from '@/app/actions/studio-shop';
import type { StudioActionState } from '@/app/actions/studio';
import { SHOP_APPEARANCE_PRESETS, isShopBannerUrl, isShopMarginPreset, shopAppearanceUrl, shopMarginImageUrl, type ShopAppearanceKind } from '@/lib/shop-appearance';
import { isSiteImageSelection, siteImageUrl, siteMarginPanelUrl } from '@/lib/site-images';
import { ImageUploadField } from './image-upload-field';
import { cx } from '@/components/ui';
import { bannerDisplaySrc } from '@/lib/banners';

function marginPreview(value: string): string {
  return shopMarginImageUrl(value) ?? siteImageUrl('margin', value) ?? siteMarginPanelUrl(value, 'left');
}

/** 배너와 여백을 독립적으로 선택하고, 파일 업로드가 끝난 뒤에만 저장한다. */
export function ShopAppearanceEditor({ banner, margin, defaultBanner, defaultMargin, creatorName }: {
  banner: string;
  margin: string;
  defaultBanner: string;
  defaultMargin: string;
  creatorName: string;
}) {
  const [bannerValue, setBannerValue] = React.useState(banner);
  const [marginValue, setMarginValue] = React.useState(margin);
  const [bannerBusy, setBannerBusy] = React.useState(false);
  const [marginBusy, setMarginBusy] = React.useState(false);
  const [state, formAction, pending] = React.useActionState(saveShopAppearanceAction, { ok: false } as StudioActionState);
  const previewBanner = bannerValue || defaultBanner;
  const previewMargin = !marginValue ? marginPreview(defaultMargin)
    : isShopMarginPreset(marginValue) ? marginPreview(marginValue)
    : marginValue.startsWith('/') || marginValue.startsWith('https://') ? marginValue : marginPreview(marginValue);

  return (
    <form action={formAction} className="space-y-6">
      <fieldset disabled={pending} className="min-w-0 space-y-6">
        <AppearancePicker kind="banner" value={bannerValue} onChange={setBannerValue} onBusyChange={setBannerBusy} defaultImage={defaultBanner} />
        <AppearancePicker kind="margin" value={marginValue} onChange={setMarginValue} onBusyChange={setMarginBusy} defaultImage={marginPreview(defaultMargin)} />

        <div>
          <p className="mb-2 text-[13px] font-bold text-ink-900">적용 미리보기</p>
          <div className="relative overflow-hidden rounded-2xl border border-warm-300 bg-warm-100 px-[15%] py-5" style={{ backgroundImage: `url("${previewMargin}")`, backgroundSize: 'cover', backgroundPosition: 'center' }}>
            <div className="overflow-hidden rounded-xl border border-white bg-white shadow-card">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={bannerDisplaySrc(previewBanner)} alt="선택한 샵 배너 미리보기" className="aspect-[3/1] w-full object-cover" />
              <div className="space-y-2 p-4">
                <p className="text-[13px] font-extrabold text-ink-900">{creatorName}님의 샵</p>
                <p className="text-[11px] text-ink-500">영상 · 쇼핑 · 후원하기</p>
                <div className="h-10 rounded-lg bg-warm-100" />
              </div>
            </div>
          </div>
          <p className="mt-2 text-[12px] leading-relaxed text-ink-500">실제 화면 크기에 따라 이미지 일부가 잘릴 수 있어요. 여백 이미지는 PC 화면의 양옆에 표시됩니다.</p>
        </div>
      </fieldset>
      <input type="hidden" name="shopBanner" value={bannerValue} />
      <input type="hidden" name="shopMargin" value={marginValue} />
      {state.message ? <p role={state.ok ? 'status' : 'alert'} className={cx('rounded-xl px-3 py-2 text-[13px]', state.ok ? 'bg-brand-50 text-brand-800' : 'bg-danger-50 text-danger-600')}>{state.message}</p> : null}
      <button type="submit" disabled={pending || bannerBusy || marginBusy} className="min-h-11 rounded-xl bg-brand-400 px-5 py-2.5 text-[14px] font-extrabold text-ink-900 transition hover:bg-brand-500 disabled:cursor-wait disabled:opacity-50">
        {bannerBusy || marginBusy ? '이미지 업로드 중…' : pending ? '저장 중…' : '배너·여백 이미지 저장'}
      </button>
    </form>
  );
}

function AppearancePicker({ kind, value, onChange, onBusyChange, defaultImage }: {
  kind: ShopAppearanceKind;
  value: string;
  onChange: (value: string) => void;
  onBusyChange: (busy: boolean) => void;
  defaultImage: string;
}) {
  const title = kind === 'banner' ? '상단 배너' : 'PC 여백 이미지';
  const presetValue = (id: string) => kind === 'banner' ? shopAppearanceUrl(kind, id) : `shop-${id}`;
  const isPreset = kind === 'banner' ? isShopBannerUrl(value) : isShopMarginPreset(value);
  // 이전에 선택했던 공용 테마·배너도 지우지 않고 유지할 수 있게 한다.
  const [legacyMargin] = React.useState(kind === 'margin' && value && isSiteImageSelection('margin', value) ? value : '');
  const [custom, setCustom] = React.useState(value && !isPreset && !legacyMargin ? value : '');
  const [customMode, setCustomMode] = React.useState(Boolean(value) && !isPreset && !legacyMargin);
  const choose = (next: string) => { setCustomMode(false); onChange(next); };

  return (
    <fieldset className="min-w-0">
      <legend className="text-[15px] font-extrabold text-ink-900">{title}</legend>
      <p className="mt-1 mb-3 text-[12px] text-ink-500">도네이도 캐릭터가 담긴 이미지 10종 중 선택하거나 직접 등록하세요.</p>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 xl:grid-cols-4">
        {[{ id: '', name: '사이트 기본값', image: defaultImage }, ...SHOP_APPEARANCE_PRESETS.map((p) => ({ id: presetValue(p.id), name: p.name, image: shopAppearanceUrl(kind, p.id) })), ...(legacyMargin ? [{ id: legacyMargin, name: '기존 여백 이미지', image: marginPreview(legacyMargin) }] : [])].map((p) => (
          <label key={p.id} className="group min-w-0 cursor-pointer">
            <input type="radio" name={`${kind}Choice`} value={p.id} checked={!customMode && value === p.id} onChange={() => choose(p.id)} className="peer sr-only" />
            <span className="block overflow-hidden rounded-xl border-2 border-ink-100 bg-warm-50 transition group-hover:border-brand-300 peer-checked:border-brand-500 peer-checked:shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-brand-600 peer-focus-visible:ring-offset-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={bannerDisplaySrc(p.image)} alt={p.name} loading="lazy" className={cx('w-full object-cover', kind === 'banner' ? 'aspect-[3/1]' : 'aspect-[3/2]')} />
              <span className="block truncate px-2 py-2 text-[11.5px] font-bold text-ink-700">{p.name}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="mt-3 rounded-xl border border-warm-300 bg-warm-50 p-3.5">
        <label className="mb-3 flex cursor-pointer items-center gap-2 text-[13px] font-bold text-ink-800">
          <input type="radio" name={`${kind}Choice`} value="custom" checked={customMode} disabled={!custom} onChange={() => { setCustomMode(true); onChange(custom); }} className="h-4 w-4 accent-brand-500" />
          직접 등록한 이미지 사용{custom && !isPreset && value === custom ? ' · 현재 선택' : ''}
        </label>
        <ImageUploadField
          name={`${kind}UploadedImage`}
          label={`${title} 직접 업로드`}
          uploadOnly
          defaultValue={custom}
          onBusyChange={onBusyChange}
          onValueChange={(url) => {
            setCustom(url);
            if (url || customMode) { setCustomMode(Boolean(url)); onChange(url); }
          }}
          hint={kind === 'banner' ? '권장 크기 1800 × 600px 이상. 업로드하면 직접 등록 이미지가 자동으로 선택됩니다.' : '권장 크기 1920 × 1280px 이상. 중요한 그림은 양쪽 가장자리에 배치해 주세요.'}
        />
      </div>
    </fieldset>
  );
}
