import 'dotenv/config';
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { getHeapStatistics, writeHeapSnapshot } from 'node:v8';
import logger from './utils/logger.js';

const HEAP_ALERT_THRESHOLD = 0.85;
const HEAP_ALERT_RESET_THRESHOLD = 0.8;
const SNAPSHOT_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_SNAPSHOTS = 3;
const DEFAULT_PROFILE_INTERVAL_MS = 60_000;

interface HeapUsage {
  usedHeapBytes: number;
  heapLimitBytes: number;
  externalMemoryBytes?: number;
}

export interface HeapMonitorOptions {
  intervalMs?: number;
  snapshotOnAlert?: boolean;
  snapshotDirectory?: string;
  getHeapUsage?: () => HeapUsage;
  snapshotWriter?: (fileName: string) => string;
  now?: () => number;
}

function configuredIntervalMs(): number {
  const configured = Number(process.env.HEAP_PROFILE_INTERVAL_MS);
  return Number.isSafeInteger(configured) && configured > 0
    ? configured
    : DEFAULT_PROFILE_INTERVAL_MS;
}

function currentHeapUsage(): HeapUsage {
  const statistics = getHeapStatistics();
  return {
    usedHeapBytes: statistics.used_heap_size,
    heapLimitBytes: statistics.heap_size_limit,
    externalMemoryBytes: statistics.external_memory,
  };
}

function pruneSnapshots(directory: string): void {
  const snapshots = readdirSync(directory)
    .filter((name) => /^heap-\d+-\d+\.heapsnapshot$/.test(name))
    .map((name) => {
      const filePath = path.join(directory, name);
      return { filePath, modifiedAt: statSync(filePath).mtimeMs };
    })
    .sort((left, right) => right.modifiedAt - left.modifiedAt);

  for (const snapshot of snapshots.slice(MAX_SNAPSHOTS)) {
    unlinkSync(snapshot.filePath);
  }
}

function saveHeapSnapshot(
  directory: string,
  now: number,
  snapshotWriter: (fileName: string) => string
): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  const fileName = path.join(directory, `heap-${now}-${process.pid}.heapsnapshot`);
  const snapshotPath = snapshotWriter(fileName);
  chmodSync(snapshotPath, 0o600);
  pruneSnapshots(directory);
  return snapshotPath;
}

export function startHeapMonitor(options: HeapMonitorOptions = {}): () => void {
  const intervalMs = options.intervalMs ?? configuredIntervalMs();
  const snapshotOnAlert =
    options.snapshotOnAlert ?? process.env.HEAP_SNAPSHOT_ON_ALERT === 'true';
  const snapshotDirectory = path.resolve(
    options.snapshotDirectory ??
      process.env.HEAP_SNAPSHOT_DIR ??
      path.join(process.cwd(), 'logs', 'heap-snapshots')
  );
  const getHeapUsage = options.getHeapUsage ?? currentHeapUsage;
  const snapshotWriter = options.snapshotWriter ?? writeHeapSnapshot;
  const now = options.now ?? Date.now;
  let alertActive = false;
  let lastSnapshotAt = Number.NEGATIVE_INFINITY;

  const sampleHeap = () => {
    let heapUsage: HeapUsage;
    try {
      heapUsage = getHeapUsage();
    } catch (error) {
      logger.error('[heapMonitor] Failed to sample V8 heap usage', {
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const { usedHeapBytes, heapLimitBytes, externalMemoryBytes = 0 } = heapUsage;
    if (
      !Number.isFinite(usedHeapBytes) ||
      !Number.isFinite(heapLimitBytes) ||
      !Number.isFinite(externalMemoryBytes) ||
      heapLimitBytes <= 0
    ) {
      return;
    }

    const heapUsageRatio = usedHeapBytes / heapLimitBytes;
    const usageRatio = Math.max(
      heapUsageRatio,
      (usedHeapBytes + externalMemoryBytes) / heapLimitBytes
    );
    if (usageRatio < HEAP_ALERT_RESET_THRESHOLD) {
      alertActive = false;
      return;
    }
    if (usageRatio < HEAP_ALERT_THRESHOLD || alertActive) {
      return;
    }

    alertActive = true;
    logger.error('[heapMonitor] V8 heap usage exceeded alert threshold', {
      usedHeapBytes,
      externalMemoryBytes,
      heapLimitBytes,
      heapUsagePercent: Number((heapUsageRatio * 100).toFixed(1)),
      memoryPressurePercent: Number((usageRatio * 100).toFixed(1)),
      thresholdPercent: HEAP_ALERT_THRESHOLD * 100,
    });

    const snapshotTime = now();
    if (!snapshotOnAlert || snapshotTime - lastSnapshotAt < SNAPSHOT_COOLDOWN_MS) {
      return;
    }
    lastSnapshotAt = snapshotTime;

    try {
      const snapshotPath = saveHeapSnapshot(snapshotDirectory, snapshotTime, snapshotWriter);
      logger.warn('[heapMonitor] Heap snapshot written after threshold alert', {
        snapshotPath,
      });
    } catch (error) {
      logger.error('[heapMonitor] Failed to write heap snapshot', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const timer = setInterval(sampleHeap, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export const stopHeapMonitor =
  process.env.NODE_ENV === 'test' ? () => undefined : startHeapMonitor();
