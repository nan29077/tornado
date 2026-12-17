'use client';

import * as React from 'react';

/**
 * 처리에 실패했을 때 사용자가 입력한 값을 되살린다 (2026-12-17 12차).
 *
 * React 19 는 `<form action={함수}>` 처리가 끝나면 **성공·실패와 관계없이** 입력칸을 처음 값으로 되돌린다.
 * 그래서 "연락처를 확인해 주세요" 같은 안내와 함께 받는 분·주소·상품 설명이 통째로 지워졌다.
 *
 * 제출 직전에 값을 기억해 두었다가, 결과가 실패면 그대로 되돌려 놓는다. 성공이면 지금처럼 비워진다.
 * - 숨은 값·파일·버튼은 건드리지 않는다. 비밀번호도 되살리지 않는다(다시 입력받는 것이 관례).
 * - 화면 상태로 제어하는 입력칸은 React 가 값을 다시 맞추므로, 값이 이미 같으면 손대지 않는다.
 */
type Saved = { el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement; value: string; checked: boolean; selected: string[] };

const SKIP = new Set(['hidden', 'file', 'submit', 'button', 'reset', 'image', 'password']);

function snapshot(form: HTMLFormElement): Saved[] {
  const out: Saved[] = [];
  for (const node of Array.from(form.elements)) {
    if (!(node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement)) continue;
    if (node instanceof HTMLInputElement && SKIP.has(node.type)) continue;
    out.push({
      el: node,
      value: node.value,
      checked: node instanceof HTMLInputElement ? node.checked : false,
      selected: node instanceof HTMLSelectElement && node.multiple ? Array.from(node.selectedOptions).map((o) => o.value) : [],
    });
  }
  return out;
}

function restore(saved: Saved[]) {
  for (const s of saved) {
    const el = s.el;
    if (!el.isConnected) continue;
    if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio')) {
      if (el.checked !== s.checked) el.checked = s.checked;
    } else if (el instanceof HTMLSelectElement && el.multiple) {
      for (const o of Array.from(el.options)) o.selected = s.selected.includes(o.value);
    } else if (el.value !== s.value) {
      el.value = s.value;
    }
  }
}

export function useKeepFormValuesOnError<S>(formRef: React.RefObject<HTMLFormElement | null>, state: S, failed: (state: S) => boolean) {
  const saved = React.useRef<Saved[] | null>(null);
  const seen = React.useRef(state);

  React.useEffect(() => {
    const form = formRef.current;
    if (!form) return;
    // 확인 창을 거쳐 다시 제출하는 폼도 있어, 마지막 제출 때의 값이 남는다.
    const onSubmit = () => {
      saved.current = snapshot(form);
    };
    form.addEventListener('submit', onSubmit, true);
    return () => form.removeEventListener('submit', onSubmit, true);
  }, [formRef]);

  React.useLayoutEffect(() => {
    if (seen.current === state) return;
    seen.current = state;
    const values = saved.current;
    saved.current = null;
    if (!values || !failed(state)) return;
    restore(values);
    // React 가 입력칸을 되돌리는 시점이 화면 그리기 직후로 밀리는 경우도 있어 한 번 더 맞춘다.
    requestAnimationFrame(() => restore(values));
  }, [state, failed]);
}
