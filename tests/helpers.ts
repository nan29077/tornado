import { prisma } from '@/server/db';
import { newId } from '@/lib/id';
import { encrypt, phoneHash, maskPhone, maskSecret, generateToken, tokenHash } from '@/lib/crypto';
import { resetMockPaymentState } from '@/server/adapters/payment';
import { clearMockOutbox } from '@/server/adapters/mt';
import { setMockLive } from '@/server/adapters/youtube';
import { clearMtTemplateOverrideCache } from '@/server/services/mt-templates';
import { invalidateYouTubeSettingsCache } from '@/server/services/youtube-settings';

/** 테스트마다 DB 를 비운다. 순서는 FK 역순. */
export async function resetDb() {
  const tables = [
    'admin_audit_log', 'webhook_log', 'consent_record', 'notification', 'report',
    'youtube_chat_delivery', 'youtube_broadcast', 'youtube_connection',
    'overlay_event', 'overlay_setting', 'tts_setting',
    'settlement_ledger', 'settlement_request', 'settlement_account', 'fee_policy',
    'payment_attempt', 'payment_transaction', 'refund',
    'donation_status_log', 'secure_link', 'mt_outbound_message', 'donation',
    'mo_inbound_message', 'donation_counter', 'risk_detection', 'blocked_donor',
    'creator_fan_account', 'donor_creator_link', 'payment_method_token', 'payment_registration', 'donor_profile',
    'creator_mo_number', 'creator_code', 'banned_word', 'donation_limit_policy', 'creator_profile',
    'admin_profile', 'user_session', 'app_user', 'terms_version', 'idempotency_key',
    'content_post', 'banner', 'system_setting',
    /**
     * MT 커스텀 본문. 이 표가 빠져 있어서 한 테스트가 저장한 문구가 다음 테스트까지 살아남았다.
     * (발송 문구는 전역 상태라 한 번 새면 관련 없는 테스트가 이유 없이 깨진다)
     */
    'mt_message_template',
    // 도네이도 샵 · 상품/주문 (2026-11-17)
    'referral_commission', 'purchase_order_item', 'purchase_order', 'order_claim', 'shop_order_item', 'shop_order',
    'shop_payment', 'cart_item', 'member_address', 'product_wish', 'creator_product', 'creator_commission',
    'creator_product_commission', 'product_image', 'product_variant', 'product', 'supplier',
    'creator_channel', 'member_follow', 'shop_video',
    // 팬투표 · 팬챗 (2026-11-17)
    'vote_cast', 'vote_tally', 'vote_period_result', 'vote_round_candidate', 'vote_round',
    'vote_ticket_ledger', 'vote_ticket_lot', 'vote_ticket_order', 'vote_ticket_product', 'offerwall_reward',
    'talk_session_message', 'talk_session', 'talk_slot_rule', 'talk_report', 'talk_block', 'talk_read_state',
    'talk_message', 'talk_subscription', 'talk_room', 'creator_engagement_policy',
    // 팬챗 · 팬투표 고도화 (2026-11-18)
    'talk_reaction', 'talk_letter', 'talk_bundle_order', 'fan_profile', 'vote_attendance', 'vote_mission_claim', 'vote_share_log',
    'vote_referral', 'fan_badge', 'vote_cheer', 'vote_reward_policy', 'vote_reward_grant', 'vote_support', 'vote_support_contribution',
    'creator_anniversary',
    // 영상 상품 스티커 · YouTube Data API 수집 (2026-11-18)
    'video_product_tag', 'youtube_api_video', 'youtube_api_channel',
  ];
  // 정산 원장은 append-only 트리거로 DELETE 가 막혀 있으므로 트리거를 잠시 끈다.
  await prisma.$executeRawUnsafe('ALTER TABLE settlement_ledger DISABLE TRIGGER settlement_ledger_append_only');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${tables.map((t) => `"${t}"`).join(', ')} CASCADE`);
  await prisma.$executeRawUnsafe('ALTER TABLE settlement_ledger ENABLE TRIGGER settlement_ledger_append_only');

  resetMockPaymentState();
  // 유튜브 연동 설정은 5초 캐시가 있다. system_setting 을 비운 뒤 이전 값이 남지 않게 한다 (2026-12-01)
  invalidateYouTubeSettingsCache();
  clearMockOutbox();
  setMockLive(true);
  // 커스텀 본문은 발송 경로에서 30초 캐싱된다. 표를 비웠으면 캐시도 함께 비워야 한다.
  clearMtTemplateOverrideCache();
}

export interface Fixture {
  creatorId: string;
  /** 후원 페이지 주소(/c/{code})에 쓰이는 크리에이터 코드 */
  creatorCode: string;
  creatorUserId: string;
  moNumber: string;
  donorPhone: string;
  donorId?: string;
}

export async function seedBasics(options: { paymentMode?: 'CONFIRM_LINK' | 'DIRECT_TRIGGER' } = {}) {
  await prisma.donationLimitPolicy.create({ data: { id: newId(), scope: 'GLOBAL' } });
  await prisma.feePolicy.create({
    data: { id: newId(), scope: 'GLOBAL', pgFeeRate: '0.018', platformFeeRate: '0.15' },
  });
  // ALLOW_DIRECT_TRIGGER=true 만으로는 DIRECT_TRIGGER 가 열리지 않는다(M-3).
  // 테스트에서도 이 경로를 검증하므로 DB 서면승인 레코드를 함께 넣어 둔다.
  await prisma.systemSetting.upsert({
    where: { key: 'financial_direct_trigger_written_approval' },
    create: { key: 'financial_direct_trigger_written_approval', value: { approved: true, documentRef: 'TEST-FIXTURE' } },
    update: { value: { approved: true, documentRef: 'TEST-FIXTURE' } },
  });

  for (const t of ['TERMS_SERVICE', 'PRIVACY', 'E_FINANCE', 'WITHDRAWAL_AGREE', 'AGE_CONFIRM'] as const) {
    await prisma.termsVersion.create({
      data: {
        id: newId(), type: t, version: '1.0', title: `${t} 약관`, content: '테스트 약관',
        required: true, effectiveFrom: new Date('2026-01-01'),
      },
    });
  }

  const user = await prisma.user.create({
    data: { id: newId(), email: `creator-${newId()}@test.kr`, name: '테스트크리에이터', role: 'CREATOR' },
  });
  const creator = await prisma.creatorProfile.create({
    data: {
      id: newId(), userId: user.id, code: `TOR-${newId().slice(-4)}`, displayName: '테스트크리에이터',
      status: 'APPROVED', donationAmount: 3000n,
      paymentMode: options.paymentMode ?? 'DIRECT_TRIGGER',
    },
  });

  const moNumber = '168812341001';
  await prisma.creatorMoNumber.create({
    data: {
      id: newId(), phoneNumber: moNumber, mode: 'DEDICATED', status: 'ASSIGNED',
      creatorId: creator.id, providerId: 'mock', assignedAt: new Date(),
    },
  });

  const overlayToken = generateToken(16);
  await prisma.overlaySetting.create({
    data: {
      id: newId(), creatorId: creator.id,
      tokenHash: tokenHash(overlayToken), tokenMasked: maskSecret(overlayToken),
    },
  });
  await prisma.ttsSetting.create({ data: { id: newId(), creatorId: creator.id } });
  await prisma.youTubeConnection.create({
    data: {
      id: newId(), creatorId: creator.id, channelId: 'UCtest', channelTitle: '테스트채널',
      accessTokenEnc: encrypt('mock-access-token'), refreshTokenEnc: encrypt('mock-refresh-token'),
      scope: 'https://www.googleapis.com/auth/youtube.force-ssl',
      expiresAt: new Date(Date.now() + 3600_000), status: 'CONNECTED',
    },
  });
  await prisma.settlementAccount.create({
    data: {
      id: newId(), creatorId: creator.id, bankCode: '004', bankName: 'KB국민은행',
      accountEnc: encrypt('11122233344455'), accountTail4: '4455',
      holderNameEnc: encrypt('테스트'), holderMasked: '테*트', verified: true, verifiedAt: new Date(),
    },
  });

  return {
    creatorId: creator.id,
    creatorCode: creator.code,
    creatorUserId: user.id,
    moNumber,
    donorPhone: '01012345678',
  } as Fixture;
}

/** 계좌 등록이 완료된 후원자를 만든다. */
export async function seedRegisteredDonor(phone = '01012345678') {
  const donor = await prisma.donorProfile.create({
    data: {
      id: newId(), phoneHash: phoneHash(phone), phoneEnc: encrypt(phone),
      phoneMasked: maskPhone(phone), displayName: '테스트후원자',
      ageVerified: true, registeredAt: new Date(),
      onboardingStatus: 'REGISTERED',
    },
  });
  await prisma.paymentMethodToken.create({
    data: {
      id: newId(), donorId: donor.id, provider: 'mock',
      billKeyEnc: encrypt('MOCKBILL-TEST-4455'), billKeyHint: maskSecret('MOCKBILL-TEST-4455'),
      bankCode: '004', bankName: 'KB국민은행', accountTail4: '4455',
    },
  });
  return donor;
}

/**
 * 후원을 **정산 보류 기간이 지난 상태**로 만든다.
 *
 * `getSettlementSummary` 는 결제일 기준 영업일 5일이 지나야 정산 가능액에 넣는다
 * (`computeHoldingAmount`). 그래서 방금 만든 후원은 전액 보류되어 `available` 이 0 이다.
 * 정산 요청·승인·이체·지급 흐름을 검증하는 테스트는 보류 규칙을 확인하려는 것이 아니라
 * 그 다음 단계를 보려는 것이므로, 결제일을 충분히 과거로 돌려 "정산일이 지난 후원"을 만든다.
 *
 * 보류 규칙 자체(영업일 5일·주말·공휴일 병합)는 `settlement-schedule.test.ts` 가 따로 검증한다.
 * 되돌리는 기간은 조회 창(HOLDING_LOOKBACK_DAYS=40일) 안쪽으로 잡아, 보류 계산이
 * 이 후원을 **실제로 훑고도** 성숙했다고 판정하는 경로를 지나게 한다.
 */
export async function matureDonations(creatorId: string, daysAgo = 30) {
  await prisma.donation.updateMany({
    where: { creatorId, paidAt: { not: null } },
    data: { paidAt: new Date(Date.now() - daysAgo * 86_400_000) },
  });
}

let seq = 0;
export function moPayload(input: {
  to: string;
  from?: string;
  text?: string;
  messageId?: string;
  receivedAt?: Date;
}) {
  seq += 1;
  return {
    messageId: input.messageId ?? `MO-TEST-${Date.now()}-${seq}`,
    to: input.to,
    from: input.from ?? '01012345678',
    text: input.text ?? '오늘 방송 재미있어요',
    type: 'SMS',
    receivedAt: (input.receivedAt ?? new Date()).toISOString(),
  };
}
