import { Request, Response, Router } from 'express';
import prisma from '../db/index.js';
import type {
    WebhookDestination,
    WebhookEventPayload,
} from '../services/webhooks/index.js';
import {
    canonicalizeWebhookPayload,
    getDeliveryHistory,
    verifyWebhookSignature,
} from '../services/webhooks/index.js';
import {
    dispatchWebhookEvent,
    verifyWebhookPayloadSignature,
} from '../services/webhookDispatcher.js';
import logger from '../utils/logger.js';
import { idempotency } from '../middleware/idempotency.js';
import { authenticateToken } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/admin.js';

const router: ReturnType<typeof Router> = Router();

const getIngestSecret = (): string => {
  const secret = process.env.WEBHOOK_INGEST_SECRET || process.env.WEBHOOK_SIGNING_SECRET;
  if (!secret) {
    throw new Error('WEBHOOK_INGEST_SECRET or WEBHOOK_SIGNING_SECRET environment variable is required');
  }
  return secret;
};

const extractBody = (body: unknown): {
  event: WebhookEventPayload;
  destinations: WebhookDestination[];
  metadata?: Record<string, unknown>;
} => {
  if (!body || typeof body !== 'object') {
    throw new Error('Request body must be an object');
  }

  const candidate = body as {
    event?: WebhookEventPayload;
    destinations?: WebhookDestination[];
    metadata?: Record<string, unknown>;
  };

  if (!candidate.event || !candidate.destinations || candidate.destinations.length === 0) {
    throw new Error('Request body must include an event and at least one destination');
  }

  return {
    event: candidate.event,
    destinations: candidate.destinations,
    metadata: candidate.metadata ?? {},
  };
};

router.get('/health', async (_req: Request, res: Response) => {
  res.status(200).json({
    status: 'ok',
    mode: 'webhook-dispatch',
  });
});

// GET /deliveries — requires authentication + admin role.
router.get('/deliveries', authenticateToken as any, requireAdmin as any, async (req: Request, res: Response) => {
  try {
    const { url, event, state, limit } = req.query;

    let deliveries = await getDeliveryHistory();

    if (typeof url === 'string' && url.length > 0) {
      deliveries = deliveries.filter((d) => d.destinationUrl.includes(url));
    }
    if (typeof event === 'string' && event.length > 0) {
      deliveries = deliveries.filter((d) => d.eventType === event);
    }
    if (typeof state === 'string' && state.length > 0) {
      deliveries = deliveries.filter((d) => d.state === state);
    }

    const parsedLimit = Number(limit);
    const capped = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 500) : 100;

    return res.status(200).json({
      status: 'success',
      count: deliveries.length,
      deliveries: deliveries.slice(0, capped),
    });
  } catch (error) {
    logger.error('Failed to list webhook deliveries:', error);
    return res.status(500).json({ error: 'Failed to list webhook deliveries' });
  }
});

import {
  getStellarWebhookSecret,
  processStellarHorizonWebhook,
  verifyStellarWebhookSignature,
} from '../services/webhooks/stellarWebhook.service.js';

router.post(['/stellar', '/horizon'], async (req: Request, res: Response) => {
  try {
    const signature = req.header('x-stellar-signature') || req.header('x-webhook-signature') || '';
    const timestamp = req.header('x-stellar-timestamp') || req.header('x-webhook-timestamp') || '';
    const rawPayload = (req as any).rawBody
      ? (req as any).rawBody.toString('utf8')
      : typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body);
    const secret = getStellarWebhookSecret();

    if (!signature || !timestamp) {
      logger.warn('Stellar webhook missing signature or timestamp headers');
      return res.status(401).json({ error: 'Missing webhook signature or timestamp headers' });
    }

    const isValid = verifyStellarWebhookSignature(rawPayload, signature, secret, timestamp);
    if (!isValid) {
      logger.warn('Rejected Stellar Horizon webhook with invalid signature or expired timestamp');
      return res.status(401).json({ error: 'Unauthorized: Invalid signature or expired timestamp' });
    }

    const result = await processStellarHorizonWebhook(req.body);

    return res.status(200).json({
      status: 'success',
      result,
    });
  } catch (error: any) {
    logger.error('Failed to process Stellar Horizon webhook:', error);
    return res.status(400).json({
      error: error instanceof Error ? error.message : 'Failed to process Stellar Horizon webhook',
    });
  }
});

