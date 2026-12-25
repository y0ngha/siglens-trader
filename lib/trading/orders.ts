import { getBroker } from './broker.js';
import type { Broker } from './types.js';

export type {
    BrokerOrderSummary,
    OpenOrder,
    Orderbook,
    RegularQuote,
    ReservedOrder,
} from './types.js';

// 호출부는 이 경로만 본다 — 어느 브로커인지는 `getBroker()`가 정한다.
export const executeBuyOrder: Broker['executeBuyOrder'] = (...a) =>
    getBroker().executeBuyOrder(...a);
export const executeSellOrder: Broker['executeSellOrder'] = (...a) =>
    getBroker().executeSellOrder(...a);
export const modifyOrder: Broker['modifyOrder'] = (...a) => getBroker().modifyOrder(...a);
export const getOrder: Broker['getOrder'] = (...a) => getBroker().getOrder(...a);
export const getOrderbook: Broker['getOrderbook'] = (...a) => getBroker().getOrderbook(...a);
export const getExtendedPrice: Broker['getExtendedPrice'] = (...a) =>
    getBroker().getExtendedPrice(...a);
export const getRegularQuote: Broker['getRegularQuote'] = (...a) =>
    getBroker().getRegularQuote(...a);
export const getStockName: Broker['getStockName'] = (...a) => getBroker().getStockName(...a);
export const listBrokerOrders: Broker['listBrokerOrders'] = (...a) =>
    getBroker().listBrokerOrders(...a);
export const listOpenOrders: Broker['listOpenOrders'] = () => getBroker().listOpenOrders();
export const listReservedOrders: Broker['listReservedOrders'] = () =>
    getBroker().listReservedOrders();
