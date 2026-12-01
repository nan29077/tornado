'use client';

import * as React from 'react';
import { formatNumber } from '@/lib/money';
import {
  EffectLayer,
  CharacterStickerInline,
  CharacterParadeLayer,
  PARADE_TOTAL_MS,
  LevelEffectStage,
  useTypewriter,
  sliceSegments,
  segmentsLength,
  type TextSegment,
} from '@/components/overlay/overlay-effects';
import { ComboBadge, useComboTracker } from '@/components/overlay/overlay-combo';
import { playEffectSound } from '@/components/overlay/overlay-sound';
import { Portal } from '@/components/ui/portal';
import { useStandalone } from '@/components/overlay/use-standalone';
import {
  DEFAULT_OVERLAY_LAYOUT,
  clampOverlayLayout,
  overlayLayoutTransform,
  type OverlayLayout,
} from '@/lib/overlay-layout';
import { effectLevelOf, type OverlayEffectLevel } from '@/lib/overlay-effect-level';
import { findCharacterSticker } from '@/lib/overlay-effect-catalog';
import { openStream, type StreamHandle, type StreamMessage } from '@/lib/shared-event-source';
import { createServerTtsGuard, ttsGuardMs, ttsOuterLimitMs } from '@/components/overlay/overlay-tts-timing';
import {
  DEFAULT_OVERLAY_TEXT_ANIM,
  TEXT_ANIM_CLASS,
  resolveTextAnim,
  type ResolvedTextAnim,
} from '@/lib/overlay-text-anim';

/**
 * OBS / PRISM 브라우저 소스용 오버레이 클라이언트.
 *
 * 규칙
 *  - 서버 모듈을 import 하지 않는다. 페이로드 타입만 재정의해 사용한다.
 *  - 여러 건이 동시에 도착해도 대기열에 넣고 한 건씩 순차 재생한다.
 *  - TTS 재생이 끝나기 전에는 다음 항목으로 넘어가지 않는다(표시시간과 음성 길이 중 긴 쪽 기준).
 *  - 연결 상태는 방송 화면에 표시하지 않는다. 디버그 모드에서만 배지를 노출한다.
 *    스튜디오 미리보기(iframe) 안에서는 배지를 그리지 않고 부모에게 값만 넘긴다.
 *    미리보기는 1920x1080 캔버스를 통째로 축소하는데, transform 이 걸린 조상이
 *    position:fixed 의 기준이 되므로 배지가 "틀의 왼쪽 위"가 아니라 "축소된 방송 화면의
 *    왼쪽 위"에 붙는다. 세로형(휴대폰) 틀에서는 그 자리가 화면 한가운데로 보인다.
 *  - 금액 구간(effect/banner/durationMs)이 없는 예전 이벤트도 그대로 재생돼야 한다.
 *  - TTS 는 ttsMode 로 갈린다. server 면 서버 합성 mp3 를 재생하고, 실패하면 브라우저 음성으로 되돌아간다.
 *  - 효과음은 Web Audio 로 직접 합성한다(overlay-sound.ts). soundEnabled/soundVolume 을 따른다.
 *  - 테마(TORNADO/MINIMAL/NEON) · 표시 위치 · 최대 글자 수는 이벤트 페이로드 값을 우선 적용한다.
 *    브라우저 소스는 방송 내내 열려 있으므로, 페이지를 열 때 받은 prop 만 쓰면 스튜디오에서
 *    설정을 바꿔 저장해도 새로 고침 전까지 반영되지 않는다. prop 은 값이 없는 예전 이벤트용 기본값이다.
 *  - 오버레이 표시가 꺼진 동안 도착한 이벤트는 방송 화면에서 무시한다(미리보기에서는 재생한다).
 */

export interface OverlayTts {
  enabled: boolean;
  text: string;
  voice: string;
  speed: number;
  pitch?: number;
  volume: number;
}

export interface OverlayPayload {
  eventId: string;
  creatorId: string;
  donationId: string | null;
  donorName: string;
  amount: string;
  message: string;
  sticker: string;
  /** 금액 구간에서 고른 파티클 효과. 없으면 sticker 값으로 대체한다. */
  effect?: string;
  /** 배너 표시 여부. 없으면(예전 이벤트) 표시한다. */
  banner?: boolean;
  tierLabel?: string;
  tts: OverlayTts | null;
  /** 음성 합성 위치. 없으면(예전 이벤트) 브라우저 합성으로 본다. */
  ttsMode?: 'browser' | 'server';
  /** 효과음 재생 여부. 없으면 재생한다. */
  soundEnabled?: boolean;
  /** 효과음 음량 0~100. 없으면 80. */
  soundVolume?: number;
  durationMs: number;
  /** 이 이벤트를 재생할 때 쓸 테마. 없으면(예전 이벤트) 페이지 로드 시 값을 쓴다. */
  theme?: string;
  /** 이 이벤트를 재생할 때 쓸 표시 위치. 없으면 페이지 로드 시 값을 쓴다. */
  position?: string;
  /** 이 이벤트의 메시지 최대 글자 수. 없으면 페이지 로드 시 값을 쓴다. */
  maxMessageLen?: number;
  /**
   * 감사 텍스트 등장 애니메이션 (AUTO | SLIDE_UP | ...).
   * 없으면(예전 이벤트) 페이지 로드 시 값을 쓴다.
   */
  textAnim?: string;
  /**
   * 연출 단계 1~5. 값이 없는 예전 이벤트는 1단계로 본다.
   * 금액별 연출을 끈 크리에이터도 항상 1단계다(기존 연출 그대로).
   */
  effectLevel?: number;
  /** 서버가 센 연속 후원 횟수(이번 건 포함). 있으면 표시 이름 대신 이 값으로 콤보를 센다. */
  comboCount?: number;
  /** 가벼운 효과 모드. 파티클과 화면 전체 연출을 줄인다. */
  lightEffects?: boolean;
  /** 배치 미세 조정. 없으면(예전 이벤트) 페이지 로드 시 값을 쓴다. */
  offsetX?: number;
  offsetY?: number;
  scalePct?: number;
  /** 오버레이 표시 스위치. false 면 방송 화면에서는 재생하지 않는다(미리보기는 재생). */
  enabled?: boolean;
  occurredAt: string;
  isTest: boolean;
  /** [OV-B] 익명 표시 후원. true 면 콤보를 잇지 않는다. 없으면(예전 이벤트) 표시명으로 판단한다. */
  anonymous?: boolean;
}

/**
 * 배치 조정 중에 보여 주는 예시 알림.
 *
 * 후원 알림은 평소에는 아무것도 그리지 않으므로, 위치를 잡으려 해도 잡을 대상이 없다.
 * 스튜디오가 [배치 조정]을 켜면 이 예시를 계속 띄워 두고 그것으로 자리를 잡는다.
 * 방송용(토큰) 경로에는 이 신호가 오지 않으므로 실제 방송에는 나가지 않는다.
 */
const LAYOUT_SAMPLE: OverlayPayload = {
  eventId: 'layout-sample',
  creatorId: '',
  donationId: null,
  donorName: '배치 조정 예시',
  amount: '10000',
  message: '이 자리에 후원 알림이 표시됩니다',
  sticker: 'DEFAULT',
  banner: true,
  tts: null,
  durationMs: 0,
  occurredAt: '',
  isTest: false,
};

const OUT_MS = 360; // globals.css 의 .animate-tornado-out 길이와 맞춘다
const MAX_BACKOFF_MS = 30000;

/**
 * 대기열에 쌓아 둘 수 있는 최대 알림 수.
 *
 * 상한이 없으면 후원이 몰릴 때 마지막 알림이 몇 분 뒤에 재생된다. 후원자는 이미 방송을
 * 떠난 뒤다. 오래된 것부터 버리는 대신, 넘칠 때는 **표시 시간을 줄여 빠르게 소화**한다.
 */
