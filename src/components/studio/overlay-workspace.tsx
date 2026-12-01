'use client';

import { useState, type ReactNode } from 'react';
import { OverlayCanvas } from '@/components/overlay/overlay-canvas';

export function OverlayWorkspace({ title, preview, children, scaleWithZoom }: {
  title: string;
  preview: ReactNode;
  children: ReactNode;
  scaleWithZoom?: boolean;
}) {
  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <section aria-label={title} className="min-w-0 lg:sticky lg:top-[calc(var(--console-header-h)+var(--overlay-tabbar-h))]">
        <h2 className="mb-2 text-base font-bold">{title}</h2>
        <div className="relative isolate aspect-video overflow-hidden rounded-2xl bg-ink-800 [contain:layout]">
          <OverlayCanvas scaleWithZoom={scaleWithZoom}>{preview}</OverlayCanvas>
        </div>
      </section>
      <div className="min-w-0 space-y-4">{children}</div>
    </div>
  );
}

/** 방송 연결·배치 도구는 실제로 열었을 때만 스트림을 구독한다. */
export function BroadcastTools({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details id="broadcast-tools" onToggle={e => setOpen(e.currentTarget.open)} className="rounded-2xl border border-ink-100 bg-white p-4">
      <summary className="cursor-pointer font-bold">방송 화면 확인 및 배치 조정</summary>
      {open && <div className="mt-4 space-y-5">{children}</div>}
    </details>
  );
}
