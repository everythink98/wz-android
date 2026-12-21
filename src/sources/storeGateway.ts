import { createStoreCatalog } from '@/sources/linuxdo/storeCatalog';
import { createStoreOrders } from '@/sources/linuxdo/storeOrders';
import { createStoreRequest, type StoreRequestContext } from '@/sources/linuxdo/storeRequest';

export type { MissingStoreOrder, StoreSubmission } from '@/sources/linuxdo/storeOrders';

export function createStoreGateway(context: StoreRequestContext) {
  const request = createStoreRequest(context);
  return { ...createStoreCatalog(request), ...createStoreOrders(request, context.session?.uid) };
}

export type StoreGateway = ReturnType<typeof createStoreGateway>;
