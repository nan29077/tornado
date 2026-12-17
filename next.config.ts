import type { NextConfig } from "next";

/**
 * 이 빌드에서 터널 주소를 신뢰해도 되는가.
 *
 * **예전에는 `NODE_ENV !== 'production'` 으로만 판단했다.** 그런데 로컬 미리보기
 * (1_미리보기실행.bat → tools/preview.mjs)는 개발 서버가 아니라 **프로덕션 빌드**로 뜬다.
 * 그래서 이 예외가 정작 필요한 곳에서 통째로 꺼져 있었다.
 *
 * 무슨 일이 벌어지나
 *  - Next 는 서버 액션 요청의 Origin 헤더와 Host 헤더가 다르면 **500 으로 거부**한다.
 *  - Cloudflare 터널을 거치면 Origin 은 `https://xxx.trycloudflare.com`, Host 는
 *    터널 설정에 따라 `localhost:3025` 로 바뀌어 들어올 수 있다. 그러면 전부 거부된다.
 *  - 거부돼도 화면에는 아무 문구도 뜨지 않는다. [테스트 후원 보내기]를 눌러도
 *    **아무 반응이 없는 것처럼** 보인다. 실제로 신고된 증상이 이것이다.
 *
 * 그래서 판단 기준을 "개발 모드인가"가 아니라 **"내 컴퓨터에서 도는 미리보기인가"** 로 바꾼다.
 * tools/preview.mjs 가 빌드와 실행 양쪽에 TORNADO_LOCAL_PREVIEW=1 을 넣어 준다.
 * 진짜 운영 배포에는 이 표시가 없으므로 예외도 걸리지 않는다.
 */
const isLocalPreview = process.env.TORNADO_LOCAL_PREVIEW === '1';
const allowTunnelOrigins = isLocalPreview || process.env.NODE_ENV !== 'production';

/**
 * 신뢰할 출처 목록.
 * 터널 주소는 실행할 때마다 앞부분이 바뀌므로 와일드카드로 둔다.
 * 사내망 IP 등으로 접속해야 하면 PREVIEW_ALLOWED_ORIGINS 에 쉼표로 나열한다.
 *   예) PREVIEW_ALLOWED_ORIGINS="192.168.0.10:3025,*.ngrok-free.app"
 */
const TUNNEL_ORIGINS = [
  '*.trycloudflare.com',
  '*.ngrok-free.app',
  '*.loca.lt',
  ...(process.env.PREVIEW_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean),
];

