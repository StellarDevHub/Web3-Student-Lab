'use client';

import { useMemo, useState } from 'react';
import {
  Chart as ChartJS,
  LinearScale,
  LineElement,
  PointElement,
  ScatterController,
  Tooltip,
  Legend,
  type ChartData,
  type ChartOptions,
  type ScatterDataPoint,
} from 'chart.js';
import { Scatter } from 'react-chartjs-2';

import { calculateConstantProductSwap } from '@/components/simulator/ammMath';

ChartJS.register(LinearScale, LineElement, PointElement, ScatterController, Tooltip, Legend);

const RESERVE_A = 1_000;
const RESERVE_B = 100_000;
const FEE_BPS = 30;
const PROTOCOL_FEE_BPS = 5;

type SwapDirection = 'a-to-b' | 'b-to-a';

const numberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
const currencyFormat = new Intl.NumberFormat(undefined, {
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});

export function BondingCurveChart() {
  const [direction, setDirection] = useState<SwapDirection>('a-to-b');
  const [swapAmount, setSwapAmount] = useState(100);

  const tokenIn = direction === 'a-to-b' ? 'TOKEN A' : 'TOKEN B';
  const tokenOut = direction === 'a-to-b' ? 'TOKEN B' : 'TOKEN A';
  const reserveIn = direction === 'a-to-b' ? RESERVE_A : RESERVE_B;
  const reserveOut = direction === 'a-to-b' ? RESERVE_B : RESERVE_A;
  const maxSwapAmount = reserveIn * 0.5;
  const amountIn = Math.min(swapAmount, maxSwapAmount);

  const swap = useMemo(
    () =>
      calculateConstantProductSwap({
        reserveIn,
        reserveOut,
        amountIn,
        feeBps: FEE_BPS,
        protocolFeeBps: PROTOCOL_FEE_BPS,
      }),
    [amountIn, reserveIn, reserveOut]
  );

  const reserveAAfter = direction === 'a-to-b' ? swap.reserveInAfter : swap.reserveOutAfter;
  const reserveBAfter = direction === 'a-to-b' ? swap.reserveOutAfter : swap.reserveInAfter;

  const chartData: ChartData<'scatter', ScatterDataPoint[], number> = useMemo(() => {
    const invariant = RESERVE_A * RESERVE_B;
    const curveStart = RESERVE_A * 0.5;
    const curveEnd = RESERVE_A * 2;
    const curve: ScatterDataPoint[] = Array.from({ length: 60 }, (_, index) => {
      const x = curveStart + ((curveEnd - curveStart) * index) / 59;
      return { x, y: invariant / x };
    });
    const tangent: ScatterDataPoint[] = [0.6, 1.4].map((multiple) => {
      const x = RESERVE_A * multiple;
      return { x, y: 2 * RESERVE_B - (RESERVE_B / RESERVE_A) * x };
    });

    return {
      datasets: [
        {
          label: 'x · y = k',
          data: curve,
          showLine: true,
          pointRadius: 0,
          borderColor: '#f87171',
          borderWidth: 2,
        },
        {
          label: 'Spot-price tangent',
          data: tangent,
          showLine: true,
          pointRadius: 0,
          borderColor: '#71717a',
          borderDash: [5, 5],
          borderWidth: 1.5,
        },
        {
          label: 'Swap path',
          data: [
            { x: RESERVE_A, y: RESERVE_B },
            { x: reserveAAfter, y: reserveBAfter },
          ],
          showLine: true,
          pointRadius: 0,
          borderColor: '#fbbf24',
          borderWidth: 2,
        },
        {
          label: 'Pool before',
          data: [{ x: RESERVE_A, y: RESERVE_B }],
          pointRadius: 5,
          pointHoverRadius: 7,
          backgroundColor: '#e4e4e7',
        },
        {
          label: 'Pool after',
          data: [{ x: reserveAAfter, y: reserveBAfter }],
          pointRadius: 6,
          pointHoverRadius: 8,
          backgroundColor: '#fbbf24',
        },
      ],
    };
  }, [reserveAAfter, reserveBAfter]);

  const chartOptions: ChartOptions<'scatter'> = {
    responsive: true,
    maintainAspectRatio: false,
    animation: { duration: 180 },
    plugins: {
      legend: {
        position: 'bottom',
        labels: { color: '#a1a1aa', font: { family: 'monospace', size: 10 } },
      },
      tooltip: {
        backgroundColor: '#09090b',
        borderColor: '#3f3f46',
        borderWidth: 1,
        titleColor: '#f4f4f5',
        bodyColor: '#a1a1aa',
        callbacks: {
          label: (context) => {
            const { x, y } = context.parsed;
            if (x === null || y === null) return '';
            return ` ${numberFormat.format(x)} A, ${numberFormat.format(y)} B`;
          },
        },
      },
    },
    scales: {
      x: {
        type: 'linear',
        title: { display: true, text: 'TOKEN A reserve', color: '#a1a1aa' },
        min: 0,
        max: RESERVE_A * 2,
        grid: { color: 'rgba(63, 63, 70, 0.3)' },
        ticks: { color: '#71717a', font: { family: 'monospace' } },
      },
      y: {
        type: 'linear',
        title: { display: true, text: 'TOKEN B reserve', color: '#a1a1aa' },
        min: 0,
        max: RESERVE_B * 2,
        grid: { color: 'rgba(63, 63, 70, 0.3)' },
        ticks: { color: '#71717a', font: { family: 'monospace' } },
      },
    },
  };

  return (
    <section
      aria-labelledby="amm-simulator-title"
      className="mb-10 rounded-3xl border border-zinc-800 bg-zinc-950/90 p-6 shadow-2xl md:p-8"
    >
      <div className="mb-6 border-b border-zinc-800 pb-5">
        <p className="mb-2 text-[10px] font-bold tracking-[0.25em] text-red-500 uppercase">
          DeFi learning lab
        </p>
        <h2
          id="amm-simulator-title"
          className="text-xl font-black tracking-tight text-white uppercase md:text-2xl"
        >
          Constant-product AMM simulator
        </h2>
        <p className="mt-2 max-w-3xl text-xs leading-relaxed text-zinc-400">
          Explore how a swap moves a pool along its x · y = k curve. Quotes use a 0.30% swap fee:
          0.05% protocol fee and 0.25% LP fee.
        </p>
      </div>

      <div className="grid gap-8 xl:grid-cols-[minmax(0,1.5fr)_minmax(280px,0.8fr)]">
        <div className="min-w-0">
          <div
            className="relative h-[300px] w-full md:h-[380px]"
            aria-label="Constant-product bonding curve"
          >
            <Scatter data={chartData} options={chartOptions} />
          </div>
          <p className="mt-3 text-[10px] leading-relaxed text-zinc-500">
            The dotted tangent shows the pool’s starting spot price. The yellow segment connects the
            pool reserves before and after the swap.
          </p>
        </div>

        <div className="flex flex-col gap-5">
          <div>
            <span className="mb-2 block text-[10px] font-bold tracking-widest text-zinc-500 uppercase">
              Swap direction
            </span>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  ['a-to-b', 'A → B'],
                  ['b-to-a', 'B → A'],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={direction === value}
                  onClick={() => setDirection(value)}
                  className={`min-h-11 rounded-lg border px-3 text-xs font-bold transition ${
                    direction === value
                      ? 'border-red-500 bg-red-500/10 text-red-400'
                      : 'border-zinc-800 bg-black text-zinc-400 hover:border-zinc-600'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div>
            <div className="mb-2 flex items-center justify-between text-xs">
              <label htmlFor="amm-swap-amount" className="font-bold text-zinc-400">
                Swap amount ({tokenIn})
              </label>
              <output htmlFor="amm-swap-amount" className="font-bold text-white">
                {numberFormat.format(amountIn)}
              </output>
            </div>
            <input
              id="amm-swap-amount"
              type="range"
              min={0}
              max={maxSwapAmount}
              step={maxSwapAmount / 500}
              value={amountIn}
              onChange={(event) => setSwapAmount(Number(event.target.value))}
              className="h-2 w-full cursor-pointer accent-red-500"
            />
            <div className="mt-1 flex justify-between text-[10px] text-zinc-600">
              <span>0</span>
              <span>
                {numberFormat.format(maxSwapAmount)} {tokenIn}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <MetricCard
              label={`Expected output · ${tokenOut}`}
              value={currencyFormat.format(swap.amountOut)}
            />
            <MetricCard
              label="Execution price impact"
              value={`${swap.priceImpactPct.toFixed(2)}%`}
            />
            <MetricCard
              label="Protocol fee"
              value={`${currencyFormat.format(swap.protocolFee)} ${tokenIn}`}
            />
            <MetricCard label="LP fee" value={`${currencyFormat.format(swap.lpFee)} ${tokenIn}`} />
          </div>

          {swap.priceImpactPct > 5 && (
            <div
              role="alert"
              className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 text-xs leading-relaxed text-amber-100"
            >
              <p className="mb-1 font-bold text-amber-300">High price impact — above 5%</p>
              <p>
                This trade moves the pool price substantially. Large visible trades can be targeted
                by sandwich bots, which trade before and after yours to worsen your execution. A
                minimum-output limit or smaller trade can reduce exposure; price impact is an
                estimate, not a guarantee of transaction slippage.
              </p>
            </div>
          )}

          <div className="rounded-xl border border-zinc-800 bg-black/60 p-4">
            <h3 className="mb-3 text-[10px] font-bold tracking-widest text-zinc-500 uppercase">
              Pool reserves after swap
            </h3>
            <div className="flex justify-between gap-3 text-xs">
              <span className="text-zinc-400">TOKEN A</span>
              <span className="font-mono text-white">{numberFormat.format(reserveAAfter)}</span>
            </div>
            <div className="mt-2 flex justify-between gap-3 text-xs">
              <span className="text-zinc-400">TOKEN B</span>
              <span className="font-mono text-white">{numberFormat.format(reserveBAfter)}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function MetricCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 rounded-xl border border-zinc-800 bg-black/60 p-3">
      <p className="text-[9px] leading-relaxed text-zinc-500 uppercase">{label}</p>
      <p className="mt-1 break-words text-sm font-bold text-white">{value}</p>
    </div>
  );
}
