-- ---------------------------------------------------------------------------
-- 팬 귀속 정리 (12차 점검, 2026-12-17)
--
-- 샵 화면을 열기만 해도 팬으로 귀속하던 규칙 때문에, 관리자와 크리에이터 본인이
-- 팬(가입만 한 팬)·유입 실적으로 잘못 잡힌 행을 지운다.
--   * 관리자 계정의 팬 소속 · 유입 크리에이터 기록
--   * 크리에이터 본인이 자기 채널의 팬·유입으로 잡힌 기록
--   * 크리에이터가 된 뒤(크리에이터 프로필이 생긴 뒤) 다른 채널 샵을 둘러보다 생긴 팬 소속
-- 일반회원의 기록, 크리에이터로 전환한 회원이 전환 전에 남긴 다른 채널 기록은 그대로 둔다.
-- 문자후원으로 생긴 링크(joined_via = 'DONATION')는 건드리지 않는다.
-- ---------------------------------------------------------------------------

DELETE FROM "creator_fan_account" f
USING "app_user" u
WHERE u."id" = f."user_id" AND u."role" = 'ADMIN';

DELETE FROM "creator_fan_account" f
USING "creator_profile" c
WHERE c."id" = f."creator_id" AND c."user_id" = f."user_id";

DELETE FROM "creator_fan_account" f
USING "creator_profile" c
WHERE c."user_id" = f."user_id" AND f."created_at" >= c."created_at";

UPDATE "app_user" u
SET "signup_creator_id" = NULL
WHERE u."signup_creator_id" IS NOT NULL
  AND (
    u."role" = 'ADMIN'
    OR EXISTS (SELECT 1 FROM "creator_profile" c WHERE c."id" = u."signup_creator_id" AND c."user_id" = u."id")
  );

DELETE FROM "donor_creator_link" l
USING "donor_profile" d, "creator_profile" c
WHERE d."id" = l."donor_id" AND c."id" = l."creator_id"
  AND l."joined_via" = 'SIGNUP' AND d."user_id" IS NOT NULL AND d."user_id" = c."user_id";
