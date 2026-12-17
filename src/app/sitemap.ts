import type { MetadataRoute } from 'next';
import { env, isProd } from '@/lib/env';

/**
 * 사이트맵 (2026-12-17 12차). 누구나 볼 수 있는 고정 화면만 담는다.
 * 크리에이터 샵은 승인·정지에 따라 바뀌므로 넣지 않는다(검색 로봇이 메인·방송국에서 링크로 찾아간다).
 * 운영이 아니면 비워 둔다(robots.txt 도 막혀 있다).
 */
export default function sitemap(): MetadataRoute.Sitemap {
  if (!isProd) return [];
  const paths = ['/', '/vote', '/videos', '/talk', '/how-it-works', '/faq', '/notice', '/support', '/terms', '/privacy', '/terms/e-finance', '/vote/hall-of-fame', '/vote/events'];
  return paths.map((p) => ({ url: new URL(p, env.baseUrl).toString(), changeFrequency: p === '/' ? 'daily' : 'weekly', priority: p === '/' ? 1 : 0.6 }));
}
