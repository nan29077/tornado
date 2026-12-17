import type { MetadataRoute } from 'next';

/** 휴대폰 홈 화면에 추가할 때 쓰는 앱 정보 (2026-12-17 12차) */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: '도네이도 DONAIDO',
    short_name: '도네이도',
    description: '문자 한 통으로 크리에이터를 응원하는 후원 플랫폼',
    start_url: '/',
    display: 'standalone',
    background_color: '#fff9ec',
    theme_color: '#fbb914',
    lang: 'ko',
    icons: [
      { src: '/donaido-icon-v4.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      { src: '/apple-touch-icon-v4.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
    ],
  };
}
