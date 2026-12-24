// 비로그인 상태의 /api/health 는 DB와 캐시 결과를 합친 { ok }만 반환한다.
// 503, 로그인 리디렉션, 컴파일 도중의 HTML 응답은 아직 준비되지 않은 상태다.
export async function isServerReady(baseUrl, timeoutMs = 3000) {
  try {
    const response = await fetch(new URL('/api/health', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'error',
    });
    return response.ok && (await response.json())?.ok === true;
  } catch {
    return false;
  }
}
