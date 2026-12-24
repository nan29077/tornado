/** Next.js 페이지의 같은 이름 쿼리가 반복되면 URLSearchParams.get처럼 첫 값만 사용한다. */
export function firstQueryValue(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

/** 주소로 받은 페이지가 범위 밖이어도 실제 내역이 있는 마지막 페이지까지만 조회한다. */
export function historyPage(value: string | string[] | undefined, total: number, size: number) {
  const lastPage = Math.max(1, Math.ceil(total / size));
  const raw = firstQueryValue(value);
  const page = /^\d+$/.test(raw) ? Math.min(lastPage, Math.max(1, Number(raw))) : 1;
  return { page, lastPage, skip: (page - 1) * size };
}
