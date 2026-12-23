export interface ConstantProductSwapInput {
  reserveIn: number;
  reserveOut: number;
  amountIn: number;
  feeBps?: number;
  protocolFeeBps?: number;
}

export interface ConstantProductSwapResult {
  amountOut: number;
  spotAmountOut: number;
  priceImpactPct: number;
  totalFee: number;
  protocolFee: number;
  lpFee: number;
  reserveInAfter: number;
  reserveOutAfter: number;
}

export function calculateConstantProductSwap({
  reserveIn,
  reserveOut,
  amountIn,
  feeBps = 30,
  protocolFeeBps = 5,
}: ConstantProductSwapInput): ConstantProductSwapResult {
  if (
    !Number.isFinite(reserveIn) ||
    !Number.isFinite(reserveOut) ||
    !Number.isFinite(amountIn) ||
    !Number.isFinite(feeBps) ||
    !Number.isFinite(protocolFeeBps) ||
    reserveIn <= 0 ||
    reserveOut <= 0 ||
    amountIn < 0 ||
    feeBps < 0 ||
    feeBps >= 10_000 ||
    protocolFeeBps < 0 ||
    protocolFeeBps > feeBps
  ) {
    throw new RangeError('Swap reserves, amount, and fee rates must be valid non-negative values.');
  }

  const totalFee = (amountIn * feeBps) / 10_000;
  const protocolFee = (amountIn * protocolFeeBps) / 10_000;
  const lpFee = totalFee - protocolFee;
  const amountAfterFee = amountIn - totalFee;
  const amountOut =
    amountIn === 0 ? 0 : reserveOut - (reserveIn * reserveOut) / (reserveIn + amountAfterFee);
  const spotAmountOut = (amountIn * reserveOut) / reserveIn;
  const priceImpactPct = spotAmountOut === 0 ? 0 : (1 - amountOut / spotAmountOut) * 100;

  return {
    amountOut,
    spotAmountOut,
    priceImpactPct,
    totalFee,
    protocolFee,
    lpFee,
    reserveInAfter: reserveIn + amountIn - protocolFee,
    reserveOutAfter: reserveOut - amountOut,
  };
}
