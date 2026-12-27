/**
 * Redis Sentinel Automatic Failover & Connection Pool Manager (#1132).
 *
 * Provides automatic failover using Redis Sentinel, connection pooling,
 * and health monitoring. Each pool slot gets its own distinct Redis
 * connection so concurrent callers can truly operate in parallel.
 * On failover, old connections are explicitly disconnected to prevent
 * TCP socket leaks.
 *
 * Usage:
 *   import { createSentinelPool } from '../utils/redis-sentinel';
 *
 *   const pool = createSentinelPool({
 *     sentinels: [{ host: 'sentinel-1', port: 26379 }],
 *     name: 'mymaster',
 *   });
 *   const client = await pool.getConnection();
 */

import { Redis } from 'ioredis';
import { closeRedisClient, shutdownCoordinator } from './shutdown.js';

export interface SentinelConfig {
  sentinels: Array<{ host: string; port: number }>;
  name: string;
  password?: string;
  sentinelPassword?: string;
  db?: number;
  poolSize?: number;
}

interface PoolClient {
  client: Redis;
  inUse: boolean;
  lastUsed: number;
}

export class SentinelConnectionPool {
  private config: SentinelConfig;
  private pool: PoolClient[] = [];
  private sentinelClient: Redis | null = null;
  private master: Redis | null = null;

  constructor(config: SentinelConfig) {
    this.config = { poolSize: 5, ...config };
    shutdownCoordinator.registerClient(() => this.close());
  }

  /**
   * Create a fresh Redis connection to the given master host/port.
   */
  private createMasterConnection(host: string, port: number): Redis {
    return new Redis({
      host,
      port: Number(port),
      password: this.config.password,
      db: this.config.db ?? 0,
      maxRetriesPerRequest: 3,
    });
  }

  /**
   * Initialize the pool by connecting to Sentinel and discovering the master.
   * Each pool slot gets its own distinct connection.
   */
  async initialize(): Promise<void> {
    // Connect to first available Sentinel
    for (const sentinel of this.config.sentinels) {
      try {
        this.sentinelClient = new Redis({
          host: sentinel.host,
          port: sentinel.port,
          password: this.config.sentinelPassword,
          lazyConnect: true,
        });
        await this.sentinelClient.connect();
        break;
      } catch {
        this.sentinelClient = null;
        continue;
      }
    }

    if (!this.sentinelClient) {
      throw new Error('Failed to connect to any Sentinel instance');
    }

    // Get master address
    const masterInfo = await this.sentinelClient.call(
      'SENTINEL',
      'get-master-addr-by-name',
      this.config.name,
    ) as string[];

    if (!masterInfo || masterInfo.length < 2 || !masterInfo[0] || !masterInfo[1]) {
      throw new Error(`Master "${this.config.name}" not found by Sentinel`);
    }

    const [host, port] = masterInfo;

    // Pre-populate pool with distinct connections per slot.
    this.pool = [];
    for (let i = 0; i < this.config.poolSize!; i++) {
      this.pool.push({
        client: this.createMasterConnection(host, Number(port)),
        inUse: false,
        lastUsed: Date.now(),
      });
    }

    // Monitor for failover
    this.sentinelClient.subscribe(`+switch-master`, (err: any) => {
      if (err) console.error('[sentinel] Subscribe error:', err);
    });

    this.sentinelClient.on('message', async (_channel: string, message: string) => {
      console.log('[sentinel] Master switched:', message);
      await this.handleFailover();
    });
  }

  /**
   * Handle failover by disconnecting old connections and creating new ones
   * pointed at the new master. Each slot gets a distinct new connection.
   */
  private async handleFailover(): Promise<void> {
    const masterInfo = await this.sentinelClient!.call(
      'SENTINEL',
      'get-master-addr-by-name',
      this.config.name,
    ) as string[];

    if (!masterInfo || masterInfo.length < 2 || !masterInfo[0] || !masterInfo[1]) return;

    const [host, port] = masterInfo;
    const previousMaster = this.master;
    this.master = new Redis({
      host,
      port: Number(port),
      password: this.config.password,
      db: this.config.db ?? 0,
      maxRetriesPerRequest: 3,
    });
    if (previousMaster) {
      await closeRedisClient(previousMaster);
    }

    // Disconnect all existing pool clients to release TCP sockets and listeners.
    const oldPool = this.pool;
    this.pool = [];

    for (let i = 0; i < this.config.poolSize!; i++) {
      this.pool.push({
        client: this.createMasterConnection(host, Number(port)),
        inUse: false,
        lastUsed: Date.now(),
      });
    }

    // Disconnect old clients after the new pool is in place.
    for (const entry of oldPool) {
      try {
        entry.client.disconnect();
      } catch {
        // Ignore disconnect errors during failover
      }
    }
  }

  /**
   * Get a connection from the pool.
   */
  async getConnection(): Promise<Redis> {
    const available = this.pool.find((c) => !c.inUse);
    if (available) {
      available.inUse = true;
      available.lastUsed = Date.now();
      return available.client;
    }
    // All slots in use — create a temporary overflow connection.
    const masterInfo = await this.sentinelClient!.call(
      'SENTINEL',
      'get-master-addr-by-name',
      this.config.name,
    ) as string[];
    if (!masterInfo || masterInfo.length < 2 || !masterInfo[0] || !masterInfo[1]) {
      throw new Error('No connections available and Sentinel unreachable');
    }
    const [host, port] = masterInfo;
    return this.createMasterConnection(host, Number(port));
  }

  /**
   * Release a connection back to the pool.
   * Uses index-based lookup so each slot is released independently.
   */
  release(client: Redis): void {
    for (const entry of this.pool) {
      if (entry.client === client && entry.inUse) {
        entry.inUse = false;
        return;
      }
    }
    // If not found in pool (overflow connection), disconnect it.
    try {
      client.disconnect();
    } catch {
      // ignore
    }
  }

  /**
   * Get pool health status.
   */
  getHealth(): { total: number; inUse: number; available: number } {
    const inUse = this.pool.filter((c) => c.inUse).length;
    return { total: this.pool.length, inUse, available: this.pool.length - inUse };
  }

  /**
   * Close all connections.
   */
  async close(): Promise<void> {
    if (this.sentinelClient) {
      await this.sentinelClient.quit();
      this.sentinelClient = null;
    }
    for (const entry of this.pool) {
      try {
        entry.client.disconnect();
      } catch {
        // ignore
      }
    }
    const clients = new Set([this.sentinelClient, this.master]);
    await Promise.all(
      [...clients].filter((client): client is Redis => client !== null).map(async (client) => {
        await closeRedisClient(client);
      })
    );
    this.sentinelClient = null;
    this.master = null;
    this.pool = [];
  }
}

/**
 * Create and initialize a Sentinel connection pool.
 */
export async function createSentinelPool(config: SentinelConfig): Promise<SentinelConnectionPool> {
  const pool = new SentinelConnectionPool(config);
  await pool.initialize();
  return pool;
}
