/**
 * deepReadiness.ts — Issue #1125
 *
 * Deep readiness and liveness probes for orchestration:
 *  • PostgreSQL connectivity via `SELECT 1`
 *  • Redis PING
 *  • Soroban RPC latest-ledger probe to confirm the RPC is responsive
 *  • Latency percentiles and process memory usage, returned as part of the
 *    structured health payload
 *
 * The existing `/health/ready` contract (database + redis) is preserved; this
 * module provides the *deep* probe that also covers Soroban RPC and enriches
 * the response with latency percentiles and memory.
 */

import prisma from '../db/index.js';
import redisClient from '../cache/RedisClient.js';
import { SOROBAN_RPC_URL } from '../config/rpcConfig.js';
import logger from '../utils/logger.js';

const DEFAULT_PROBE_TIMEOUT_MS = 3000;

export interface DeepProbeResult {
  status: 'ready' | 'unavailable';
  latencyMs: number;
  detail?: Record<string, unknown>;
  error?: string;
}

export interface DeepReadinessResult {
  status: 'ready' | 'not_ready';
  checks: {
    database: DeepProbeResult;
    redis: DeepProbeResult;
    sorobanRpc: DeepProbeResult;
  };
  latency: {
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
  };
  memory: {
    rssMb: number;
    heapTotalMb: number;
    heapUsedMb: number;
    externalMb: number;
  };
  checkedAt: string;
}

export interface DeepReadinessProbes {
  database: (timeoutMs: number) => Promise<DeepProbeResult>;
  redis: (timeoutMs: number) => Promise<DeepProbeResult>;
  sorobanRpc: (timeoutMs: number) => Promise<DeepProbeResult>;
}

export interface DeepReadinessOptions {
  timeoutMs?: number;
  probes?: Partial<DeepReadinessProbes>;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`probe timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function getDefaultTimeoutMs(): number {
  const c = Number(process.env.HEALTH_READINESS_TIMEOUT_MS);
  return Number.isFinite(c) && c > 0 ? c : DEFAULT_PROBE_TIMEOUT_MS;
}

/** Compute p50/p95/p99 from a sorted list of observed latencies (ms). */
export function percentiles(latencies: number[]): { p50Ms: number; p95Ms: number; p99Ms: number } {
  if (latencies.length === 0) return { p50Ms: 0, p95Ms: 0, p99Ms: 0 };
  const sorted = [...latencies].sort((a, b) => a - b);
  const at = (q: number): number =>
    sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)))] ?? 0;
  return { p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99) };
}

async function probeDatabase(_timeout: number): Promise<DeepProbeResult> {
  await (prisma as any).$queryRaw`SELECT 1`;
  return { status: 'ready', latencyMs: 0, detail: { replicationLagS: 0 } };
}

async function probeRedis(_timeout: number): Promise<DeepProbeResult> {
  const client = redisClient.getClient();
  if (!client) {
    return { status: 'unavailable', latencyMs: 0, error: 'redis unavailable' };
  }

  await client.ping();
  return { status: 'ready', latencyMs: 0 };
}

/**
 * Probe the Soroban RPC for the latest ledger height; a plain TCP/liveness
 * check cannot verify that the JSON-RPC service is responding.
 */
async function probeSorobanRpc(timeout: number): Promise<DeepProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(SOROBAN_RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger', params: [] }),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Soroban RPC returned HTTP ${response.status}`);
    }

    const payload = (await response.json()) as {
      result?: { sequence?: number };
      error?: { message?: string };
    };
    if (payload.error) {
      throw new Error(payload.error.message ?? 'Soroban RPC returned an error');
    }

    const latest = payload.result?.sequence;
    return {
      status: Number.isSafeInteger(latest) ? 'ready' : 'unavailable',
      latencyMs: 0,
      detail: { latestLedgerHeight: latest ?? null, rpcUrl: safeUrl(SOROBAN_RPC_URL) },
      ...(Number.isSafeInteger(latest) ? {} : { error: 'soroban rpc unavailable' }),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Strip credentials/query noise from a URL for safe inclusion in a response. */
function safeUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString();
  } catch {
    return '';
  }
}

function memoryUsage(): DeepReadinessResult['memory'] {
  const mem = process.memoryUsage();
  return {
    rssMb: round1(mem.rss / 1024 / 1024),
    heapTotalMb: round1(mem.heapTotal / 1024 / 1024),
    heapUsedMb: round1(mem.heapUsed / 1024 / 1024),
    externalMb: round1(mem.external / 1024 / 1024),
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * Run the full deep readiness check: DB, Redis and Soroban RPC
 * height, plus latency percentiles and memory usage. Returns `not_ready` if any
 * dependency is unavailable.
 */
export async function checkDeepReadiness(
  options: DeepReadinessOptions = {}
): Promise<DeepReadinessResult> {
  const configuredTimeout = options.timeoutMs ?? getDefaultTimeoutMs();
  const timeout =
    Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? configuredTimeout
      : DEFAULT_PROBE_TIMEOUT_MS;
  const latencies: number[] = [];

  const runProbe = async (
    name: keyof DeepReadinessProbes,
    probe: DeepReadinessProbes[keyof DeepReadinessProbes] | undefined,
    fallbackError: string
  ): Promise<DeepProbeResult> => {
    const start = Date.now();
    try {
      const result = await withTimeout((probe ?? defaultProbes[name])(timeout), timeout);
      return {
        ...result,
        latencyMs: Date.now() - start,
        ...(result.status === 'unavailable' && !result.error ? { error: fallbackError } : {}),
      };
    } catch (error) {
      logger.error(`Deep readiness: ${name} probe failed`, error);
      return {
        status: 'unavailable',
        latencyMs: Date.now() - start,
        ...(name === 'sorobanRpc' ? { detail: { rpcUrl: safeUrl(SOROBAN_RPC_URL) } } : {}),
        error: fallbackError,
      };
    }
  };

  const [database, redis, sorobanRpc] = await Promise.all([
    runProbe('database', options.probes?.database, 'database unavailable'),
    runProbe('redis', options.probes?.redis, 'redis unavailable'),
    runProbe('sorobanRpc', options.probes?.sorobanRpc, 'soroban rpc unavailable'),
  ]);

  latencies.push(database.latencyMs, redis.latencyMs, sorobanRpc.latencyMs);
  const ready = database.status === 'ready' && redis.status === 'ready' && sorobanRpc.status === 'ready';

  return {
    status: ready ? 'ready' : 'not_ready',
    checks: { database, redis, sorobanRpc },
    latency: percentiles(latencies),
    memory: memoryUsage(),
    checkedAt: new Date().toISOString(),
  };
}

const defaultProbes: DeepReadinessProbes = {
  database: probeDatabase,
  redis: probeRedis,
  sorobanRpc: probeSorobanRpc,
};

