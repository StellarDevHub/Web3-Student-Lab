import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import logger from '../src/utils/logger.js';
import { startHeapMonitor } from '../src/instrumentation.js';

jest.mock('../src/utils/logger.js', () => ({
  __esModule: true,
  default: {
    error: jest.fn(),
    warn: jest.fn(),
  },
}));

describe('heap instrumentation', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('alerts above 85%, snapshots on alert, and rearms below the reset threshold', () => {
    jest.useFakeTimers();
    const snapshotDirectory = mkdtempSync(path.join(tmpdir(), 'heap-monitor-test-'));
    let heapUsage = { usedHeapBytes: 86, heapLimitBytes: 100 };
    let clock = 1_000_000;
    const stop = startHeapMonitor({
      intervalMs: 1_000,
      snapshotOnAlert: true,
      snapshotDirectory,
      getHeapUsage: () => heapUsage,
      now: () => clock,
      snapshotWriter: (fileName) => {
        writeFileSync(fileName, 'test snapshot');
        return fileName;
      },
    });

    try {
      jest.advanceTimersByTime(1_000);
      expect(logger.error).toHaveBeenCalledTimes(1);
      expect(readdirSync(snapshotDirectory)).toHaveLength(1);

      jest.advanceTimersByTime(5_000);
      expect(logger.error).toHaveBeenCalledTimes(1);

      heapUsage = { usedHeapBytes: 79, heapLimitBytes: 100 };
      jest.advanceTimersByTime(1_000);
      heapUsage = { usedHeapBytes: 86, heapLimitBytes: 100 };
      clock += 16 * 60 * 1_000;
      jest.advanceTimersByTime(1_000);

      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(readdirSync(snapshotDirectory)).toHaveLength(2);
    } finally {
      stop();
      rmSync(snapshotDirectory, { recursive: true, force: true });
    }
  });

  it('includes external Buffer memory in pre-exhaustion alerts', () => {
    jest.useFakeTimers();
    const stop = startHeapMonitor({
      intervalMs: 1_000,
      snapshotOnAlert: false,
      getHeapUsage: () => ({
        usedHeapBytes: 70,
        externalMemoryBytes: 16,
        heapLimitBytes: 100,
      }),
    });

    try {
      jest.advanceTimersByTime(1_000);
      expect(logger.error).toHaveBeenCalledWith(
        '[heapMonitor] V8 heap usage exceeded alert threshold',
        expect.objectContaining({ memoryPressurePercent: 86 })
      );
    } finally {
      stop();
    }
  });
});
