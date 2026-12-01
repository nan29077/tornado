import { kv } from '@/server/redis';
import { env } from '@/lib/env';
import { logger } from '@/lib/logger';
import { ptDateKey } from '@/lib/datetime';
import { getYouTubeQuotaConfig } from './youtube-settings';

/**
 * 유튜브 일일 할당량 관리.
 *
 * 반드시 지켜야 하는 세 가지
 *  1. **원자적 가감산.** `get` 뒤에 `set` 하면 동시 후원에서 서로의 증가분을 덮어써
 *     상한이 무력화되고, 구글 쪽 실제 할당량이 먼저 소진돼 403 이 온다.
 *  2. **태평양시 기준.** 구글의 일일 할당량은 PT 자정에 리셋된다. KST 로 세면
 *     PT 하루 안에 우리 카운터만 한 번 더 초기화되어 상한의 최대 두 배를 허용한다.
 *  3. **실패 시 반환.** 선점만 하고 전송이 실패했는데 되돌리지 않으면, 실제로는
 *     한 건도 못 보낸 장애 시간에 예산만 사라진다.
 *
 * 예산 구조
 *  - 전체(dailyQuota) 안에서 소비한다.
 *  - 게임 참여 링크 공유는 별도 하위 예산(shareDailyQuota)을 함께 넘지 못한다.
 *    후원 알림은 시청자 돈이 걸린 기능이므로 공유 버튼 연타가 잠식하지 못하게 한다.
 *  - 크리에이터별 상한(creatorDailyQuota)은 0 이면 적용하지 않는다.
 */

/** 카운터 TTL. PT 일자 키라 최대 24시간 + 여유를 둔다. */
const TTL_SEC = 60 * 60 * 30;

export type QuotaPurpose = 'donation' | 'share' | 'lookup';

export interface QuotaReserveInput {
  cost: number;
  creatorId?: string | null;
  purpose?: QuotaPurpose;
  /**
   * 선점할 때 쓴 PT 날짜 키. 되돌릴 때 **같은 날짜의 카운터**를 내리기 위해 필요하다.
   *
   * 예전에는 선점과 반납이 각각 `ptDateKey()` 를 새로 계산했다. PT 자정을 걸치면
   * (한국 시간 오후 4~5시경) 선점은 D일 카운터를 올리고 반납은 D+1일 카운터를 내려서,
   * D일은 쓰지도 않은 분량이 남아 있고 D+1일은 음수가 되어 하루치 상한이 헐거워졌다.
   * 이 모듈이 지키려는 값이 바로 그 상한이라 그냥 두면 안 된다.
   */
  dayKey?: string;
}

interface Bucket {
  key: string;
  limit: number;
}

/**
 * 하루 전체 상한은 관리자 화면에서 바꿀 수 있다(할당량 증설 승인 뒤 숫자만 고친다, 2026-12-01).
 * 반납(release)은 상한을 보지 않으므로 값이 바뀌어도 카운터가 어긋나지 않는다.
 */
function buckets(input: QuotaReserveInput, dailyQuota: number = env.youtube.dailyQuota): Bucket[] {
  const day = input.dayKey ?? ptDateKey();
  const list: Bucket[] = [{ key: `yt:quota:${day}`, limit: dailyQuota }];
  if (input.purpose === 'share' && env.youtube.shareDailyQuota > 0) {
    list.push({ key: `yt:quota:share:${day}`, limit: env.youtube.shareDailyQuota });
  }
  if (input.creatorId && env.youtube.creatorDailyQuota > 0) {
    list.push({ key: `yt:quota:creator:${input.creatorId}:${day}`, limit: env.youtube.creatorDailyQuota });
  }
  return list;
}

/**
 * 할당량을 선점한다. 상한을 넘으면 이미 올린 카운터를 전부 되돌리고 false 를 돌려준다.
 *
 * "먼저 올리고 넘치면 되돌린다"가 "읽고 판단한 뒤 쓴다"보다 안전하다.
 * 후자는 동시 요청이 서로의 증가분을 못 보지만, 전자는 순간적으로만 초과가 보일 뿐
 * **상한을 넘겨 실제 전송이 나가는 일은 없다.**
 */
