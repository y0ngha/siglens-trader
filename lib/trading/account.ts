import { getBroker } from './broker.js';
import type { Broker } from './types.js';

// 호출부는 이 경로만 본다 — 어느 브로커인지는 `getBroker()`가 정한다.
export const getHoldings: Broker['getHoldings'] = (...a) => getBroker().getHoldings(...a);
export const getBuyingPower: Broker['getBuyingPower'] = (...a) => getBroker().getBuyingPower(...a);
export const getSellableQuantity: Broker['getSellableQuantity'] = (...a) =>
    getBroker().getSellableQuantity(...a);
export const cancelOrder: Broker['cancelOrder'] = (...a) => getBroker().cancelOrder(...a);
export const isUsMarketOpen: Broker['isUsMarketOpen'] = (...a) => getBroker().isUsMarketOpen(...a);
