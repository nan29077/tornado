'use client';

import * as React from 'react';
import { Search } from '@/components/brand/icons';
import { cx } from '@/components/ui';

/**
 * 우편번호 찾기 (2026-12-17 12차).
 *
 * 카카오(다음) 우편번호 서비스를 누를 때만 불러온다(키 불필요, 무료). 고른 주소를 같은 폼의
 * `zipcode` · `address1` 칸에 넣고 `address2`(상세 주소)로 커서를 옮긴다.
 * 서비스를 불러오지 못해도 지금처럼 직접 입력할 수 있다.
 */
const SCRIPT_SRC = 'https://t1.daumcdn.net/mapjsapi/bundle/postcode/prod/postcode.v2.js';

interface PostcodeData {
  zonecode: string;
  roadAddress: string;
  jibunAddress: string;
  userSelectedType: 'R' | 'J';
  buildingName: string;
  apartment: 'Y' | 'N';
}
type PostcodeCtor = new (opts: { oncomplete: (d: PostcodeData) => void }) => { open: () => void };

let loading: Promise<PostcodeCtor> | null = null;
function loadPostcode(): Promise<PostcodeCtor> {
  const w = window as unknown as { daum?: { Postcode?: PostcodeCtor } };
  if (w.daum?.Postcode) return Promise.resolve(w.daum.Postcode);
  if (loading) return loading;
  loading = new Promise<PostcodeCtor>((resolve, reject) => {
    const el = document.createElement('script');
    el.src = SCRIPT_SRC;
    el.async = true;
    el.onload = () => (w.daum?.Postcode ? resolve(w.daum.Postcode) : reject(new Error('postcode')));
    el.onerror = () => reject(new Error('postcode'));
    document.head.appendChild(el);
  }).catch((e) => {
    loading = null;
    throw e;
  });
  return loading;
}

function setValue(input: HTMLInputElement | null, value: string) {
  if (!input) return;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

export function AddressSearchButton({ className }: { className?: string }) {
  const ref = React.useRef<HTMLButtonElement>(null);
  const [error, setError] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  const open = async () => {
    setError(false);
    setBusy(true);
    try {
      const Postcode = await loadPostcode();
      new Postcode({
        oncomplete: (d) => {
          const form = ref.current?.form ?? ref.current?.closest('form');
          if (!form) return;
          const base = d.userSelectedType === 'J' && d.jibunAddress ? d.jibunAddress : d.roadAddress;
          const extra = d.buildingName && d.apartment === 'Y' ? ` (${d.buildingName})` : '';
          setValue(form.querySelector<HTMLInputElement>('input[name="zipcode"]'), d.zonecode);
          setValue(form.querySelector<HTMLInputElement>('input[name="address1"]'), `${base}${extra}`);
          form.querySelector<HTMLInputElement>('input[name="address2"]')?.focus();
        },
      }).open();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex flex-col">
      <button
        ref={ref}
        type="button"
        onClick={open}
        disabled={busy}
        className={cx(
          'inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-ink-200 bg-white px-3.5 text-[13px] font-bold text-ink-800 hover:bg-ink-50 disabled:opacity-60',
          className,
        )}
      >
        <Search size={15} strokeWidth={1.8} aria-hidden />
        우편번호 찾기
      </button>
      {error ? (
        <span role="status" className="mt-1 text-[11.5px] font-semibold text-danger-600">
          주소 검색을 불러오지 못했어요. 직접 입력해 주세요.
        </span>
      ) : null}
    </span>
  );
}
