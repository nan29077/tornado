import { usesChoices, usesDonationTotal, usesEntries } from './game-catalog';
import type { GamePublicState } from '@/components/overlay/game-overlay-client';

/** 방송에 표시되는 필드만 투영한다. 작성 중인 정답·키워드·회차 데이터는 전달하지 않는다. */
export function gamePreviewState(creatorId: string, game: {
  id: string; type: string; title: string; items: string[]; config: Record<string, unknown>;
}, joinUrl: string | null, updatedAt = ''): GamePublicState {
  const asStringArray = (v: unknown): string[] => Array.isArray(v) ? v.map(x => String(x ?? '')).filter(Boolean) : [];
  const type = game.type;
  const config = game.config;
  const choices = usesChoices(type) ? asStringArray(config.choices) : [];

  return {
    creatorId,
    gameId: game.id,
    roundId: `sample-${game.id}`,
    type,
    title: game.title,
    status: 'OPEN',
    items: game.items.filter(Boolean),
    destinations: type === 'LADDER' ? asStringArray(config.destinations) : [],
    choices,
    topic: String(config.topic ?? ''),
    question: String(config.question ?? ''),
    counts: usesChoices(type) && choices.length > 0 ? choices.map(() => 0) : null,
    participantCount: 0,
    participantNames: [],
    correctCount: type === 'KEYWORD' ? 0 : null,
    goal: usesDonationTotal(type) ? { target: Number(config.target ?? 0), current: 0 } : null,
    range: type === 'NUMBER_GUESS' ? { min: Number(config.min ?? 0), max: Number(config.max ?? 0) } : null,
    prize: String(config.prize ?? config.reward ?? ''),
    joinUrl,
    joinCode: usesEntries(type) ? 'PREVIEW' : null,
    closesAt: null,
    result: null,
    winners: [],
    updatedAt,
  };
}