const MAX_QUEUE = 12;
/**
 * 실제 유료 후원은 버리지 않는다(2026-10-01). 예전에는 12건을 넘으면 오래된 것부터 잘라내,
 * 재연결 재전송(최대 20건)이나 후원 폭주 때 결제된 후원의 알림·TTS 가 흔적 없이 빠졌다.
 * 넘치면 **테스트 알림부터** 버리고, 그래도 넘치면 짧은 표시 시간으로 소화한다.
 * 이 값은 메모리 보호용 최후 상한이다(정상 방송에서는 도달하지 않는다).
 */
const HARD_QUEUE_LIMIT = 200;
/** 대기열이 밀렸을 때 적용하는 짧은 표시 시간. */
const RUSH_DURATION_MS = 2600;

/** [OV-A] 재생 중인 서버 음성을 완전히 멈춘다. src 를 비워 남은 다운로드·재생까지 끊는다. */
function stopAudio(audio: HTMLAudioElement | null) {
  if (!audio) return;
  try {
    audio.onended = null;
    audio.onerror = null;
    audio.onloadedmetadata = null;
    audio.onplaying = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch {
    /* ignore */
  }
}

/**
 * SSE 연결 상태.
 *
 * 방송 화면에는 절대 표시하지 않는다(디버그 배지와 스튜디오 미리보기 전용).
 * 크리에이터는 스튜디오 미리보기 창에서 이 상태를 보고 OBS 연결 문제를 판별한다.
 */
export type LinkPhase = 'connecting' | 'connected' | 'retrying';

interface LinkState {
  phase: LinkPhase;
  /** 재연결까지 남은 대기 시간(초). retrying 일 때만 의미가 있다. */
  retrySec?: number;
  /** 재연결 직후 서버가 다시 보내 준 놓친 알림 수 */
  recovered?: number;
}

const positionClass: Record<string, string> = {
  TOP_LEFT: 'items-start justify-start',
  TOP_CENTER: 'items-start justify-center',
  TOP_RIGHT: 'items-start justify-end',
  MIDDLE_CENTER: 'items-center justify-center',
  CENTER: 'items-center justify-center',
  BOTTOM_LEFT: 'items-end justify-start',
  BOTTOM_CENTER: 'items-end justify-center',
  BOTTOM_RIGHT: 'items-end justify-end',
};

// ------------------------------------------------------------------- 테마

/**
 * 알림 디자인.
 *
 * TORNADO · MINIMAL · NEON 은 **배경 판이 없다.** 글자와 캐릭터만 방송 화면에 얹힌다.
 * 투네이션·트윕이 그렇고, 방송 화면에 상자를 깔면 그 안이 가려지기 때문이다.
 * CARD 는 예전 카드형을 그대로 남겨 둔 것이다 — 상자를 원하는 크리에이터를 위해서다.
 */
export type OverlayTheme = 'TORNADO' | 'MINIMAL' | 'NEON' | 'CARD';

/** DB 에 저장된 문자열을 알고 있는 테마로 좁힌다. 모르는 값은 기본 테마로 동작한다. */
export function themeOf(value?: string): OverlayTheme {
  const t = (value || 'TORNADO').toUpperCase();
  return t === 'MINIMAL' || t === 'NEON' || t === 'CARD' ? t : 'TORNADO';
}

/** 배경 판이 있는 테마인지. 지금은 CARD 하나뿐이다. */
export function themeHasCard(theme: OverlayTheme): boolean {
  return theme === 'CARD';
}

interface ThemeClasses {
  card: string;
  title: string;
  message: string;
  swirl: string;
  sticker: string;
  footer: string;
  test: string;
}

/**
 * 배경 없는 알림의 색.
 *
 * 배경 판을 없애면 밝은 장면(하늘·물·눈) 위에서 흰 글자가 사라진다. 판 대신
 * **글자 자신이 테두리를 두르게** 해서 어떤 배경에서도 읽히게 한다.
 * `paint-order: stroke fill` 은 테두리를 글자 **뒤에** 그려 획이 가늘어지지 않게 한다
 * (없으면 두꺼운 테두리가 글자 속을 파고들어 글씨가 얇아 보인다).
 */
interface PlainTheme {
  /** 닉네임·안내 문구 색 */
  text: string;
  /** 금액 강조 색 */
  accent: string;
  /** 후원 메시지 색 */
  message: string;
  /** 글자 테두리 색 */
  stroke: string;
  /** 테두리 두께 (1920 기준 px) */
  strokeWidth: number;
  /** 글자 그림자 (테두리만으로 부족한 어두운 장면 대비) */
  shadow: string;
  /** 캐릭터 스티커에 씌울 클래스 */
  sticker: string;
}

const PLAIN_THEMES: Record<Exclude<OverlayTheme, 'CARD'>, PlainTheme> = {
  /** 기본 — 흰 글자에 검은 테두리, 금액만 도네이도 꿀색 */
  TORNADO: {
    text: '#ffffff',
    accent: '#ffc632',
    message: '#ffffff',
    stroke: '#17161a',
    strokeWidth: 9,
    shadow: '0 8px 26px rgba(0,0,0,0.55)',
    sticker: 'drop-shadow-[0_14px_26px_rgba(0,0,0,0.45)]',
  },
  /** 미니멀 — 색을 쓰지 않는다. 금액도 같은 흰색으로 두고 굵기로만 구분한다. */
  MINIMAL: {
    text: '#ffffff',
    accent: '#e7e7ea',
    message: '#e7e7ea',
    stroke: '#000000',
    strokeWidth: 8,
    shadow: '0 6px 20px rgba(0,0,0,0.5)',
    sticker: 'opacity-80 drop-shadow-[0_10px_20px_rgba(0,0,0,0.4)]',
  },
  /** 네온 — 형광 글로우. 테두리는 짙은 남색이라야 글로우가 살아난다. */
  NEON: {
    text: '#e8fdff',
    accent: '#22d3ee',
    message: '#9be9f5',
    stroke: '#06121f',
    strokeWidth: 9,
    shadow: '0 0 28px rgba(34,211,238,0.85), 0 8px 24px rgba(0,0,0,0.5)',
    sticker: 'drop-shadow-[0_0_16px_rgba(34,211,238,0.6)]',
  },
};

/**
 * 카드형(CARD) 전용 색. 배경 판이 있는 유일한 테마다.
 * 예전 기본 테마의 모양을 그대로 보존한 것이다.
 */
const CARD_CLASSES: ThemeClasses = {
  card: 'border-white/40 bg-white/95 shadow-[0_18px_48px_rgba(19,26,58,0.28)]',
  title: 'text-ink-900',
  message: 'text-ink-700',
  swirl: 'bg-brand-50 text-brand-700',
  sticker: 'border-brand-200 bg-brand-50 text-brand-700',
  footer: 'text-ink-300',
  test: 'bg-ink-100 text-ink-500',
};

const THEME_CLASSES: Record<OverlayTheme, ThemeClasses> = {
  CARD: CARD_CLASSES,
  /** 기본: 밝은 카드형 배너 (기존 스타일) */
  TORNADO: {
    card: 'border-white/40 bg-white/95 shadow-[0_18px_48px_rgba(19,26,58,0.28)]',
    title: 'text-ink-900',
    message: 'text-ink-700',
    swirl: 'bg-brand-50 text-brand-700',
    sticker: 'border-brand-200 bg-brand-50 text-brand-700',
    footer: 'text-ink-300',
    test: 'bg-ink-100 text-ink-500',
  },
  /** 미니멀: 반투명 검정 + 흰 텍스트 */
  MINIMAL: {
    card: 'border-white/10 bg-black/60 shadow-[0_12px_36px_rgba(0,0,0,0.4)] backdrop-blur-md',
    title: 'text-white',
    message: 'text-white/80',
    swirl: 'bg-white/10 text-white',
    sticker: 'border-white/25 bg-white/10 text-white',
    footer: 'text-white/40',
    test: 'bg-white/15 text-white/70',
  },
  /** 네온: 어두운 바탕 + 형광 글로우 */
  NEON: {
    card: 'border-[#22d3ee]/50 bg-[#0a0e1f]/90 shadow-[0_0_28px_rgba(34,211,238,0.4)]',
    title: 'text-[#e8fdff] [text-shadow:0_0_12px_rgba(34,211,238,0.85)]',
    message: 'text-[#9be9f5] [text-shadow:0_0_8px_rgba(34,211,238,0.5)]',
    swirl: 'bg-[#22d3ee]/10 text-[#22d3ee] [filter:drop-shadow(0_0_6px_rgba(34,211,238,0.8))]',
    sticker: 'border-[#f0abfc]/40 bg-[#f0abfc]/10 text-[#f0abfc] [filter:drop-shadow(0_0_5px_rgba(240,171,252,0.7))]',
    footer: 'text-[#22d3ee]/60',
    test: 'bg-[#22d3ee]/15 text-[#9be9f5]',
  },
};

/** 배너를 끈 경우에도 효과 재생 시간은 유지된다. */
function effectOf(payload: OverlayPayload): string {
  return payload.effect || payload.sticker || 'DEFAULT';
}

function bannerOf(payload: OverlayPayload): boolean {
  return payload.banner !== false;
}

/** 디버그 배지 문구. 방송 화면(디버그 미사용)에는 나타나지 않는다. */
function linkLabel(link: LinkState): string {
  if (link.phase === 'retrying') {
    return link.retrySec && link.retrySec > 0 ? `재연결 중 ${link.retrySec}초 후` : '재연결 중';
  }
  if (link.phase === 'connecting') return '연결 중';
  return link.recovered ? `연결됨 · 복구 ${link.recovered}건` : '연결됨';
}

export function OverlayClient({
  creatorId,
  token,
  preview = false,
  position = 'BOTTOM_CENTER',
  defaultDurationMs = 7000,
  maxMessageLen = 80,
  theme = 'TORNADO',
  textAnim = DEFAULT_OVERLAY_TEXT_ANIM,
  layout = DEFAULT_OVERLAY_LAYOUT,
  debug = false,
  muted = false,
  sample,
}: {
  creatorId: string;
  token: string;
  /** 스튜디오 미리보기 모드. 토큰 대신 세션으로 인증한다. */
  preview?: boolean;
  position?: string;
  defaultDurationMs?: number;
  maxMessageLen?: number;
  /** OverlaySetting.theme 값. TORNADO / MINIMAL / NEON 외의 값은 기본 테마로 동작한다. */
  theme?: string;
  /** OverlaySetting.textAnim 값. 이벤트에 실려 온 값이 있으면 그쪽이 우선한다. */
  textAnim?: string;
  /** 저장된 배치(위치 미세 조정 · 크기 배율). 이벤트에 실려 온 값이 있으면 그쪽이 우선한다. */
  layout?: OverlayLayout;
  debug?: boolean;
  /**
   * 소리를 내지 않는 화면(OV-3). 스튜디오 미리보기는 PC·모바일·확대 틀이 동시에 떠 있어
   * 알림 한 건에 효과음·TTS 가 2~3겹으로 났다. 보이는 PC 틀 하나만 소리를 내고 나머지는 끈다.
   */
  muted?: boolean;
  /** 스튜디오에서만 그리는 예시. 실시간 연결과 음성을 열지 않는다. */
  sample?: OverlayPayload;
}) {
  const [liveEvent, setCurrent] = React.useState<OverlayPayload | null>(null);
  const current = sample ?? liveEvent;
  const sampleMode = Boolean(sample);
  const [leaving, setLeaving] = React.useState(false);
  /**
   * 퍼레이드는 알림과 별도 수명으로 끝까지 걷는다(OV-8).
   * 알림이 퇴장해도 행진을 중간에 끊지 않고, PARADE_TOTAL_MS 뒤에 스스로 내린다.
   */
  const [parade, setParade] = React.useState<{ id: string; position?: string } | null>(null);
  const paradeTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  React.useEffect(
    () => () => {
      if (paradeTimer.current) clearTimeout(paradeTimer.current);
    },
    [],
  );
  const [link, setLink] = React.useState<LinkState>({ phase: 'connecting' });
  const [queueLen, setQueueLen] = React.useState(0);

  const queue = React.useRef<OverlayPayload[]>([]);
  const busy = React.useRef(false);
  const seen = React.useRef<Set<string>>(new Set());
  const playNextRef = React.useRef<() => void>(() => {});
  /**
   * 콤보 등록 함수. 재생 파이프라인(아래 useEffect)에서 부르므로 ref 로 들고 있는다.
   *
   * **재생을 시작하는 그 자리에서** 불러야 한다. 화면에 뜬 뒤에 세면 파티클·캐릭터가
   * 직전 후원의 배율로 먼저 한 번 그려지고, 콤보가 갱신되면서 또 한 번 그려진다.
   */
  const registerComboRef = React.useRef<(donorName: string, anonymous?: boolean, serverCount?: number) => number>(() => 1);
  /**
   * 마지막으로 받은 이벤트 ID.
   * 재연결할 때 서버에 알려 주면 끊긴 사이에 쌓인 후원 알림을 다시 받아 재생한다.
   * (표준 EventSource 는 브라우저가 직접 재연결할 때만 Last-Event-ID 헤더를 보낸다.
   *  여기서는 지수 백오프를 위해 직접 다시 연결하므로 쿼리로 함께 보낸다)
   */
  const lastEventId = React.useRef<string>('');

  // 브라우저 음성 목록은 비동기로 로드되므로 미리 한 번 요청해 둔다.
  React.useEffect(() => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    const warm = () => window.speechSynthesis.getVoices();
    warm();
    window.speechSynthesis.addEventListener?.('voiceschanged', warm);
    return () => window.speechSynthesis.removeEventListener?.('voiceschanged', warm);
  }, []);

  // ------------------------------------------------------------- 재생 파이프라인
  React.useEffect(() => {
    if (sampleMode) return;
    let disposed = false;
    // 파이프라인이 재구성되면 이전 재생 상태를 초기화한다(대기열 정지 방지).
    busy.current = false;
    /** [OV-A] 지금 재생 중인 서버 음성. 알림이 끝나거나 파이프라인이 정리될 때 반드시 멈춘다. */
    let currentAudio: HTMLAudioElement | null = null;
    const stopCurrentAudio = () => {
      stopAudio(currentAudio);
      currentAudio = null;
    };
    /** [P2-17] 브라우저 음성(Web Speech)도 멈춘다. stopCurrentAudio 는 서버 음성만 멈춘다. */
    const stopBrowserSpeech = () => {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
      try {
        window.speechSynthesis.cancel();
      } catch {
        /* ignore */
      }
    };

    /**
     * 서버 합성(mp3) 재생. 성공하면 true.
     * 키 미등록·합성 실패·자동재생 차단 등 어떤 이유로든 실패하면 false 를 돌려주고,
     * 호출부가 브라우저 음성으로 되돌아간다.
     */
    const speakServer = (eventId: string, tts: OverlayTts): Promise<boolean> =>
      new Promise((resolve) => {
        try {
          // 읽을 문장은 보내지 않는다. 서버가 발행한 이벤트의 문장만 합성하도록
          // eventId 만 넘긴다. (임의 문장 합성·금칙어 우회 차단)
          const params = new URLSearchParams({ creatorId, eventId });
          if (preview) params.set('preview', '1');
          else params.set('token', token);

          stopCurrentAudio();
          const audio = new Audio(`/api/tts/synthesize?${params.toString()}`);
          audio.volume = Math.min(1, Math.max(0, Number(tts.volume ?? 1)));
          currentAudio = audio;

          let done = false;
          const finish = (ok: boolean, stop: boolean) => {
            if (done) return;
            done = true;
            guard.cancel();
            // [OV-A] 안전장치 시간 초과·오류로 끝낼 때는 소리를 실제로 멈춘다. 예전에는 대기열만 넘기고
            // 소리는 계속 나와 다음 알림 음성과 겹쳤다.
            if (stop && currentAudio === audio) stopCurrentAudio();
            resolve(ok);
          };
          /**
           * [P2-16] 재생이 끝나지 않는 경우를 대비한 안전장치.
           * 재생 전(합성 대기)에는 합성 타임아웃 + 여유만큼 기다리고, 그때까지 소리가 안 나면 실패로 끝내
           * 브라우저 음성으로 되돌아간다. 문장 길이 기반 상한은 메타데이터·재생 시작 뒤부터 센다.
           * 예전에는 Audio 를 만든 순간부터 3~6초를 세어 클로바 합성 중에 시간이 다 됐고, 그것을 성공으로
           * 처리해 브라우저 음성으로도 넘어가지 않았다(무음).
           */
          const guard = createServerTtsGuard(tts.text, tts.speed, (ok) => finish(ok, true));
          audio.onloadedmetadata = () => guard.onMetadata(audio.duration);
          audio.onplaying = () => guard.onPlaying();
          audio.onended = () => finish(true, false);
          audio.onerror = () => finish(false, true);
          audio.play().catch(() => finish(false, true));
        } catch {
          resolve(false);
        }
      });

    const speakBrowser = (tts: OverlayTts): Promise<void> =>
      new Promise((resolve) => {
        if (typeof window === 'undefined' || !('speechSynthesis' in window)) return resolve();

        try {
          const synth = window.speechSynthesis;
          const voices = synth.getVoices();
          /**
           * **설치된 음성이 하나도 없으면 즉시 끝낸다.**
           *
           * OBS·PRISM 의 브라우저 소스(CEF)에는 `speechSynthesis` 객체는 있지만 음성이
           * 하나도 없다. 그 상태로 speak() 를 부르면 onend 가 영영 오지 않아 안전장치
           * 시간만큼 대기열이 멈춘다. 방송에서는 "알림이 안 뜬다"로 보인다.
           */
          if (voices.length === 0) return resolve();
          const utter = new SpeechSynthesisUtterance(tts.text);
          // 저장된 목소리 이름으로 찾되, 한국어(ko) 음성만 허용한다.
          // 이름이 없거나 한국어가 아니면 설치된 첫 번째 한국어 음성으로 폴백한다.
          const isKo = (v: SpeechSynthesisVoice) => v.lang?.toLowerCase().startsWith('ko');
          let matched =
            voices.find((v) => v.name === tts.voice) ??
            voices.find((v) => v.voiceURI === tts.voice) ??
            null;
          if (!matched || !isKo(matched)) {
            matched = voices.find(isKo) ?? matched;
          }
          if (matched) utter.voice = matched;
          utter.lang = 'ko-KR';
          utter.rate = Math.min(2, Math.max(0.5, Number(tts.speed) || 1));
          utter.pitch = Math.min(2, Math.max(0, Number(tts.pitch ?? 1)));
          utter.volume = Math.min(1, Math.max(0, Number(tts.volume ?? 1)));

          let done = false;
          const finish = (cancel: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(guard);
            clearTimeout(startCheck);
            // [P2-17] 시간 초과로 끝낼 때는 읽기를 실제로 멈춘다. 대기열만 넘기면 이 음성이 다음 알림과 겹친다.
            if (cancel) stopBrowserSpeech();
            resolve();
          };
          // onend 가 오지 않는 브라우저를 대비한 안전장치
          const guard = setTimeout(() => finish(true), ttsGuardMs(tts.text, tts.speed));
          utter.onend = () => finish(false);
          utter.onerror = () => finish(false);
          // 말하기가 실제로 시작되지 않으면(음성 없음·정책 차단) 짧게 확인하고 넘어간다.
          const startCheck = setTimeout(() => {
            if (!synth.speaking && !synth.pending) finish(true);
          }, 1200);
          utter.onstart = () => clearTimeout(startCheck);
          synth.speak(utter);
        } catch {
          resolve();
        }
      });

    const speak = async (payload: OverlayPayload): Promise<void> => {
      if (muted) return;
      const tts = payload.tts;
      if (!tts || !tts.enabled || !tts.text) return;
      if (
        (payload.ttsMode ?? 'browser') === 'server' &&
        payload.eventId &&
        (await speakServer(payload.eventId, tts))
      ) {
        return;
      }
      await speakBrowser(tts);
    };

    const playNext = () => {
      if (disposed || busy.current) return;
      const next = queue.current.shift();
      if (!next) return;
      setQueueLen(queue.current.length);

      busy.current = true;
      setLeaving(false);
      // 콤보를 먼저 센다. setCurrent 와 같은 갱신으로 묶여 첫 화면부터 올바른 배율로 그려진다.
      registerComboRef.current(next.donorName, next.anonymous, next.comboCount);
      setCurrent(next);
      if (effectOf(next) === 'DONAIDO_PARADE') {
        if (paradeTimer.current) clearTimeout(paradeTimer.current);
        setParade({ id: next.eventId, position: next.position });
        paradeTimer.current = setTimeout(() => setParade(null), PARADE_TOTAL_MS);
      }

      // 효과음은 효과 애니메이션과 같은 시점에 시작한다. 실패해도 알림 재생에 영향을 주지 않는다.
      if (!muted && next.soundEnabled !== false) playEffectSound(effectOf(next), next.soundVolume ?? 80);

      // 대기열이 밀려 있으면 표시 시간을 줄여 빠르게 소화한다.
      // 후원자가 방송을 떠난 뒤에 알림이 뜨는 것보다, 조금 짧게라도 제때 뜨는 편이 낫다.
      const base = Math.max(1500, Number(next.durationMs) || defaultDurationMs);
      const duration = queue.current.length >= 3 ? Math.min(base, RUSH_DURATION_MS) : base;
      const shown = new Promise<void>((r) => setTimeout(r, duration));

      /**
       * 표시 시간과 TTS 재생 시간 중 긴 쪽을 기준으로 다음 항목으로 넘어간다.
       *
       * **TTS 는 반드시 시간 제한을 둔다.**
       * speechSynthesis 는 브라우저가 음성을 막았을 때(자동재생 정책, 탭이 백그라운드,
       * 목소리 목록이 아직 안 왔을 때) `onend` 를 **영영 부르지 않는 경우**가 있다.
       * 그러면 이 Promise 가 끝나지 않아 `busy` 가 true 로 굳고,
       * **그 뒤로는 후원 알림이 한 건도 재생되지 않는다.** 화면에는 아무 오류도 안 뜨고
       * 대기열만 쌓이거나(대기 N) 방금 뜬 알림이 사라지지 않은 채 멈춘다.
       * 미리보기에서 [테스트 후원 보내기]를 눌러도 아무 반응이 없어 보이는 원인이 된다.
       * 읽기가 끝나지 않아도 제한 시간이 지나면 다음으로 넘어간다.
       */
      // [OV-A] 상한은 기본 TTS_MAX_MS 이되, 속도를 반영한 안전장치보다 짧지 않게 둔다
      // (느린 속도의 긴 문장이 바깥 상한에 먼저 잘리지 않도록).
      // [P2-16] 서버 음성은 합성 대기 뒤에 브라우저 음성으로 이어 읽을 수 있으므로 그 시간까지 더한다.
      const ttsLimit = ttsOuterLimitMs(
        next.tts?.text,
        next.tts?.speed,
        (next.ttsMode ?? 'browser') === 'server' && Boolean(next.eventId),
      );
      const spoken = Promise.race([
        speak(next).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, ttsLimit)),
      ]);

      Promise.all([shown, spoken]).then(() => {
        // [OV-A] 알림이 끝났는데 소리가 남아 있으면(바깥 상한에 걸린 경우) 다음 알림과 겹치지 않게 멈춘다.
        stopCurrentAudio();
        // [P2-17] 브라우저 음성도 같은 이유로 멈춘다(바깥 상한에 걸려 넘어가는 경우).
        if (!muted) stopBrowserSpeech();
        if (disposed) return;
        setLeaving(true);
        setTimeout(() => {
          if (disposed) return;
          setCurrent(null);
          setLeaving(false);
          busy.current = false;
          playNext();
        }, OUT_MS);
      });
    };

    playNextRef.current = playNext;

    return () => {
      disposed = true;
      /**
       * **재생 잠금을 반드시 푼다.**
       *
       * `busy` 는 `useRef` 라 effect 가 다시 실행돼도 값이 그대로 살아남는다. 알림 한 건이
       * 재생되는 도중에 이 정리 함수가 돌면, 진행 중이던 `Promise.all(...).then()` 은
       * `if (disposed) return;` 에서 빠져나가면서 **`busy.current = false` 에 닿지 못한다.**
       * 그러면 새로 만들어진 `playNext` 는 첫 줄(`if (disposed || busy.current) return;`)에서
       * 그대로 되돌아오고, 그 뒤로는 [테스트 후원 보내기]를 몇 번을 눌러도 화면에 아무것도
       * 뜨지 않는다. 오류도 안 나고 대기 수만 올라간다.
       *
       * 대기열도 함께 비운다. 남겨 두면 다음 인스턴스가 이미 지나간 옛 알림부터 재생한다.
       */
      busy.current = false;
      queue.current = [];
      // [OV-A] 정리되는 파이프라인의 서버 음성도 멈춘다(설정 변경·음소거 전환 직후 이전 음성이 남지 않게).
      stopCurrentAudio();
      stopBrowserSpeech();
    };
  }, [defaultDurationMs, creatorId, token, preview, muted, sampleMode]);

  // --------------------------------------------------------------- SSE 구독
  React.useEffect(() => {
    if (sampleMode) return;
    let disposed = false;
    let source: StreamHandle | null = null;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let countdown: ReturnType<typeof setInterval> | null = null;
    /** 이번 연결에서 서버가 재전송해 준 알림 수 (재연결 직후에만 올라간다) */
    let recovered = 0;
    let resuming = false;
    /**
     * [minor] '복구' 로 셀 수 있는 마감 시각. 서버는 재연결 시 'ready' 직후 놓친 알림을 몰아서 다시
     * 보낸다. 예전에는 resuming 이 연결 내내 true 로 남아 그 뒤의 모든 후원이 "복구"로 집계됐다.
     * 'ready' 를 받은 뒤 3초 안에 온 알림만 재전송분으로 본다(재전송은 한 번의 조회로 즉시 나간다).
     */
    let resumeUntil = 0;
    const RESUME_WINDOW_MS = 3000;

    /** 부모에게 마지막으로 알린 연결 상태. 부모가 다시 물어보면 이 값을 그대로 돌려준다. */
    let lastStatus: Record<string, unknown> = { phase: 'connecting' };

    /** 스튜디오 미리보기(iframe) 부모 창에 상태를 알린다. 방송 화면에는 아무것도 그리지 않는다. */
    const notifyParent = (type: string, extra?: Record<string, unknown>) => {
      if (type === 'donaido-overlay-status' && extra) lastStatus = extra;
      if (!preview || typeof window === 'undefined' || window.parent === window) return;
      try {
        window.parent.postMessage({ type, creatorId, ...extra }, window.location.origin);
      } catch {
        /* ignore */
      }
    };

    /**
     * 부모(스튜디오 미리보기)의 재문의에 답한다.
     *
     * 이 iframe 이 부모보다 먼저 연결되면 첫 상태 알림이 부모의 message 리스너가 붙기 전에
     * 날아가 버려, 실제로는 연결됐는데도 배지가 [연결 중]에서 멈춘다. 부모가 다시 물어보면
     * 지금 상태를 그대로 돌려준다.
     */
    const onAsk = (e: MessageEvent) => {
      if (typeof window === 'undefined' || e.origin !== window.location.origin) return;
      if ((e.data as { type?: string } | null)?.type !== 'donaido-overlay-hello') return;
      notifyParent('donaido-overlay-status', lastStatus);
    };
    if (preview && typeof window !== 'undefined') window.addEventListener('message', onAsk);

    const clearCountdown = () => {
      if (countdown) clearInterval(countdown);
      countdown = null;
    };

    const connect = () => {
      if (disposed) return;
      clearCountdown();
      recovered = 0;

      const params = new URLSearchParams();
      if (preview) params.set('preview', '1');
      else params.set('token', token);
      // 끊긴 사이에 쌓인 알림을 돌려받기 위해 마지막으로 받은 이벤트 ID 를 함께 보낸다.
      if (lastEventId.current) params.set('lastEventId', lastEventId.current);
      resuming = Boolean(lastEventId.current);
      resumeUntil = 0;

      const url = `/api/overlay/${encodeURIComponent(creatorId)}/stream?${params.toString()}`;

      const markConnected = () => {
        retry = 0;
        clearCountdown();
        setLink({ phase: 'connected', recovered });
        notifyParent('donaido-overlay-status', { phase: 'connected', recovered });
      };

      const onDonation = (message: StreamMessage) => {
        try {
          // 서버가 붙인 이벤트 ID. 다음 재연결 때 이 지점부터 다시 받는다.
          if (message.lastEventId) lastEventId.current = message.lastEventId;

          const payload = JSON.parse(message.data) as OverlayPayload;
          if (!payload?.eventId || seen.current.has(payload.eventId)) return;
          seen.current.add(payload.eventId);
          // 통째로 비우면 그 직후 보충 조회로 되돌아온 예전 이벤트를 다시 재생하게 된다.
          // 오래된 것부터 하나씩 버린다(Set 은 삽입 순서를 유지한다).
          while (seen.current.size > 500) {
            const oldest = seen.current.values().next().value;
            if (oldest === undefined) break;
            seen.current.delete(oldest);
          }

          // 오버레이 표시를 끈 상태에서 보낸 이벤트(테스트 등)는 방송 화면에 띄우지 않는다.
          // 스튜디오 미리보기는 설정 확인이 목적이므로 그대로 재생한다.
          if (payload.enabled === false && !preview) return;

          // 재연결 직후 되돌려받은 건은 별도로 센다(디버그 배지/미리보기 표시용).
          if (Date.now() < resumeUntil) {
            recovered += 1;
            setLink({ phase: 'connected', recovered });
            notifyParent('donaido-overlay-status', { phase: 'connected', recovered });
          }

          queue.current.push(payload);
          // 상한을 넘으면 테스트 알림부터 버린다. 실제 후원은 RUSH 표시 시간으로 빠르게 소화한다.
          if (queue.current.length > MAX_QUEUE) {
            const before = queue.current.length;
            queue.current = queue.current.filter((p, i) => !p.isTest || i === queue.current.length - 1);
            const droppedTests = before - queue.current.length;
            if (droppedTests > 0) console.log(`[overlay] 대기열이 밀려 테스트 알림 ${droppedTests}건을 건너뜁니다.`);
          }
          if (queue.current.length > HARD_QUEUE_LIMIT) {
            const dropped = queue.current.length - HARD_QUEUE_LIMIT;
            queue.current.splice(0, dropped);
            console.warn(`[overlay] 대기열 최후 상한(${HARD_QUEUE_LIMIT})을 넘어 오래된 알림 ${dropped}건을 건너뜁니다.`);
          }
          setQueueLen(queue.current.length);
          playNextRef.current();
        } catch (e) {
          console.log('[overlay] 이벤트 파싱 실패', e);
        }
      };

      /**
       * 스튜디오 미리보기는 같은 주소의 연결을 다른 미리보기·탭과 나눠 쓴다(share).
       * 로컬(http)에서는 브라우저가 주소당 연결을 6개까지만 열어, 미리보기마다 연결을 잡으면
       * 버튼 요청이 30초 가까이 대기했다. 방송용(OBS)은 독립 브라우저라 그대로 직접 연다.
       */
      source = openStream(url, {
        share: preview,
        events: ['ready', 'donation'],
        onOpen: () => {
          markConnected();
          console.log('[overlay] 연결됨');
        },
        onEvent: (name, message) => {
          if (name === 'ready') {
            // [minor] 재연결이면 이 시점부터 짧은 창 안의 알림만 복구분으로 센다.
            if (resuming) resumeUntil = Date.now() + RESUME_WINDOW_MS;
            resuming = false;
            markConnected();
            // 스튜디오 미리보기(iframe)에 구독 완료를 알린다. 구독 전에 보낸 테스트 이벤트는
            // 서버가 보관하지 않으므로, 부모 창은 이 신호를 받은 뒤에 자동 발동해야 한다.
            notifyParent('donaido-overlay-ready');
          } else if (name === 'donation') {
            onDonation(message);
          }
        },
        onError: () => {
          if (disposed) return;
          resuming = false;
          resumeUntil = 0;
          // 지수 백오프 (최대 30초). 재연결 상태는 방송 화면에 표시하지 않는다.
          // 첫 재시도는 300ms 로 짧게 잡는다. 순간적인 끊김(모바일 전환·프록시 재시작)은
          // 대부분 바로 복구되는데, 1초를 기다리면 그 사이 [재연결 중] 이 눈에 띄게 뜬다.
          const wait = retry === 0 ? 300 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** retry);
          retry += 1;

          let remain = Math.round(wait / 1000);
          setLink({ phase: 'retrying', retrySec: remain });
          notifyParent('donaido-overlay-status', { phase: 'retrying', retrySec: remain });
          clearCountdown();
          countdown = setInterval(() => {
            remain = Math.max(0, remain - 1);
            setLink({ phase: 'retrying', retrySec: remain });
            notifyParent('donaido-overlay-status', { phase: 'retrying', retrySec: remain });
          }, 1000);

          console.log(`[overlay] 연결 끊김. ${Math.round(wait / 1000)}초 후 재연결`);
          timer = setTimeout(connect, wait);
        },
      });
    };

    connect();

    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
      clearCountdown();
      source?.close();
      if (typeof window !== 'undefined') window.removeEventListener('message', onAsk);
    };
  }, [creatorId, token, preview, sampleMode]);

  // ------------------------------------------------------------------- 콤보
  /**
   * 같은 후원자의 연속 후원을 화면에서 센다(DB 저장 없음 — overlay-combo.tsx 주석 참고).
   * 실제 등록은 재생 파이프라인의 playNext 에서 한다.
   */
  const combo = useComboTracker();
  React.useEffect(() => {
    registerComboRef.current = combo.register;
  }, [combo.register]);

  // 표시값은 이벤트에 실려 온 현재 설정을 우선 적용한다.
  // (값이 없는 예전 이벤트나 재생 중이 아닐 때는 페이지를 열 때 받은 prop 을 쓴다)
  const align = positionClass[current?.position || position] ?? positionClass.BOTTOM_CENTER;
  const themeName = themeOf(current?.theme || theme);

  /** 금액 구간이 정한 연출 세기. 값이 없는 예전 이벤트는 레벨 1이다. */
  const effectLevel: OverlayEffectLevel = effectLevelOf(current?.effectLevel);
  const stickerLevel = current?.tierLabel || effectLevel > 1 ? effectLevel : undefined;
  const currentEffect = current ? effectOf(current).toUpperCase() : 'NONE';
  const currentSticker = findCharacterSticker(currentEffect);
  const lightEffects = current?.lightEffects === true;
  /** 크리에이터가 고른 텍스트 애니메이션(AUTO 면 레벨에 맞춰 자동). */
  const activeTextAnim: ResolvedTextAnim = resolveTextAnim(current?.textAnim ?? textAnim, effectLevel);

  /**
   * 스튜디오에서 배치를 드래그하는 동안 실시간으로 받아 보는 임시 값.
   * 저장 전에도 방송 화면과 똑같은 모습으로 확인할 수 있어야 한다.
   * 미리보기에서만 받는다. 방송용(토큰) 경로는 이 메시지를 무시한다.
   */
  const [draftLayout, setDraftLayout] = React.useState<OverlayLayout | null>(null);
  /** 스튜디오가 [배치 조정]을 켠 상태. 켜지면 예시 알림을 계속 띄우고 위치를 보고한다. */
  const [editFrame, setEditFrame] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!preview || typeof window === 'undefined') return;
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const data = e.data as
        | { type?: string; target?: string; layout?: Partial<OverlayLayout>; on?: boolean; frame?: string }
        | null;
      if (!data || data.target !== 'donation') return;
      if (data.type === 'donaido-overlay-layout') {
        setDraftLayout(data.layout ? clampOverlayLayout(data.layout) : null);
      }
      if (data.type === 'donaido-overlay-edit') {
        setEditFrame(data.on ? String(data.frame ?? '') : null);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [preview]);

  /**
   * 조정 중에는 알림이 실제로 차지하는 자리를 부모에게 계속 알려 준다.
   * 부모는 그 값으로 미리보기 위에 윤곽선과 크기 조절 손잡이를 그린다.
   * 값은 이 화면(iframe) 크기에 대한 비율이라, 부모가 자기 틀 크기에 곱하기만 하면 된다.
   */
  const bannerBoxRef = React.useRef<HTMLDivElement | null>(null);
  React.useEffect(() => {
    if (!preview || editFrame === null || typeof window === 'undefined') return;
    let raf = 0;
    const post = () => {
      const el = bannerBoxRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        const vw = window.innerWidth || 1;
        const vh = window.innerHeight || 1;
        try {
          window.parent.postMessage(
            {
              type: 'donaido-overlay-rect',
              target: 'donation',
              frame: editFrame,
              creatorId,
              rect: { x: r.left / vw, y: r.top / vh, w: r.width / vw, h: r.height / vh },
            },
            window.location.origin,
          );
        } catch {
          /* ignore */
        }
      }
      raf = window.requestAnimationFrame(post);
    };
    raf = window.requestAnimationFrame(post);
    return () => window.cancelAnimationFrame(raf);
  }, [preview, editFrame, creatorId]);

  // 재생 중인 알림이 없어도 조정 중에는 예시 알림을 띄워 자리를 잡을 수 있게 한다.
  const shown: OverlayPayload | null = current ?? (editFrame !== null ? LAYOUT_SAMPLE : null);

  // 우선순위: 드래그 중인 임시 값 → 이벤트에 실려 온 값 → 페이지를 열 때 받은 값
  const activeLayout =
    draftLayout ??
    (current && (current.offsetX !== undefined || current.scalePct !== undefined)
      ? clampOverlayLayout({ offsetX: current.offsetX, offsetY: current.offsetY, scalePct: current.scalePct })
      : clampOverlayLayout(layout));

  /**
   * 배경 판 없이 글자만 그리는 테마인지. CARD 만 예외다.
   * 타입까지 좁혀 두면 아래에서 PlainDonationAlert 에 그대로 넘길 수 있다.
   */
  const plainTheme: Exclude<OverlayTheme, 'CARD'> | null = themeHasCard(themeName)
    ? null
    : (themeName as Exclude<OverlayTheme, 'CARD'>);
  const stickerBesideText = Boolean(plainTheme && current && bannerOf(current));
  const sticker = current && currentSticker ? (
    <CharacterStickerInline
      key={current.eventId}
      sticker={currentSticker}
      level={stickerLevel}
      theme={themeName}
      placement={stickerBesideText ? 'side' : 'stack'}
      leaving={leaving && !stickerBesideText}
      light={lightEffects}
    />
  ) : null;

  const standalone = useStandalone();

  // 대기 수·테마는 부모(스튜디오 미리보기)의 상태 배지에서 함께 보여 준다.
  React.useEffect(() => {
    if (!preview || typeof window === 'undefined' || window.parent === window) return;
    try {
      window.parent.postMessage(
        { type: 'donaido-overlay-meta', creatorId, queue: queueLen, theme: themeName },
        window.location.origin,
      );
    } catch {
      /* ignore */
    }
  }, [preview, creatorId, queueLen, themeName]);

  return (
    // h-screen/w-screen 을 쓰지 않는다. 미리보기 고정 캔버스(OverlayCanvas) 안에서는
    // 뷰포트 크기가 아니라 캔버스(1920x1080)를 채워야 하기 때문이다.
    // `fixed inset-0` 만으로 방송용(화면 전체)과 캔버스 모드 양쪽 모두 올바르게 채워진다.
    <div className="pointer-events-none fixed inset-0 bg-transparent">
      {/* 파티클은 배너를 끈 구간에서도 재생된다. 캐릭터 스티커는 배너 위 인라인으로 처리. */}
      {current && !leaving ? (
        <EffectLayer
          effect={currentEffect}
          theme={themeName}
          level={stickerLevel}
          light={lightEffects}
        />
      ) : null}

      {/* 캐릭터 퍼레이드: 알림과 겹치지 않게 반대쪽 가장자리로, 알림과 별도 수명으로 지나간다. */}
      {parade || (sample && currentSticker?.ensemble === 'parade') ? (
        <CharacterParadeLayer
          // 같은 부모 아래 LevelEffectStage 가 eventId 를 key 로 쓴다. 같은 key 가 겹치면 React 가
          // 이전 행진 DOM 을 지우지 못해 캐릭터가 여러 겹으로 남는다(시뮬레이션에서 발견).
          key={`parade-${parade?.id ?? sample?.eventId}`}
          edge={
            (positionClass[parade?.position || position] ?? positionClass.BOTTOM_CENTER)!.startsWith('items-end')
              ? 'top'
              : 'bottom'
          }
        />
      ) : null}

      {/*
        금액별 차등 효과(파티클 폭발 · 캐릭터 등장 · 화면 테두리).
        key 를 이벤트마다 바꿔 다시 마운트하므로 파티클이 새로 터지고, 끝나면 스스로 사라진다.
        캐릭터 스티커(이미지)를 쓰는 효과에서는 SVG 마스코트를 빼 캐릭터가 둘로 겹치지 않게 한다.
        leaving 중에도 유지해야 캐릭터가 퇴장 애니메이션을 재생할 수 있다.
      */}
      {current && currentEffect !== 'NONE' ? (
        <LevelEffectStage
          key={current.eventId}
          level={effectLevel}
          multiplier={combo.multiplier}
          theme={themeName}
          leaving={leaving}
          withMascot={!currentSticker}
          light={lightEffects}
        />
      ) : null}

      {/* 콤보 배지. 재생 중이 아니어도 최고 기록을 잠깐 보여 준다. */}
      <ComboBadge combo={combo.combo} />

      {/*
        가장자리 여백. 카드형은 작은 배너라 24px 이면 충분하지만, 배경 없는 큰 글씨는
        화면 끝에 글자가 닿으면 잘려 보인다(방송 프로그램마다 가장자리를 조금씩 자른다).
        1920 기준 72px 을 둔다.
      */}
      <div className={`relative z-20 flex h-full w-full ${plainTheme ? 'p-[72px]' : 'p-6'} ${align}`}>
        {shown && bannerOf(shown) ? (
          // 배치 미세 조정은 배너(와 그 위 캐릭터)에만 적용한다.
          // 파티클은 화면 전체 연출이라 함께 움직이면 어색하다.
          <div
            ref={bannerBoxRef}
            className={`flex flex-col gap-0 ${sampleMode ? 'donation-preview max-w-full' : ''} ${plainTheme ? 'items-start' : 'items-center'}`}
            style={{
              transform: overlayLayoutTransform(activeLayout),
              transformOrigin: 'center',
              ...(sampleMode && { '--donation-layout-scale': activeLayout.scalePct / 100 }),
            } as React.CSSProperties}
          >
            {plainTheme ? (
              /*
                배경 없는 큰 글씨. 캐릭터는 글자 **왼쪽**에 나란히 들어간다
                (배너 위에 크게 얹으면 세로로 길어져 방송 화면을 가로지른다).
              */
              <PlainDonationAlert
                key={shown.eventId}
                payload={shown}
                leaving={Boolean(current) && leaving}
                maxMessageLen={shown.maxMessageLen ?? maxMessageLen}
                theme={plainTheme}
                textAnim={activeTextAnim}
                sticker={sticker}
                studioSample={sampleMode}
              />
            ) : (
              <>
                {sticker}
                <DonationCard
                  key={shown.eventId}
                  payload={shown}
                  leaving={Boolean(current) && leaving}
                  maxMessageLen={shown.maxMessageLen ?? maxMessageLen}
                  theme={themeName}
                  textAnim={activeTextAnim}
                />
              </>
            )}
          </div>
        ) : sticker}
      </div>

      {/*
        디버그 배지는 단독 창에서만 그린다.
        스튜디오 미리보기(iframe) 안에서는 부모가 같은 값을 툴바에 보여 주므로 중복이고,
        축소 캔버스 안에 그리면 위치가 어긋난다(위 주석 참고).
        body 로 옮겨 그려 축소 캔버스의 transform 밖에 두므로 항상 창의 왼쪽 위에 붙는다.
      */}
      {debug && standalone ? (
        <Portal>
          <span
            className={`fixed left-3 top-3 z-[100] rounded-md px-2 py-1 text-[11px] font-semibold text-white ${
              link.phase === 'connected' ? 'bg-ink-900/80' : 'bg-danger-500/85'
            }`}
          >
            {linkLabel(link)} · 대기 {queueLen} · 테마 {themeName}
            {current?.tierLabel ? ` · ${current.tierLabel}` : ''}
          </span>
        </Portal>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ 알림 배너

/**
 * 배경 없는 큰 글씨 알림 (기본 · 미니멀 · 네온).
 *
 * 왜 이렇게 만드나
 * ----------------
 * 방송 화면에 상자를 깔면 그 안의 장면이 가려진다. 투네이션·트윕·스트림엘리먼트가
 * 모두 **글자만** 얹는 이유다. 도네이도도 같은 방식으로 맞춘다.
 *
 * 크기 기준
 * ---------
 * 이 화면은 항상 **1920x1080 캔버스** 위에 그려진다(방송용은 OBS 소스가 그 크기,
 * 미리보기는 OverlayCanvas 가 그 크기로 그린 뒤 축소). 그래서 px 를 그대로 쓰면 된다.
 * 시청자 상당수가 휴대폰으로 보므로, 1920 기준 64px 은 6인치 화면에서 겨우 읽히는 크기다.
 * 더 키우고 싶으면 [위치·크기 조정]의 크기 슬라이더(50~150%)를 쓰면 된다 —
 * 이 배너 전체가 그 배율로 함께 커진다.
 *
 * 가독성
 * ------
 * 배경 판이 없으므로 밝은 장면 위에서 흰 글자가 사라진다. 글자마다 테두리를 두르고
 * (paint-order 로 획이 얇아지지 않게), 그 위에 그림자를 얹어 어두운 장면도 대비를 준다.
 */
function PlainDonationAlert({
  payload,
  leaving,
  maxMessageLen,
  theme,
  textAnim,
  sticker,
  studioSample,
}: {
  payload: OverlayPayload;
  leaving: boolean;
  maxMessageLen: number;
  theme: Exclude<OverlayTheme, 'CARD'>;
  /** 등장 애니메이션. 크리에이터 설정(또는 금액 레벨 자동)에서 정해진 값. */
  textAnim: ResolvedTextAnim;
  sticker: React.ReactNode;
  studioSample: boolean;
}) {
  const p = PLAIN_THEMES[theme];
  const amountText = payload.amount ? `${formatNumber(BigInt(payload.amount))}원` : '';
  const message =
    payload.message.length > maxMessageLen ? `${payload.message.slice(0, maxMessageLen)}...` : payload.message;

  /**
   * 첫 줄을 색이 다른 조각으로 나눠 둔다.
   * 타이핑 효과는 이 조각들을 앞에서부터 잘라 쓴다(금액 색을 지키면서 한 글자씩 나온다).
   */
  const headline: TextSegment[] = [
    { text: payload.donorName },
    { text: '님이 ' },
    ...(amountText ? [{ text: amountText, color: p.accent }, { text: '을 ' }] : []),
    { text: '후원하셨습니다' },
  ];

  const typing = textAnim === 'TYPEWRITER' && !leaving;
  const headlineLen = segmentsLength(headline);
  // 첫 줄을 다 찍은 뒤 메시지로 이어진다.
  const revealed = useTypewriter(headlineLen + message.length, typing);
  const shownHeadline = typing ? sliceSegments(headline, revealed) : headline;
  const shownMessage = typing ? message.slice(0, Math.max(0, revealed - headlineLen)) : message;

  /** 글자 테두리. 두 줄로 나눠 두면 제목·본문이 같은 규칙을 쓴다. */
  const outline: React.CSSProperties | undefined = studioSample ? undefined : {
    WebkitTextStrokeWidth: `${p.strokeWidth}px`,
    WebkitTextStrokeColor: p.stroke,
    paintOrder: 'stroke fill',
    textShadow: p.shadow,
  };

  return (
    <div
      className={`flex max-w-[1340px] items-start gap-6 ${
        leaving ? 'animate-tornado-out' : TEXT_ANIM_CLASS[textAnim]
      }`}
    >
      {/* 캐릭터는 첫 줄 왼쪽에 붙는다. 없는 효과(파티클 계열)면 아무것도 오지 않는다. */}
      {sticker}

      {/* 글자 칸을 캐릭터 배경·소품보다 위에 그린다(OV-2). 소품이 첫 글자를 가리지 않는다. */}
      <div className="relative z-10 min-w-0 flex-1">
        {payload.isTest ? (
          <span className="mb-2 inline-block rounded-lg bg-black/55 px-3 py-1 text-[26px] font-black text-white">
            테스트
          </span>
        ) : null}

        <p
          className="donation-headline break-keep text-[64px] font-black leading-[1.18] tracking-[-0.01em]"
          style={{ ...outline, color: p.text }}
        >
          {shownHeadline.map((seg, i) => (
            // 금액만 색을 달리한다. 시선이 먼저 가야 하는 정보다.
            <span key={i} style={seg.color ? { color: seg.color } : undefined}>
              {seg.text}
            </span>
          ))}
        </p>

        {message ? (
          /*
            메시지는 **세 줄까지만** 보여 준다. 글자가 커진 만큼 긴 메시지는 방송 화면을
            통째로 덮는다. 넘치는 부분은 말줄임으로 끊는다(글자 수 상한과는 별개다 —
            짧은 글도 줄바꿈이 많으면 길어지기 때문이다).
            타이핑 중에는 아직 안 나온 글자가 있어도 줄이 튀지 않도록 자리를 미리 잡아 둔다.
          */
          <p
            className="donation-message mt-3 line-clamp-3 break-keep text-[46px] font-extrabold leading-[1.3]"
            style={{
              ...outline,
              WebkitTextStrokeWidth: outline ? `${p.strokeWidth - 2}px` : undefined,
              color: p.message,
            }}
          >
            {shownMessage}
          </p>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------- 카드형(예전 기본)

function DonationCard({
  payload,
  leaving,
  maxMessageLen,
  theme,
  textAnim,
}: {
  payload: OverlayPayload;
  leaving: boolean;
  maxMessageLen: number;
  theme: OverlayTheme;
  textAnim: ResolvedTextAnim;
}) {
  const t = THEME_CLASSES[theme];
  const amountText = payload.amount ? `${formatNumber(BigInt(payload.amount))}원` : '';
  const fullMessage =
    payload.message.length > maxMessageLen ? `${payload.message.slice(0, maxMessageLen)}...` : payload.message;

  // 카드형도 같은 규칙을 따른다. 타이핑은 한 줄 문장 + 메시지 순서로 찍힌다.
  const headline = `${payload.donorName}님이 ${amountText ? `${amountText}을 ` : ''}후원하셨습니다`;
  const typing = textAnim === 'TYPEWRITER' && !leaving;
  const revealed = useTypewriter(headline.length + fullMessage.length, typing);
  const shownHeadline = typing ? headline.slice(0, revealed) : headline;
  const message = typing ? fullMessage.slice(0, Math.max(0, revealed - headline.length)) : fullMessage;

  return (
    <div
      className={`donation-card relative w-[420px] max-w-full rounded-[18px] border px-5 py-4 ${t.card} ${
        leaving ? 'animate-tornado-out' : TEXT_ANIM_CLASS[textAnim]
      }`}
    >
      {payload.isTest ? (
        <span className={`absolute right-3 top-3 rounded-md px-2 py-0.5 text-[10px] font-bold ${t.test}`}>
          테스트
        </span>
      ) : null}

      <div className="flex items-center gap-3">
        <TornadoSwirl className={t.swirl} />
        <div className="min-w-0 flex-1">
          <p className={`donation-headline truncate text-[16px] font-extrabold leading-tight tracking-tight ${t.title}`}>
            {shownHeadline}
          </p>
          {fullMessage ? (
            <p className={`donation-message mt-1.5 break-words text-[13px] leading-snug ${t.message}`}>{message}</p>
          ) : null}
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between">
        <ThanksSticker variant={effectOf(payload)} className={t.sticker} />
        <span className={`text-[11px] font-semibold tracking-[0.16em] ${t.footer}`}>DONAIDO</span>
      </div>
    </div>
  );
}

/** 회오리 라인 애니메이션 */
function TornadoSwirl({ className }: { className: string }) {
  return (
    <span className={`grid h-12 w-12 shrink-0 place-items-center rounded-xl ${className}`}>
      <svg
        width={30}
        height={30}
        viewBox="0 0 32 32"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        className="animate-tornado-spin"
        aria-hidden
      >
        <path d="M5 7h22" />
        <path d="M8 12h16" />
        <path d="M11 17h10" />
        <path d="M13.5 22h5" />
        <path d="M15.5 26.5h1.5" />
        <path d="M24 12c0 6-4.5 9.5-8 14.5" opacity="0.45" />
      </svg>
    </span>
  );
}

/** 감사 스티커 (라인 배지) */
function ThanksSticker({ variant, className }: { variant: string; className: string }) {
  const label = variant === 'SIMPLE' ? '고맙습니다' : '감사합니다';
  return (
    <span
      className={`animate-thanks-bounce inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-[13px] font-bold ${className}`}
    >
      <svg
        width={18}
        height={18}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden
      >
        <path d="M12 20.5 4.8 13.3a4.4 4.4 0 0 1 6.2-6.2l1 1 1-1a4.4 4.4 0 0 1 6.2 6.2Z" />
        <path d="M8.5 10.5h2" opacity="0.5" />
      </svg>
      {label}
    </span>
  );
}
