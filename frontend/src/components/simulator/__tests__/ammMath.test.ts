import { describe, expect, it } from 'vitest';

import { calculateConstantProductSwap } from '../ammMath';

describe('calculateConstantProductSwap', () => {
  it('quotes output using the constant-product formula after the swap fee', () => {
    const result = calculateConstantProductSwap({
      reserveIn: 1_000,
      reserveOut: 100_000,
      amountIn: 100,
    });

    expect(result.amountOut).toBeCloseTo(9_066.11, 2);
    expect(result.spotAmountOut).toBe(10_000);
    expect(result.priceImpactPct).toBeCloseTo(9.3389, 4);
  });

  it('splits the input fee into protocol and LP fees and tracks post-swap reserves', () => {
    const result = calculateConstantProductSwap({
      reserveIn: 1_000,
      reserveOut: 100_000,
      amountIn: 100,
    });

    expect(result.totalFee).toBeCloseTo(0.3);
    expect(result.protocolFee).toBeCloseTo(0.05);
    expect(result.lpFee).toBeCloseTo(0.25);
    expect(result.reserveInAfter).toBeCloseTo(1_099.95);
    expect(result.reserveOutAfter).toBeCloseTo(90_933.89);
  });

  it('returns a zero quote for a zero-sized swap and rejects invalid reserves', () => {
    expect(
      calculateConstantProductSwap({ reserveIn: 1_000, reserveOut: 100_000, amountIn: 0 })
        .priceImpactPct
    ).toBe(0);
    expect(() =>
      calculateConstantProductSwap({ reserveIn: 0, reserveOut: 100_000, amountIn: 1 })
    ).toThrow(RangeError);
  });
});
