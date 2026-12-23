'use client';

import { useEffect, useMemo, useState } from 'react';

import { useFeeStats } from '@/hooks/useFeeStats';
import {
  buildFeeQuotes,
  simulateTransactionEnvelope,
  type FeeQuote,
  type FeeSpeed,
  type TransactionPreflight,
} from '@/lib/soroban-preflight';

const SPEEDS: FeeSpeed[] = ['slow', 'normal', 'fast'];

interface FeeEstimatorModalProps {
  open: boolean;
  envelopeXdr: string;
  networkPassphrase: string;
  horizonUrl: string;
  rpcUrl?: string;
  onConfirm: (preparedXdr: string) => void;
  onCancel: () => void;
}

export default function FeeEstimatorModal({
  open,
  envelopeXdr,
  networkPassphrase,
  horizonUrl,
  rpcUrl,
  onConfirm,
  onCancel,
}: FeeEstimatorModalProps) {
  const [speed, setSpeed] = useState<FeeSpeed>('normal');
  const [preflight, setPreflight] = useState<TransactionPreflight | null>(null);
  const [simulationError, setSimulationError] = useState<string | null>(null);
  const [simulating, setSimulating] = useState(false);
  const {
    stats,
    loading: feesLoading,
    error: feesError,
    updatedAt,
  } = useFeeStats({
    horizonUrl,
    enabled: open,
    intervalMs: 30_000,
  });

  useEffect(() => {
    if (!open) {
      setPreflight(null);
      setSimulationError(null);
      return;
    }

    let active = true;
    setPreflight(null);
    setSimulationError(null);
    setSimulating(true);
    void simulateTransactionEnvelope(envelopeXdr, networkPassphrase, rpcUrl)
      .then((result) => {
        if (active) setPreflight(result);
      })
      .catch((error: unknown) => {
        if (active) {
          setSimulationError(
            error instanceof Error ? error.message : 'Could not prepare the transaction'
          );
        }
      })
      .finally(() => {
        if (active) setSimulating(false);
      });

    return () => {
      active = false;
    };
  }, [envelopeXdr, networkPassphrase, open, rpcUrl]);

  const quoteState = useMemo(() => {
    if (!preflight || !stats) return { quotes: null, error: null };
    try {
      return { quotes: buildFeeQuotes(preflight, stats), error: null };
    } catch (error) {
      return {
        quotes: null,
        error: error instanceof Error ? error.message : 'Could not calculate fee quotes',
      };
    }
  }, [preflight, stats]);
  const quotes = quoteState.quotes;

  if (!open) return null;

  const selected: FeeQuote | undefined = quotes?.[speed];
  const waiting = feesLoading || simulating || (!stats && !feesError);
  const error = simulationError || quoteState.error || (!stats ? feesError : null);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
      role="presentation"
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="fee-estimator-title"
        className="w-full max-w-xl rounded-2xl border border-white/10 bg-zinc-950 p-5 shadow-2xl sm:p-7"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id="fee-estimator-title"
              className="text-sm font-black tracking-widest text-white uppercase"
            >
              Transaction pre-flight
            </h2>
            <p className="mt-1 text-xs text-zinc-400">
              Live fee estimate and Soroban footprint review before wallet signing.
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="rounded px-2 text-lg text-zinc-500 hover:text-white"
            aria-label="Close fee estimator"
          >
            ×
          </button>
        </div>

        {waiting && (
          <p role="status" className="mt-6 rounded-xl bg-white/5 px-4 py-3 text-xs text-zinc-300">
            {simulating
              ? 'Simulating transaction and preparing footprint…'
              : 'Loading live fee stats…'}
          </p>
        )}

        {error && (
          <p
            role="alert"
            className="mt-6 rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-300"
          >
            Pre-flight failed: {error}. Signing is blocked until the transaction can be prepared.
          </p>
        )}

        {!waiting && !error && stats && quotes && (
          <>
            <div className="mt-5 grid grid-cols-3 gap-2" role="group" aria-label="Fee speed">
              {SPEEDS.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={speed === item}
                  onClick={() => setSpeed(item)}
                  className={`rounded-lg border px-3 py-2 text-xs font-bold capitalize transition ${
                    speed === item
                      ? 'border-red-500 bg-red-500/15 text-white'
                      : 'border-white/10 bg-white/5 text-zinc-400 hover:text-white'
                  }`}
                >
                  {item}
                </button>
              ))}
            </div>

            {selected && (
              <div className="mt-4 rounded-xl border border-white/10 bg-black/30 p-4">
                <p className="text-2xl font-black text-white">
                  {selected.totalXlm.toFixed(7)} <span className="text-sm text-zinc-400">XLM</span>
                </p>
                <p className="mt-2 text-xs text-zinc-400">
                  Inclusion fee: {selected.inclusionFee.toLocaleString()} stroops
                  {selected.isSoroban &&
                    ` · Soroban resource fee: ${selected.resourceFee.toLocaleString()} stroops`}
                </p>
                {selected.isSoroban && (
                  <div className="mt-3 grid grid-cols-2 gap-2 text-[10px] text-zinc-400">
                    <p>CPU instructions: {selected.instructions.toLocaleString()}</p>
                    <p>Disk read: {selected.diskReadBytes.toLocaleString()} bytes</p>
                    <p>Write: {selected.writeBytes.toLocaleString()} bytes</p>
                    <p>
                      Footprint: {selected.readOnlyKeys} read / {selected.readWriteKeys} write keys
                    </p>
                  </div>
                )}
              </div>
            )}

            <p className="mt-3 text-[10px] leading-relaxed text-zinc-500">
              Fee estimates include 15% safety padding. Contract-specific slippage limits must be
              encoded in the contract call; fee pre-flight does not change call arguments.
            </p>
            <p className="mt-2 text-[10px] text-zinc-600">
              Horizon ledger {stats.lastLedger}
              {updatedAt ? ` · updated ${new Date(updatedAt).toLocaleTimeString()}` : ''}
            </p>
          </>
        )}

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg border border-white/10 px-4 py-2 text-xs font-bold text-zinc-300 hover:bg-white/5"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!selected || waiting || Boolean(error)}
            onClick={() => selected && onConfirm(selected.preparedXdr)}
            className="rounded-lg bg-red-600 px-4 py-2 text-xs font-black text-white hover:bg-red-500 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Confirm fees &amp; sign
          </button>
        </div>
      </section>
    </div>
  );
}
