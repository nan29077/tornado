import { Card, LinkButton, Notice } from '@/components/ui';
import { prisma } from '@/server/db';
import { sellerInfoMissing } from '@/server/services/shop/catalog';
import { PageHeader } from '@/components/layout/console-shell';
import { ActionForm } from '@/components/studio/action-form';
import { ProductFormFields } from '@/components/shop/product-form-fields';
import { saveCreatorProductAction } from '@/app/actions/studio-shop';
import { requireCreator } from '@/server/auth';

export const dynamic = 'force-dynamic';

export default async function StudioNewProductPage() {
  const me = await requireCreator();
  /*
   * (2026-12-17 12차) 판매자 정보가 없으면 상품을 다 채운 뒤에야 "판매자 정보를 먼저 입력해 주세요" 로
   * 거절됐다. 폼을 채우기 전에 먼저 알린다. (저장할 때도 서버가 다시 확인한다)
   */
  const seller = me.creatorId
    ? await prisma.creatorProfile.findUnique({
        where: { id: me.creatorId },
        select: { sellerBizName: true, sellerBizNo: true, sellerCsPhone: true, sellerReturnAddress: true },
      })
    : null;
  const missing = seller ? sellerInfoMissing(seller) : [];
  return (
    <>
      <PageHeader title="직접 상품 등록" description="저장하면 최고관리자 검수를 거쳐 내 샵에만 노출됩니다." />
      {missing.length ? (
        <div className="mb-4">
          <Notice tone="warning" title="판매자 정보를 먼저 입력해 주세요">
            직접 상품을 올리려면 {missing.join(', ')} 이(가) 필요해요. 입력하지 않으면 상품을 저장할 수 없어요.
            <div className="mt-2">
              <LinkButton href="/studio/shop#seller-info" variant="secondary" size="sm">
                판매자 정보 입력하러 가기
              </LinkButton>
            </div>
          </Notice>
        </div>
      ) : null}
      <Card>
        <ActionForm action={saveCreatorProductAction} submitLabel="검수 요청하고 저장">
          <ProductFormFields v={{ status: 'ON_SALE' }} isAdmin={false} />
        </ActionForm>
      </Card>
    </>
  );
}