export async function reserveYouTubeQuota(input: number | QuotaReserveInput): Promise<boolean> {
  const req: QuotaReserveInput = typeof input === 'number' ? { cost: input } : input;
  if (req.cost <= 0) return true;

  // 이 시점의 PT 날짜를 고정해 호출부에 돌려준다(아래 quotaDayKey). 반납도 같은 날짜를 쓴다.
  if (!req.dayKey) req.dayKey = ptDateKey();
  const { dailyQuota } = await getYouTubeQuotaConfig();
  const list = buckets(req, dailyQuota);
  const applied: Bucket[] = [];
  try {
    for (const b of list) {
      const after = await kv.incrBy(b.key, req.cost, TTL_SEC);
      applied.push(b);
      if (after > b.limit) {
        // 이 버킷을 포함해 지금까지 올린 것을 전부 되돌린다.
        for (const done of applied) await kv.incrBy(done.key, -req.cost, TTL_SEC).catch(() => 0);
        return false;
      }
    }
    return true;
  } catch (e) {
    // 카운터 저장소 장애. 이미 올린 것은 되돌리고, 상한을 알 수 없으므로 보내지 않는다.
    // (전송은 결제와 분리돼 있어 막아도 결제 결과는 그대로다 — fail-closed 가 안전하다)
    for (const done of applied) await kv.incrBy(done.key, -req.cost, TTL_SEC).catch(() => 0);
    logger.warn('유튜브 할당량 카운터 실패로 전송 보류', { message: (e as Error)?.message });
    return false;
  }
}

/** 지금 시점의 PT 날짜 키. 선점과 반납을 같은 날짜로 묶을 때 쓴다. */
export function quotaDayKey(): string {
  return ptDateKey();
}

/**
 * 선점한 할당량을 되돌린다. 전송이 실제로 실패했을 때만 호출한다.
 *
 * **선점할 때 쓴 `dayKey` 를 그대로 넘겨야 한다.** 넘기지 않으면 지금 시각의 PT 날짜로
 * 계산해, PT 자정을 걸친 경우 엉뚱한 날의 카운터를 내린다.
 */
export async function releaseYouTubeQuota(input: number | QuotaReserveInput): Promise<void> {
  const req: QuotaReserveInput = typeof input === 'number' ? { cost: input } : input;
  if (req.cost <= 0) return;
  for (const b of buckets(req)) {
    await kv.incrBy(b.key, -req.cost, TTL_SEC).catch(() => 0);
  }
}

export async function getYouTubeQuotaUsage() {
  const key = `yt:quota:${ptDateKey()}`;
  /**
   * 카운터 저장소(Redis) 장애로 **관리자 화면 전체가 500 이 되면 안 된다.**
   *
   * 이 값은 "오늘 얼마나 썼는가" 를 보여 주는 참고 수치일 뿐이라, 못 읽으면 못 읽었다고
   * 표시하면 된다. 전송을 막는 fail-closed 판정은 `reserveYouTubeQuota` 쪽에 따로 있다.
   * 읽기 실패와 "사용량 0" 은 구분해야 하므로 `usageUnavailable` 로 알린다.
   */
  let raw: Awaited<ReturnType<typeof kv.get>> = null;
  let usageUnavailable = false;
  try {
    raw = await kv.get(key);
  } catch (e) {
    // 키가 없어서 null 인 것(= 오늘 사용량 0)과 읽지 못한 것을 구분한다.
    usageUnavailable = true;
    logger.warn('유튜브 할당량 사용량 조회 실패', { message: (e as Error)?.message });
  }
  const used = Number(raw ?? 0);
  const safeUsed = Number.isFinite(used) ? used : 0;
  const { dailyQuota, insertQuotaCost } = await getYouTubeQuotaConfig();
  return {
    used: safeUsed,
    /** true 이면 카운터 저장소를 읽지 못한 것이다. (사용량 0 과 다르다) */
    usageUnavailable,
    total: dailyQuota,
    insertCost: insertQuotaCost,
    /** 리셋 기준 시간대. 화면에서 "KST 자정"으로 오해하지 않도록 함께 노출한다. */
    resetTimezone: 'America/Los_Angeles' as const,
    remainingMessages: Math.max(0, Math.floor((dailyQuota - safeUsed) / Math.max(1, insertQuotaCost))),
  };
}
