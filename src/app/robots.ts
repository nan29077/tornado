import type { MetadataRoute } from 'next';
import { env, isProd } from '@/lib/env';

/**
 * 검색 로봇 안내 (2026-12-17 12차).
 * - 운영(APP_ENV=prod)이 아니면 전부 막는다. 테스트·스테이징 주소와 더미 데이터가 검색에 잡히지 않게.
 * - 운영에서도 관리자 · 스튜디오 · 마이페이지 · 결제/보안 링크 · 방송 화면은 검색 대상이 아니다.
 */
export default function robots(): MetadataRoute.Robots {
  if (!isProd) return { rules: [{ userAgent: '*', disallow: '/' }] };
  return {
    rules: [
      {
        userAgent: '*',
        allow: '/',
        disallow: ['/admin', '/studio', '/my', '/api/', '/overlay/', '/r/', '/play/', '/game-control', '/mock/', '/admin-invite/', '/reset-password/', '/social-signup'],
      },
    ],
    sitemap: new URL('/sitemap.xml', env.baseUrl).toString(),
  };
}
