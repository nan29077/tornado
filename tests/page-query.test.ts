import { describe, expect, it } from 'vitest';
import { firstQueryValue, historyPage } from '@/lib/page-query';

describe('공개 페이지의 쿼리 값', () => {
  it('검색어와 탭 이름은 중복돼도 첫 값만 문자열로 읽는다', () => {
    expect(firstQueryValue(['첫 검색어', '두 번째 검색어'])).toBe('첫 검색어');
    expect(firstQueryValue(['', 'shop'])).toBe('');
    expect(firstQueryValue('video')).toBe('video');
    expect(firstQueryValue([])).toBe('');
    expect(firstQueryValue(undefined)).toBe('');
  });

  it('후원 및 결제 내역의 유효한 페이지 안에서만 조회한다', () => {
    expect(historyPage(['2', '3'], 41, 20)).toEqual({ page: 2, lastPage: 3, skip: 20 });
    expect(historyPage('9'.repeat(400), 41, 20)).toEqual({ page: 3, lastPage: 3, skip: 40 });
    expect(historyPage('3', 40, 20)).toEqual({ page: 2, lastPage: 2, skip: 20 });
    expect(historyPage('2', 0, 20)).toEqual({ page: 1, lastPage: 1, skip: 0 });
    for (const raw of [undefined, '0', '-1', '2.5', '2abc']) {
      expect(historyPage(raw, 120, 20)).toEqual({ page: 1, lastPage: 6, skip: 0 });
    }
  });
});
