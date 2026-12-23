import { Request, Response, NextFunction } from 'express';
import cacheService from './CacheService.js';

interface CacheOptions {
  ttl: number;
  keyGenerator?: (req: Request) => string;
}

export const cacheMiddleware = (options: CacheOptions) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET') {
      return next();
    }

    // Skip caching entirely for authenticated requests unless the caller
    // supplies an explicit keyGenerator that scopes by user.
    const hasAuth = Boolean(req.headers.authorization || req.cookies?.token);
    const userId = (req as any).user?.id;

    const cacheKey = options.keyGenerator
      ? options.keyGenerator(req)
      : hasAuth && userId
        // Include the user ID in the key so User A's response is never
        // served to User B.
        ? `${req.originalUrl || req.url}:uid:${userId}`
        : hasAuth
          // Authorization header present but user not yet decoded — skip cache.
          ? null
          : `${req.originalUrl || req.url}`;

    // No key means we should not cache this request.
    if (!cacheKey) {
      return next();
    }

    try {
      const cachedData = await cacheService.get(cacheKey);

      if (cachedData) {
        res.setHeader('X-Cache', 'HIT');
        return res.json(cachedData);
      }

      res.setHeader('X-Cache', 'MISS');

      const originalJson = res.json.bind(res);
      res.json = function (data: unknown) {
        // Only cache successful responses (2xx). Never cache errors.
        if (res.statusCode >= 200 && res.statusCode < 300) {
          cacheService.set(cacheKey, data, options.ttl).catch(() => {});
        }
        return originalJson(data);
      };

      next();
    } catch (error) {
      next();
    }
  };
};
