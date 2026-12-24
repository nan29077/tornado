import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@/generated/prisma/client';
import { env } from '@/lib/env';

/**
 * Prisma 싱글턴 (Prisma 7 driver adapter 방식).
 * 운영(AWS)에서는 RDS Proxy 또는 PgBouncer 를 경유하고,
 * 마이그레이션은 DIRECT_DATABASE_URL 로 수행한다.
 */
const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

function createClient() {
  const adapter = new PrismaPg({
    connectionString: env.databaseUrl,
    // 서버리스/다중 인스턴스 환경에서는 RDS Proxy 를 함께 사용한다.
    max: Number(process.env.DB_POOL_MAX ?? 10),
    // DB 가 떠 있지 않을 때 요청이 무한 대기하지 않도록 짧게 끊는다.
    // (연결 실패는 화면에 안내로 표시된다)
    connectionTimeoutMillis: Number(process.env.DB_CONNECT_TIMEOUT_MS ?? 5000),
  });
  return new PrismaClient({
    adapter,
    log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error'],
    transactionOptions: {
      // 기본값은 Prisma 기본과 같은 5초다. WASM 기반 격리 테스트 DB만 환경변수로 여유를 준다.
      maxWait: Number(process.env.DB_TRANSACTION_MAX_WAIT_MS ?? 2000),
      timeout: Number(process.env.DB_TRANSACTION_TIMEOUT_MS ?? 5000),
    },
  });
}

export const prisma = globalForPrisma.prisma ?? createClient();

/**
 * 클라이언트(=연결 풀)는 프로세스 안에서 하나만 쓴다 (13차 점검, 2026-12-24).
 *
 * 예전에는 개발 모드에서만 전역에 보관했다. 그런데 프로덕션 빌드는 화면·API 라우트가 서로 다른 번들 조각에서
 * 이 모듈을 따로 불러(redis.ts 의 7차 점검 P1-1 과 같은 이유) **연결 풀이 조각 수만큼** 생긴다. 실제 빌드에서
 * 세 벌이 만들어져 인스턴스 하나가 DB_POOL_MAX 의 최대 3배까지 연결을 열 수 있었다. 배포 가이드는
 * "인스턴스당 DB_POOL_MAX" 로 RDS max_connections 를 나누라고 안내하므로, 그대로 두면 트래픽이 몰릴 때
 * 연결 한도를 넘겨 "too many clients" 로 요청이 실패한다.
 */
globalForPrisma.prisma = prisma;

/**
 * 후원자 단위 직렬화용 advisory lock.
 * 동일 후원자의 동시 결제 요청을 트랜잭션 내에서 직렬화한다.
 */
export async function withAdvisoryLock<T>(
  tx: { $executeRawUnsafe: (q: string, ...v: unknown[]) => Promise<unknown> },
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', key);
  return fn();
}
