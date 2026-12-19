export const COIN_NAMES = { BTC: "Bitcoin", LTC: "Litecoin", XMR: "Monero", PART: "Particl", FIRO: "Firo" };

export function coinName(ticker) {
  return Object.hasOwn(COIN_NAMES, ticker) ? COIN_NAMES[ticker] : String(ticker);
}

export const ADDRESS_STARTS = {
  BTC: "bc1q, 1 or 3",
  LTC: "ltc1q, L or M",
  XMR: "4 or 8",
};

export function addressStarts(coin) {
  return Object.hasOwn(ADDRESS_STARTS, coin) ? ADDRESS_STARTS[coin] : "";
}

export function addressRefusal(coin, reason) {
  const starts = addressStarts(coin);
  const use = starts ? ` Use a ${coinName(coin)} address that starts with ${starts}.` : "";
  if (reason === "integrated") {
    return "This is an integrated Monero address, one with a payment ID built in, and CoreSwaps cannot pay those. Use a standard address (starts with 4) or a subaddress (starts with 8).";
  }
  if (reason === "witness_version") return `This is a Taproot address, and CoreSwaps cannot pay those yet.${use}`;
  return `That is not a ${coinName(coin)} address CoreSwaps can pay.${use}`;
}

export function addressCaution(coin, address) {
  if (coin === "LTC" && String(address).startsWith("3")) {
    return "Litecoin addresses that start with 3 look the same as Bitcoin addresses. Check that this one is from your Litecoin wallet; its newer form starts with M.";
  }
  return "";
}
