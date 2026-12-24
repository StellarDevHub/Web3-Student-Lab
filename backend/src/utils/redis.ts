import dotenv from 'dotenv';
import { Redis } from 'ioredis';
import { closeRedisClient, shutdownCoordinator } from './shutdown.js';

// dotenv.config(); // Skip in Docker Compose - use environment variables instead

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';

const createTestRedisClient = () => {
  const memoryStore = new Map<string, string>();
  const setStore = new Map<string, Set<string>>();
  const removeKeys = (...keys: string[]) => {
    let removed = 0;
    for (const key of keys) {
      const deletedStr = memoryStore.delete(key);
      const deletedSet = setStore.delete(key);
      if (deletedStr || deletedSet) removed++;
    }
    return removed;
  };

  const client: any = {
    connect: async () => undefined,
    disconnect: async () => undefined,
    quit: async () => undefined,
    ping: async () => 'PONG',
    info: async () => 'test-redis',
    on: () => undefined,
    off: () => undefined,
    get: async (key: string) => memoryStore.get(key) ?? null,
    getdel: async (key: string) => {
      const value = memoryStore.get(key) ?? null;
      memoryStore.delete(key);
      return value;
    },
    set: async (key: string, value: string, ...args: any[]) => {
      const isNx = args.some((arg) => typeof arg === 'string' && arg.toUpperCase() === 'NX');
      if (isNx && memoryStore.has(key)) {
        return null;
      }
      memoryStore.set(key, value);
      return 'OK';
    },
    setex: async (key: string, _ttl: number, value: string) => {
      memoryStore.set(key, value);
      return 'OK';
    },
    del: async (...keys: string[]) => removeKeys(...keys),
    unlink: async (...keys: string[]) => removeKeys(...keys),
    exists: async (key: string) => (memoryStore.has(key) || setStore.has(key) ? 1 : 0),
    expire: async (key: string, _ttl: number) => (memoryStore.has(key) || setStore.has(key) ? 1 : 0),
    sadd: async (key: string, ...members: string[]) => {
      const current = setStore.get(key) ?? new Set<string>();
      let added = 0;
      for (const m of members) {
        if (!current.has(m)) {
          current.add(m);
          added++;
        }
      }
      setStore.set(key, current);
      return added;
    },
    srem: async (key: string, ...members: string[]) => {
      const current = setStore.get(key);
      if (!current) return 0;
      let removed = 0;
      for (const m of members) {
        if (current.delete(m)) removed++;
      }
      if (current.size === 0) setStore.delete(key);
      return removed;
    },
    smembers: async (key: string) => Array.from(setStore.get(key) ?? []),
    scard: async (key: string) => setStore.get(key)?.size ?? 0,
    eval: async (script: string, _numKeys: number, ...args: any[]) => {
      if (script.includes('get') && script.includes('del')) {
        const key = args[0];
        const expectedVal = args[1];
        if (memoryStore.get(key) === expectedVal) {
          memoryStore.delete(key);
          return 1;
        }
        return 0;
      }
      return 0;
    },
    lpush: async (_key: string, ...values: string[]) => values.length,
    brpop: async () => null,
    publish: async (_channel: string, _message: string) => 0,
    keys: async (pattern: string) => {
      const regex = new RegExp('^' + pattern.replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      return [...new Set([...memoryStore.keys(), ...setStore.keys()])].filter((k) => regex.test(k));
    },
    scan: async (_cursor: string | number, ...args: any[]) => {
      const matchIdx = args.findIndex((a) => typeof a === 'string' && a.toUpperCase() === 'MATCH');
      const pattern = matchIdx >= 0 && typeof args[matchIdx + 1] === 'string' ? args[matchIdx + 1] : '*';
      const regex = new RegExp('^' + pattern.replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
      return ['0', [...new Set([...memoryStore.keys(), ...setStore.keys()])].filter((k) => regex.test(k))];
    },
    subscribe: (..._args: any[]) => undefined,
  };
  const createBatch = () => {
    const ops: Array<() => Promise<any>> = [];
    const batch: any = { exec: async () => Promise.all(ops.map(async (fn) => [null, await fn()])) };
    for (const m of ['set', 'setex', 'del', 'unlink', 'sadd', 'srem', 'expire']) {
      batch[m] = (...a: any[]) => { ops.push(() => client[m](...a)); return batch; };
    }
    return batch;
  };
  client.multi = createBatch;
  client.pipeline = createBatch;
  return client;
};

const createRedisClient = () => {
  if (process.env.NODE_ENV === 'test') {
    return createTestRedisClient() as unknown as Redis;
  }

  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
  });

  client.on('error', (err) => {
    console.warn(`Redis connection error: ${err.message}`);
  });

  return client;
};

export const redisConnection: any = createRedisClient();

export const pubClient: any = createRedisClient();

export const subClient: any = createRedisClient();

export function getRedisClient() {
  return redisConnection;
}

shutdownCoordinator.registerClient(async () => {
  await Promise.all(
    [...new Set([redisConnection, pubClient, subClient])].map(async (client) => {
      await closeRedisClient(client);
    })
  );
});

export default redisConnection;
