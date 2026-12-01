-- 2026-12-01 페이스북 페이지 연결 · 라이브 방송 댓글 송출 (추가만 한다. 기존 테이블은 건드리지 않는다)

-- CreateTable
CREATE TABLE "facebook_connection" (
    "id" TEXT NOT NULL,
    "creator_id" TEXT NOT NULL,
    "provider" TEXT NOT NULL DEFAULT 'mock',
    "page_id" TEXT NOT NULL,
    "page_name" TEXT,
    "page_thumb" TEXT,
    "page_token_enc" TEXT NOT NULL,
    "user_token_enc" TEXT NOT NULL DEFAULT '',
    "scope" TEXT NOT NULL DEFAULT '',
    "chat_enabled" BOOLEAN NOT NULL DEFAULT true,
    "status" "youtube_connection_status" NOT NULL DEFAULT 'CONNECTED',
    "last_error" TEXT,
    "last_checked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "facebook_connection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "facebook_live_video" (
    "id" TEXT NOT NULL,
    "creator_id" TEXT NOT NULL,
    "live_video_id" TEXT NOT NULL,
    "video_id" TEXT,
    "title" TEXT,
    "status" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "ended_at" TIMESTAMPTZ(3),
    "detected_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "facebook_live_video_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "facebook_comment_delivery" (
    "id" TEXT NOT NULL,
    "donation_id" TEXT NOT NULL,
    "live_video_row_id" TEXT,
    "status" "delivery_status" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "provider_comment_id" TEXT,
    "error_code" TEXT,
    "error_message" TEXT,
    "sent_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "facebook_comment_delivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "facebook_connection_creator_id_key" ON "facebook_connection"("creator_id");

-- CreateIndex
CREATE INDEX "facebook_live_video_creator_id_detected_at_idx" ON "facebook_live_video"("creator_id", "detected_at");

-- CreateIndex
CREATE UNIQUE INDEX "facebook_live_video_creator_id_live_video_id_key" ON "facebook_live_video"("creator_id", "live_video_id");

-- CreateIndex
CREATE UNIQUE INDEX "facebook_comment_delivery_donation_id_key" ON "facebook_comment_delivery"("donation_id");

-- CreateIndex
CREATE INDEX "facebook_comment_delivery_status_idx" ON "facebook_comment_delivery"("status");

-- CreateIndex
CREATE INDEX "facebook_comment_delivery_created_at_idx" ON "facebook_comment_delivery"("created_at");

-- AddForeignKey
ALTER TABLE "facebook_connection" ADD CONSTRAINT "facebook_connection_creator_id_fkey" FOREIGN KEY ("creator_id") REFERENCES "creator_profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "facebook_live_video" ADD CONSTRAINT "facebook_live_video_creator_id_fkey" FOREIGN KEY ("creator_id") REFERENCES "creator_profile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "facebook_comment_delivery" ADD CONSTRAINT "facebook_comment_delivery_donation_id_fkey" FOREIGN KEY ("donation_id") REFERENCES "donation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "facebook_comment_delivery" ADD CONSTRAINT "facebook_comment_delivery_live_video_row_id_fkey" FOREIGN KEY ("live_video_row_id") REFERENCES "facebook_live_video"("id") ON DELETE SET NULL ON UPDATE CASCADE;
