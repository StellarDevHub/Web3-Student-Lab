import {
  checkDeepReadiness,
  type DeepProbeResult,
  type DeepReadinessProbes,
} from '../src/db/deepReadiness.js';

jest.mock('../src/db/index.js', () => ({
  __esModule: true,
  default: { $queryRaw: jest.fn() },
}));

jest.mock('../src/cache/RedisClient.js', () => ({
  __esModule: true,
  default: { getClient: jest.fn() },
}));

jest.mock('../src/config/rpcConfig.js', () => ({
  SOROBAN_RPC_URL: 'https://rpc.example.test',
}));

jest.mock('../src/utils/logger.js', () => ({
  __esModule: true,
  default: { info: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn() },
  auditLogger: { info: jest.fn() },
}));

function createProbes(
  statuses: Record<keyof DeepReadinessProbes, 'ready' | 'unavailable'>
): DeepReadinessProbes {
  return {
    database: jest.fn(async () => ({
      status: statuses.database,
      latencyMs: 1,
      ...(statuses.database === 'unavailable' ? { error: 'database unavailable' } : {}),
    })),
    redis: jest.fn(async () => ({
      status: statuses.redis,
      latencyMs: 1,
      ...(statuses.redis === 'unavailable' ? { error: 'redis unavailable' } : {}),
    })),
    sorobanRpc: jest.fn(async () => ({
      status: statuses.sorobanRpc,
      latencyMs: 1,
      ...(statuses.sorobanRpc === 'unavailable' ? { error: 'soroban rpc unavailable' } : {}),
    })),
  };
}

describe('checkDeepReadiness', () => {
  it('returns ready with sub-50ms mocked subsystem probes', async () => {
    const probes = createProbes({
      database: 'ready',
      redis: 'ready',
      sorobanRpc: 'ready',
    });
    const startedAt = performance.now();

    const result = await checkDeepReadiness({ timeoutMs: 40, probes });

    expect(performance.now() - startedAt).toBeLessThan(50);
    expect(result.status).toBe('ready');
    expect(result.checks.database.status).toBe('ready');
    expect(result.checks.redis.status).toBe('ready');
    expect(result.checks.sorobanRpc.status).toBe('ready');
    expect(probes.database).toHaveBeenCalledWith(40);
    expect(probes.redis).toHaveBeenCalledWith(40);
    expect(probes.sorobanRpc).toHaveBeenCalledWith(40);
  });

  it('reports individual failures in a partially degraded readiness result', async () => {
    const probes = createProbes({
      database: 'ready',
      redis: 'unavailable',
      sorobanRpc: 'ready',
    });

    const result = await checkDeepReadiness({ timeoutMs: 40, probes });

    expect(result.status).toBe('not_ready');
    expect(result.checks.database.status).toBe('ready');
    expect(result.checks.redis).toMatchObject({
      status: 'unavailable',
      error: 'redis unavailable',
    });
    expect(result.checks.sorobanRpc.status).toBe('ready');
  });

  it('reports all subsystems down without making live network calls', async () => {
    const probes = createProbes({
      database: 'unavailable',
      redis: 'unavailable',
      sorobanRpc: 'unavailable',
    });

    const result = await checkDeepReadiness({ timeoutMs: 40, probes });

    expect(result.status).toBe('not_ready');
    expect(result.checks.database.error).toBe('database unavailable');
    expect(result.checks.redis.error).toBe('redis unavailable');
    expect(result.checks.sorobanRpc.error).toBe('soroban rpc unavailable');
  });

  it('bounds injected probes that do not settle', async () => {
    const probes = createProbes({
      database: 'ready',
      redis: 'ready',
      sorobanRpc: 'ready',
    });
    probes.database = jest.fn(() => new Promise<DeepProbeResult>(() => {}));

    const result = await checkDeepReadiness({ timeoutMs: 15, probes });

    expect(result.status).toBe('not_ready');
    expect(result.checks.database.status).toBe('unavailable');
    expect(result.checks.database.error).toBe('database unavailable');
    expect(result.checks.redis.status).toBe('ready');
    expect(result.checks.sorobanRpc.status).toBe('ready');
  });

  it('probes Soroban RPC getLatestLedger and reports its height', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: jest.fn().mockResolvedValue({ result: { sequence: 123 } }),
    } as unknown as Response);

    try {
      const result = await checkDeepReadiness({
        timeoutMs: 40,
        probes: {
          database: async () => ({ status: 'ready', latencyMs: 0 }),
          redis: async () => ({ status: 'ready', latencyMs: 0 }),
        },
      });

      expect(fetchMock).toHaveBeenCalledWith(
        'https://rpc.example.test',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getLatestLedger', params: [] }),
        })
      );
      expect(result.checks.sorobanRpc).toMatchObject({
        status: 'ready',
        detail: { latestLedgerHeight: 123 },
      });
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('aborts a Soroban RPC request at the configured timeout', async () => {
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        })
    );

    try {
      const result = await checkDeepReadiness({
        timeoutMs: 15,
        probes: {
          database: async () => ({ status: 'ready', latencyMs: 0 }),
          redis: async () => ({ status: 'ready', latencyMs: 0 }),
        },
      });

      expect(result.status).toBe('not_ready');
      expect(result.checks.sorobanRpc).toMatchObject({
        status: 'unavailable',
        error: 'soroban rpc unavailable',
      });
    } finally {
      fetchMock.mockRestore();
    }
  });
});
