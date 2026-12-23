import { randomUUID, createHash } from 'crypto';
import type { JobsOptions } from 'bullmq';
import logger, { getTraceId } from '../../utils/logger.js';
import {
  webhookDeliveryQueue,
  WEBHOOK_DELIVERY_QUEUE_NAME,
} from './queue.js';
import type {
  WebhookDeliveryJobData,
  WebhookDeliveryRequest,
  WebhookDestination,
  WebhookEventPayload,
  WebhookDeliveryHistoryEntry,
  WebhookDeliveryState,
} from './types.js';
import { getRedisClient } from '../../utils/redis.js';

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

/**
 * Hash an idempotency key with SHA-256 so the resulting string contains
 * only hex characters and is safe to use as a BullMQ jobId (no colons).
 */
export const hashIdempotencyKey = (raw: string): string => {
  return createHash('sha256').update(raw).digest('hex');
};

export const buildIdempotencyKey = (
  event: WebhookEventPayload,
  destination: WebhookDestination
): string => {
  return `${event.id}:${destination.url}`;
};

const deliveryStateKey = (hashedKey: string): string =>
  `webhook:delivery:${hashedKey}`;

export const getDeliveryHistory = async (): Promise<WebhookDeliveryHistoryEntry[]> => {
  try {
    const client = getRedisClient();
    const keys = await client.keys('webhook:delivery:*');
    if (keys.length === 0) return [];
    const values = await client.mget(...keys);
    const entries: WebhookDeliveryHistoryEntry[] = [];
    for (const v of values) {
      if (v) {
        try {
          entries.push(JSON.parse(v) as WebhookDeliveryHistoryEntry);
        } catch {
          // skip malformed entries
        }
      }
    }
    return entries.sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
  } catch {
    return [];
  }
};

export const recordDeliveryState = async (
  idempotencyKey: string,
  state: WebhookDeliveryState,
  deliveryId: string,
  event: WebhookEventPayload,
  destination: WebhookDestination,
  overrides?: Partial<Pick<WebhookDeliveryHistoryEntry, 'attemptsMade' | 'error'>>
): Promise<void> => {
  try {
    const hashed = hashIdempotencyKey(idempotencyKey);
    const key = deliveryStateKey(hashed);
    const client = getRedisClient();

    const existing = await client.get(key);
    if (existing) {
      const parsed = JSON.parse(existing) as WebhookDeliveryHistoryEntry;
      if (parsed.state === 'delivered' && state === 'pending') {
        return;
      }
    }

    const entry: WebhookDeliveryHistoryEntry = {
      idempotencyKey,
      state,
      deliveryId,
      destinationUrl: destination.url,
      eventId: event.id,
      eventType: event.type,
      updatedAt: new Date().toISOString(),
      ...(overrides?.attemptsMade !== undefined ? { attemptsMade: overrides.attemptsMade } : {}),
      ...(overrides?.error !== undefined ? { error: overrides.error } : {}),
    };

    await client.setex(key, IDEMPOTENCY_TTL_SECONDS, JSON.stringify(entry));
  } catch (err) {
    logger.warn(`Failed to record delivery state for ${idempotencyKey}:`, err);
  }
};

export const isDuplicateDelivery = async (idempotencyKey: string): Promise<boolean> => {
  try {
    const hashed = hashIdempotencyKey(idempotencyKey);
    const key = deliveryStateKey(hashed);
    const raw = await getRedisClient().get(key);
    if (!raw) return false;
    const existing = JSON.parse(raw) as WebhookDeliveryHistoryEntry;
    return existing.state === 'pending' || existing.state === 'delivered';
  } catch {
    return false;
  }
};

export const buildWebhookDeliveryJob = (request: WebhookDeliveryRequest): WebhookDeliveryJobData => {
  const idempotencyKey = request.idempotencyKey ?? buildIdempotencyKey(request.event, request.destination);
  return {
    deliveryId: randomUUID(),
    destination: request.destination,
    event: request.event,
    metadata: request.metadata ?? {},
    traceId: getTraceId() ?? '',
    idempotencyKey,
  };
};

export const buildWebhookJobOptions = (overrides: Partial<JobsOptions> = {}): JobsOptions => {
  return {
    priority: 10,
    ...overrides,
  };
};

export const enqueueWebhookDelivery = async (
  request: WebhookDeliveryRequest,
  overrides: Partial<JobsOptions> = {}
): Promise<{ deliveryId: string; queue: string; duplicate?: boolean }> => {
  return enqueueWebhookDeliveryToQueue(webhookDeliveryQueue, request, overrides);
};

export const enqueueWebhookDeliveryToQueue = async (
  queue: Pick<typeof webhookDeliveryQueue, 'add'>,
  request: WebhookDeliveryRequest,
  overrides: Partial<JobsOptions> = {}
): Promise<{ deliveryId: string; queue: string; duplicate?: boolean }> => {
  const idempotencyKey = request.idempotencyKey ?? buildIdempotencyKey(request.event, request.destination);

  if (await isDuplicateDelivery(idempotencyKey)) {
    logger.info(`Duplicate webhook delivery suppressed for ${idempotencyKey}`);
    // Return a placeholder deliveryId for the duplicate response.
    return {
      deliveryId: randomUUID(),
      queue: WEBHOOK_DELIVERY_QUEUE_NAME,
      duplicate: true,
    };
  }

  const job = buildWebhookDeliveryJob({ ...request, idempotencyKey });
  await recordDeliveryState(idempotencyKey, 'pending', job.deliveryId, job.event, job.destination);

  // Hash the idempotency key so the BullMQ jobId contains no ':' characters.
  const hashedJobId = hashIdempotencyKey(idempotencyKey);

  await queue.add(job.event.type as any, job, {
    ...buildWebhookJobOptions(overrides),
    jobId: hashedJobId,
  });

  logger.info(`Queued webhook delivery ${job.deliveryId} for ${job.destination.url}`);

  return {
    deliveryId: job.deliveryId,
    queue: WEBHOOK_DELIVERY_QUEUE_NAME,
  };
};

export const enqueueWebhookDeliveries = async (
  event: WebhookEventPayload,
  destinations: WebhookDestination[],
  metadata: Record<string, unknown> = {}
): Promise<Array<{ deliveryId: string; queue: string; duplicate?: boolean }>> => {
  const jobs = destinations.map((destination) =>
    enqueueWebhookDelivery({
      destination,
      event,
      metadata,
    })
  );

  return Promise.all(jobs);
};