router.post(['/ingest', '/dispatch'], idempotency(), async (req: Request, res: Response) => {
  try {
    const timestamp = req.header('x-webhook-timestamp') || '';
    const signature = req.header('x-webhook-signature') || '';
    // Prefer raw bytes for HMAC; fall back to serialised body only when rawBody unavailable.
    const rawBody = (req as any).rawBody
      ? (req as any).rawBody.toString('utf8')
      : canonicalizeWebhookPayload(req.body);
    const secret = getIngestSecret();

    // Only accept timestamped signatures — bare x-signature-sha256 without a
    // timestamp is replay-vulnerable and is no longer accepted on this endpoint.
    const validTimestamped = signature
      ? verifyWebhookSignature(rawBody, signature, secret, timestamp)
      : false;

    if (!validTimestamped) {
      logger.warn('Rejected webhook dispatch request with invalid or missing timestamped signature');
      return res.status(401).json({ error: 'Invalid webhook signature or missing timestamp' });
    }

    const { event, destinations, metadata } = extractBody(req.body);
    const results = await dispatchWebhookEvent(event, destinations, metadata);

    return res.status(202).json({
      status: 'accepted',
      deliveries: results,
    });
  } catch (error) {
    logger.error('Failed to accept webhook dispatch request:', error);
    return res.status(400).json({
      error: error instanceof Error ? error.message : 'Invalid webhook dispatch request',
    });
  }
});

// GET /subscriptions - requires authentication + admin role; never exposes secret field.
router.get('/subscriptions', authenticateToken as any, requireAdmin as any, async (req: Request, res: Response) => {
  try {
    const subscriptions = await prisma.webhookSubscription.findMany({
      select: {
        id: true,
        url: true,
        events: true,
        active: true,
        createdAt: true,
        updatedAt: true,
        // secret is intentionally omitted
      },
    });
    return res.json(subscriptions);
  } catch (error) {
    logger.error('Failed to get webhook subscriptions:', error);
    return res.status(500).json({ error: 'Failed to fetch webhook subscriptions' });
  }
});

// POST /subscriptions - requires authentication + admin role.
router.post('/subscriptions', authenticateToken as any, requireAdmin as any, idempotency(), async (req: Request, res: Response) => {
  try {
    const { url, secret, events, active } = req.body;

    if (!url || typeof url !== 'string' || (!url.startsWith('http://') && !url.startsWith('https://'))) {
      return res.status(400).json({ error: 'Invalid subscription URL' });
    }

    if (!events || !Array.isArray(events) || events.length === 0 || !events.every((e: unknown) => typeof e === 'string')) {
      return res.status(400).json({ error: 'Events must be a non-empty array of strings' });
    }

    const subscription = await prisma.webhookSubscription.create({
      data: {
        url,
        secret: secret || null,
        events: events as any,
        active: active !== undefined ? Boolean(active) : true,
      },
      select: {
        id: true,
        url: true,
        events: true,
        active: true,
        createdAt: true,
        updatedAt: true,
        // Return secret only on creation so callers can store it.
        secret: true,
      },
    });

    return res.status(201).json(subscription);
  } catch (error: any) {
    logger.error('Failed to create webhook subscription:', error);
    if (error.code === 'P2002') {
      return res.status(409).json({ error: 'Subscription for this URL already exists' });
    }
    return res.status(500).json({ error: 'Failed to create webhook subscription' });
  }
});

// DELETE /subscriptions/:id - requires authentication + admin role.
router.delete('/subscriptions/:id', authenticateToken as any, requireAdmin as any, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (!id || typeof id !== 'string') {
      return res.status(400).json({ error: 'Invalid subscription ID' });
    }

    const exists = await prisma.webhookSubscription.findUnique({
      where: { id },
    });
    if (!exists) {
      return res.status(404).json({ error: 'Subscription not found' });
    }

    await prisma.webhookSubscription.delete({
      where: { id },
    });
    return res.status(204).send();
  } catch (error) {
    logger.error('Failed to delete webhook subscription:', error);
    return res.status(500).json({ error: 'Failed to delete webhook subscription' });
  }
});

export default router;
