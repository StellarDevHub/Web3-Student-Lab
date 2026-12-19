import express from 'express';
import request from 'supertest';
import { checkDeepReadiness } from '../src/db/deepReadiness.js';
import healthRouter from '../src/routes/health.routes.js';

jest.mock('../src/db/deepReadiness.js', () => ({
  checkDeepReadiness: jest.fn(),
}));

jest.mock('../src/db/readinessMonitor.js', () => ({
  checkReadiness: jest.fn(),
}));

jest.mock('../src/db/healthMonitor.js', () => ({
  checkDbHealth: jest.fn(),
}));

jest.mock('../src/lib/circuit-breaker/CircuitBreakerManager.js', () => ({
  cbManager: { getStats: jest.fn() },
}));

jest.mock('../src/utils/logger.js', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  auditLogger: { info: jest.fn() },
}));

const mockedCheckDeepReadiness = checkDeepReadiness as jest.Mock;
const app = express();
app.use('/health', healthRouter);

const baseResult = {
  checks: {
    database: { status: 'ready', latencyMs: 2 },
    redis: { status: 'ready', latencyMs: 3 },
    sorobanRpc: { status: 'ready', latencyMs: 4, detail: { latestLedgerHeight: 123 } },
  },
  latency: { p50Ms: 3, p95Ms: 4, p99Ms: 4 },
  memory: { rssMb: 1, heapTotalMb: 1, heapUsedMb: 1, externalMb: 1 },
  checkedAt: '2026-07-31T12:00:00.000Z',
};

describe('GET /health/deep', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 200 when all dependencies are ready', async () => {
    mockedCheckDeepReadiness.mockResolvedValueOnce({ status: 'ready', ...baseResult });

    const response = await request(app).get('/health/deep');

    expect(response.status).toBe(200);
    expect(response.body.checks.sorobanRpc.detail.latestLedgerHeight).toBe(123);
  });

  it('returns 503 with per-subsystem diagnostics when dependencies are unavailable', async () => {
    mockedCheckDeepReadiness.mockResolvedValueOnce({
      ...baseResult,
      status: 'not_ready',
      checks: {
        ...baseResult.checks,
        redis: { status: 'unavailable', latencyMs: 3, error: 'redis unavailable' },
        sorobanRpc: {
          status: 'unavailable',
          latencyMs: 4,
          detail: { rpcUrl: 'https://rpc.example.test/' },
          error: 'soroban rpc unavailable',
        },
      },
    });

    const response = await request(app).get('/health/deep');

    expect(response.status).toBe(503);
    expect(response.body.status).toBe('not_ready');
    expect(response.body.checks.database.status).toBe('ready');
    expect(response.body.checks.redis).toMatchObject({
      status: 'unavailable',
      error: 'redis unavailable',
    });
    expect(response.body.checks.sorobanRpc).toMatchObject({
      status: 'unavailable',
      error: 'soroban rpc unavailable',
    });
  });
});
