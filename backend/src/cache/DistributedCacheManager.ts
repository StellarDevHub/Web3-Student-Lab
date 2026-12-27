import logger from '../utils/logger.js';
import { redisConnection } from '../utils/redis.js';
import cacheService from './CacheService.js';
import redisClient from './RedisClient.js';

/**
 * Manages distributed caching operations across Redis clusters.
 * Handles synchronization and coordination of cache updates via
 * Redis pub/sub so invalidation events on one pod evict stale keys
 * on all other pods.
 */
export class DistributedCacheManager {
  private pubClient = redisClient.getClient();
  private subClient = redisClient.getSubClient();
  private subscribers = new Map<string, Set<(data: any) => void>>();
  private listening = false;

  /**
   * Attach the 'message' listener to the sub client exactly once and
   * dispatch incoming invalidation messages to registered callbacks.
   */
  private ensureListening(): void {
    if (this.listening || !this.subClient) return;
    this.listening = true;

    this.subClient.on('message', (channel: string, message: string) => {
      try {
        const payload = JSON.parse(message);
        // Channel format: cache:invalidate:<pattern>
        const pattern = channel.replace(/^cache:invalidate:/, '');
        const callbacks = this.subscribers.get(pattern);
        if (callbacks) {
          for (const cb of callbacks) {
            Promise.resolve(cb(payload)).catch((err: Error) => {
              logger.error(`Cache invalidation callback error for ${pattern}:`, err);
            });
          }
        }
      } catch (err) {
        logger.warn('Failed to parse cache invalidation message:', err);
      }
    });
  }

  /**
   * Publish cache invalidation event to all instances.
   */
  async publishCacheInvalidation(pattern: string, data?: any): Promise<void> {
    try {
      const channel = `cache:invalidate:${pattern}`;
      const payload = JSON.stringify({
        pattern,
        data,
        timestamp: Date.now(),
        instanceId: process.env.INSTANCE_ID || 'unknown',
      });

      const client = redisClient.getClient();
      if (client) {
        const subscribers = await client.publish(channel, payload);
        logger.debug(`Published cache invalidation: ${pattern} to ${subscribers} subscribers`);
      }
    } catch (error) {
      logger.error('Error publishing cache invalidation:', error);
    }
  }

  /**
   * Subscribe to cache invalidation events for a given pattern.
   * Registers the callback and ensures the sub client is actually
   * subscribed to the Redis channel.
   */
  async subscribeToCacheInvalidation(
    pattern: string,
    callback: (data: any) => Promise<void>
  ): Promise<void> {
    try {
      const channel = `cache:invalidate:${pattern}`;

      if (!this.subscribers.has(pattern)) {
        this.subscribers.set(pattern, new Set());
        // Subscribe on the sub client so messages are actually received.
        if (this.subClient) {
          this.ensureListening();
          await (this.subClient as any).subscribe(channel);
        }
      }
      this.subscribers.get(pattern)!.add(callback);

      logger.info(`Subscribed to cache invalidation channel: ${channel}`);
    } catch (error) {
      logger.error('Error subscribing to cache invalidation:', error);
    }
  }

  /**
   * Distribute cache data across cluster nodes.
   */
  async distributeCacheData(key: string, value: any, ttl: number): Promise<void> {
    try {
      await cacheService.set(key, value, ttl);
      await this.publishCacheInvalidation(key, {
        action: 'update',
        value,
        ttl,
      });
      logger.debug(`Distributed cache data for key: ${key}`);
    } catch (error) {
      logger.error('Error distributing cache data:', error);
    }
  }

  /**
   * Synchronize cache across all cluster nodes.
   * Uses cursor-based SCAN instead of blocking KEYS.
   */
  async synchronizeCacheAcrossCluster(pattern: string): Promise<void> {
    try {
      const client = redisClient.getClient();
      if (!client) {
        logger.warn('Redis client not available for cache synchronization');
        return;
      }

      // Use SCAN to avoid blocking the Redis server.
      const keys: string[] = [];
      let cursor = '0';
      do {
        const [nextCursor, batch] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
        cursor = nextCursor;
        keys.push(...batch);
      } while (cursor !== '0');

      logger.info(`Synchronizing ${keys.length} cache entries across cluster for pattern: ${pattern}`);

      await this.publishCacheInvalidation(`sync:${pattern}`, {
        action: 'sync',
        pattern,
        keyCount: keys.length,
      });
    } catch (error) {
      logger.error('Error synchronizing cache across cluster:', error);
    }
  }

  /**
   * Get cache statistics across cluster.
   * Uses SCAN instead of KEYS for the key count.
   */
  async getCacheStatistics(): Promise<{
    totalKeys: number;
    memoryUsage: string;
    hitRate: number;
    evictions: number;
  }> {
    try {
      const client = redisClient.getClient();
      if (!client) {
        return { totalKeys: 0, memoryUsage: 'N/A', hitRate: 0, evictions: 0 };
      }

      const info = await client.info('stats');
      const memoryInfo = await client.info('memory');

      const lines = info.split('\r\n');
      const memoryLines = memoryInfo.split('\r\n');

      let hits = 0;
      let misses = 0;
      let evictions = 0;
      let memoryUsage = 'N/A';

      lines.forEach((line) => {
        if (line.includes('keyspace_hits')) hits = parseInt(line.split(':')[1] ?? '0', 10);
        if (line.includes('keyspace_misses')) misses = parseInt(line.split(':')[1] ?? '0', 10);
        if (line.includes('evicted_keys')) evictions = parseInt(line.split(':')[1] ?? '0', 10);
      });
      memoryLines.forEach((line) => {
        if (line.includes('used_memory_human')) memoryUsage = line.split(':')[1] ?? 'N/A';
      });

      // Count keys via SCAN to avoid blocking KEYS *.
      let keyspace = 0;
      let cursor = '0';
      do {
        const [nextCursor, batch] = await client.scan(cursor, 'COUNT', 100);
        cursor = nextCursor;
        keyspace += batch.length;
      } while (cursor !== '0');

      const hitRate = hits + misses > 0 ? (hits / (hits + misses)) * 100 : 0;

      return {
        totalKeys: keyspace,
        memoryUsage,
        hitRate: Math.round(hitRate * 100) / 100,
        evictions,
      };
    } catch (error) {
      logger.error('Error getting cache statistics:', error);
      return { totalKeys: 0, memoryUsage: 'N/A', hitRate: 0, evictions: 0 };
    }
  }

  /**
   * Handle graceful cache drain before shutdown.
   */
  async gracefulShutdown(): Promise<void> {
    try {
      logger.info('Starting graceful cache shutdown');
      await this.publishCacheInvalidation('cluster:shutdown', {
        instanceId: process.env.INSTANCE_ID || 'unknown',
        timestamp: Date.now(),
      });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      logger.info('Graceful cache shutdown completed');
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
    }
  }
}

export default new DistributedCacheManager();
