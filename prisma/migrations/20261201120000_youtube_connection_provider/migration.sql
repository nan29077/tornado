-- 2026-12-01 유튜브 연결에 "어떤 어댑터로 만든 연결인지" 기록 (추가만 한다)
-- 지금까지의 연결은 모두 모의(mock) 어댑터로 만들어졌으므로 기본값 'mock' 이 맞다.
ALTER TABLE "youtube_connection" ADD COLUMN "provider" TEXT NOT NULL DEFAULT 'mock';