const nextConfig: NextConfig = {
  /**
   * 화면 오류 안내(src/app/error.tsx)에서 개발자용 점검 목록을 **로컬에서만** 보이게 하는 표식.
   * 빌드 시점 값이 번들에 들어간다. 운영 빌드(APP_ENV=prod 또는 미설정)에서는 항상 '0' 이다.
   */
  env: {
    NEXT_PUBLIC_DEV_DIAGNOSTICS: (process.env.APP_ENV ?? '').trim().toLowerCase() === 'local' ? '1' : '0',
  },
  /**
   * 개발 모드 좌측 하단 "N Issue" 배지 비활성화.
   *
   * 배지가 보고하던 유일한 이슈는 브라우저 확장 프로그램이 Next 내부 요소에
   * style 속성을 주입해 생기는 하이드레이션 불일치로, 앱 코드 문제가 아님을
   * 확인했다(무확장 브라우저에서는 콘솔 오류 0건).
   * 실제 런타임 오류는 배지와 무관하게 개발 오버레이(전체 화면)로 계속 표시된다.
   * 이 설정은 개발 모드에만 영향을 주며 프로덕션 빌드에는 아무 효과가 없다.
   */
  devIndicators: false,

  /** 응답에 X-Powered-By: Next.js 를 붙이지 않는다 (12차 점검, 사용 기술 노출 최소화) */
  poweredByHeader: false,

  /**
   * Cloudflare 터널(trycloudflare.com) 등 외부 URL로 dev 서버에 접근할 때
   * Next.js 16 이 RSC 페이로드 요청을 차단해 React hydration 이 실패하는 문제 방지.
   * allowedDevOrigins 에 추가된 호스트는 dev 서버가 신뢰하는 출처로 인식한다.
   * 이 설정은 개발 모드에만 적용되며 프로덕션 빌드에는 아무 효과가 없다.
   */
  allowedDevOrigins: TUNNEL_ORIGINS,

  /**
   * 위 allowedDevOrigins 는 화면 데이터(RSC) 요청만 풀어 준다.
   * **서버 액션은 별도의 출처(CSRF) 검사를 거치고**, 그 예외는 여기서만 지정할 수 있다.
   * 이게 없으면 터널 주소로 접속했을 때 [테스트 후원 보내기] 같은 서버 액션 요청이
   * Next.js 단계에서 거부되어, 화면에는 아무 반응도 없이 동작하지 않는 것처럼 보인다.
   *
   * 개발 모드에서만 켠다. 운영에서는 실제 도메인만 정상 출처이므로 예외를 두지 않는다.
   * (터널 주소를 운영에서까지 신뢰하면 남의 터널에서 서버 액션을 부를 수 있다)
   */
  ...(allowTunnelOrigins
    ? {
        experimental: {
          serverActions: {
            allowedOrigins: TUNNEL_ORIGINS,
          },
        },
      }
    : {}),

  /**
   * 컨테이너 배포(ECS/Fargate)에서는 standalone 출력을 쓴다.
   * node_modules 전체를 이미지에 싣지 않아 이미지가 작아지고 콜드스타트가 빨라진다.
   *
   * 다만 standalone 빌드는 `next start` 로 실행할 수 없고
   * `node .next/standalone/server.js` 로 띄워야 한다.
   * 로컬 미리보기(1_미리보기실행.bat → npm run start)를 깨뜨리지 않도록
   * 빌드 시 NEXT_OUTPUT=standalone 을 준 경우에만 켠다.
   *
   *   운영 도커 빌드: NEXT_OUTPUT=standalone npm run build
   *                  → node .next/standalone/server.js
   *   로컬 미리보기 : npm run build && npm run start (지금까지와 동일)
   */
  ...(process.env.NEXT_OUTPUT === 'standalone' ? { output: 'standalone' as const } : {}),

  /**
   * 보안 응답 헤더.
   *
   * Next.js 는 이 헤더들을 기본으로 붙이지 않는다. 그래서 예전에는 관리자·스튜디오 화면을
   * 남의 페이지에 투명한 iframe 으로 겹쳐 두고 로그인 상태의 관리자에게 승인·정지·정산 확정·
   * 권한 변경 버튼을 누르게 만드는 클릭재킹이 가능했다.
   * 서버 액션의 동일 출처 검사는 교차 출처 *요청* 을 막지만, 정상 출처 안에서 일어나는
   * *클릭* 은 막지 못한다. 프레임 자체를 거부해야 닫힌다.
   */
  async headers() {
    const base = [
      { key: 'X-Content-Type-Options', value: 'nosniff' },
      { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
      { key: 'X-Frame-Options', value: 'DENY' },
      { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
      // 위치·카메라는 쓰지 않는다. 마이크는 팬챗 음성 메시지 녹음(크리에이터 스튜디오)에서만 같은 출처로 허용한다 (2026-11-18).
      { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=(), payment=()' },
    ];

    // HTTPS 로 서비스할 때만 HSTS 를 붙인다. 로컬(http) 에 붙이면 브라우저가
    // localhost 를 https 로 강제 기억해 개발이 막힌다.
    if (process.env.NODE_ENV === 'production' && (process.env.APP_BASE_URL ?? '').startsWith('https://')) {
      base.push({ key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' });
    }

    return [
      {
        // 오버레이를 제외한 모든 경로.
        // 한 경로에 규칙 두 개가 겹치면 같은 헤더가 두 줄로 나가므로,
        // 예외 경로는 매칭 단계에서 빼 둔다.
        source: '/((?!overlay/).*)',
        headers: base,
      },
      /**
       * 정적 이미지 캐시 (2026-12-17 12차).
       * Next 는 public/ 파일에 max-age=0 을 붙여, 방문할 때마다 캐릭터·배너·스티커를 서버에 다시 확인했다.
       * 이 폴더들의 그림은 바꿀 때 파일 이름(-v2, -v3 …)을 바꾸는 규칙이라 하루 동안 그대로 쓰게 한다.
       * 같은 이름으로 덮어써도 최대 하루(그 뒤 일주일은 백그라운드 재확인) 안에 새 그림으로 바뀐다.
       */
      ...['/avatars/:path*', '/banners/:path*', '/stickers/:path*', '/site-images/:path*', '/assets/:path*'].map((source) => ({
        source,
        headers: [{ key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' }],
      })),
      {
        /**
         * 오버레이만 예외.
         * OBS·PRISM 브라우저 소스와 스튜디오 미리보기 iframe 이 이 화면을 감싸므로
         * 프레임을 막으면 방송 화면이 나오지 않는다.
         * 대신 이 경로에는 상태를 바꾸는 조작 버튼이 없어 클릭재킹의 표적이 되지 않고,
         * 접근은 오버레이 토큰으로 따로 통제한다.
         *
         * 토큰이 URL 쿼리에 실리므로 리퍼러는 아예 보내지 않는다.
         */
        source: '/overlay/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'Content-Security-Policy', value: 'frame-ancestors *' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=()' },
        ],
      },
    ];
  },
};

export default nextConfig;
