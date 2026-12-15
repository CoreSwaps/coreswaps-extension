export const TAG = "mbsxEngine";
export const PORT_PAGE = "mbsx-page";
export const PORT_ENGINE = "mbsx-engine";
export const PORT_PANEL = "mbsx-panel";
export const EXTENSION_PROTOCOL = 2;

export const PAGE_OPS = new Set(["status", "call", "getTermsAccepted", "setTermsAccepted", "showPay"]);

export const PAGE_METHODS = new Set([
  "info", "coinPrices", "swaps", "swapInfo", "requests", "requestInfo",
  "deposits", "hasActiveSwaps", "isConnected", "pinnedCerts",
  "validateAddress", "amountError", "swapFees",
  "requestOffersEstimate", "offersEstimate",
  "createDeposit", "cancelDeposit", "rescueDeposit", "requestDepositAgain",
  "acceptOffer",
]);

export const CONFIRM_METHODS = new Set([
  "createDeposit", "acceptOffer",
  "cancelDeposit", "rescueDeposit", "requestDepositAgain",
]);
