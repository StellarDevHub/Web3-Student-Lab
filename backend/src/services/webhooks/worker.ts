import type { Job } from 'bullmq';
import { isIP } from 'net';
import logger from '../../utils/logger.js';
import {
  endpointCircuitBreaker,
  webhookDeliveryLog,
} from '../webhookDeliveryService.js';
import {
  buildSignedWebhookHeaders,
  canonicalizeWebhookPayload,
  resolveEndpointSecret,
} from './signature.js';
import type { WebhookDeliveryJobData } from './types.js';
import { recordDeliveryState } from './dispatcher.js';
import workerRegistry from '../../metrics/WorkerRegistry.js';
import { shutdownCoordinator } from '../../utils/shutdown.js';

const requestTimeoutMs = Number(process.env.WEBHOOK_REQUEST_TIMEOUT_MS || '5000');
const isProduction = process.env.NODE_ENV === 'production';

export class PermanentWebhookDeliveryError extends Error {
  constructor(message: string, public readonly statusCode?: number) {
    super(message);
    this.name = 'PermanentWebhookDeliveryError';
  }
}

export class SsrfBlockedError extends PermanentWebhookDeliveryError {
  constructor(url: string, reason: string) {
    super(`SSRF blocked: ${url} — ${reason}`);
    this.name = 'SsrfBlockedError';
  }
}

/**
 * Thrown when the destination endpoint's circuit is open (paused after
 * consecutive 5xx errors). The worker defers the job until `resumeAt`
 * without consuming a retry attempt.
 */
export class EndpointPausedError extends Error {
  constructor(public readonly endpointKey: string, public readonly resumeAt: number) {
    super(`Webhook endpoint ${endpointKey} is paused until ${new Date(resumeAt).toISOString()}`);
    this.name = 'EndpointPausedError';
  }
}

const isRetryableStatusCode = (statusCode: number): boolean => {
  return statusCode === 408 || statusCode === 425 || statusCode === 429 || statusCode >= 500;
};

const createAbortController = (timeoutMs: number): { controller: AbortController; timer: NodeJS.Timeout } => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  return { controller, timer };
};

/**
 * Returns true if the given IPv4 or IPv6 address is in a private/reserved range:
 * loopback, RFC1918, link-local, or ULA.
 */
export function isPrivateOrReservedIp(ip: string): boolean {
  // Strip IPv6 brackets
  const addr = ip.replace(/^\[|\]$/g, '');

  // IPv6 loopback / ULA / link-local
  if (isIP(addr) === 6) {
    if (addr === '::1') return true;
    const lower = addr.toLowerCase();
    // Link-local: fe80::/10
    if (lower.startsWith('fe80')) return true;
    // ULA: fc00::/7 (fc** and fd**)
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    return false;
  }

  // IPv4
  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => isNaN(p))) return false;
  const [a, b] = parts;

  // 127.0.0.0/8 (loopback)
  if (a === 127) return true;
  // 10.0.0.0/8
  if (a === 10) return true;
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) return true;
  // 192.168.0.0/16
  if (a === 192 && b === 168) return true;
  // 169.254.0.0/16 (link-local / AWS metadata)
  if (a === 169 && b === 254) return true;
  // 100.64.0.0/10 (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) return true;
  // 0.0.0.0/8
  if (a === 0) return true;

  return false;
}

/**
 * Validate a webhook destination URL against SSRF rules.
 * - In production: only https: is allowed.
 * - Hostname must resolve to a public IP (checked via DNS).
 * - Redirects are disabled (redirect: 'error') so a redirect to an internal
 *   IP cannot bypass the check.
 */
export async function validateWebhookUrl(urlString: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new SsrfBlockedError(urlString, 'invalid URL');
  }

  if (isProduction && parsed.protocol !== 'https:') {
    throw new SsrfBlockedError(urlString, 'only https: is allowed in production');
  }

  const hostname = parsed.hostname;

  // Reject bare IP addresses that are private/reserved.
  if (isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      throw new SsrfBlockedError(urlString, `IP address ${hostname} is in a private/reserved range`);
    }
    return; // Public IP — allow
  }

  // DNS resolution to catch DNS rebinding and internal hostnames.
  try {
    const { promises: dns } = await import('dns');
    const addresses = await dns.lookup(hostname, { all: true });
    for (const { address } of addresses) {
      if (isPrivateOrReservedIp(address)) {
        throw new SsrfBlockedError(
          urlString,
          `hostname ${hostname} resolves to private/reserved IP ${address}`
        );
      }
    }
  } catch (err) {
    if (err instanceof SsrfBlockedError) throw err;
    // DNS failure — block to fail closed in production, allow in dev.
    if (isProduction) {
      throw new SsrfBlockedError(urlString, `DNS resolution failed: ${(err as Error).message}`);
    }
  }
}

export const deliverWebhook = async (
  job: Job<WebhookDeliveryJobData>
): Promise<{ statusCode: number; deliveryId: string }> => {
  const payload = {
    event: job.data.event,
    metadata: job.data.metadata ?? {},
    deliveryId: job.data.deliveryId,
  };

  const { destination } = job.data;
  const attempt = (job.attemptsMade ?? 0) + 1;

  // SSRF check before any network connection.
  await validateWebhookUrl(destination.url);

  const permission = endpointCircuitBreaker.canDeliver(destination);
  if (!permission.allowed) {
    webhookDeliveryLog.record(job.data, {
      status: 'paused',
      nextRetryAt: new Date(permission.resumeAt).toISOString(),
    });
    throw new EndpointPausedError(destination.id ?? destination.url, permission.resumeAt);
  }

  const serializedPayload = canonicalizeWebhookPayload(payload);
  const timestamp = new Date().toISOString();
  const secret = resolveEndpointSecret(destination);
  const headers = buildSignedWebhookHeaders({
    deliveryId: job.data.deliveryId,
    eventType: job.data.event.type,
    payload: serializedPayload,
    secret,
    timestamp,
  });

  const { controller, timer } = createAbortController(requestTimeoutMs);
  let response: Response;

  try {
    response = await fetch(destination.url, {
      method: 'POST',
      headers: {
        ...destination.headers,
        ...headers,
      },
      body: serializedPayload,
      signal: controller.signal,
      // Disable redirects to prevent redirect-based SSRF.
      redirect: 'error',
    } as RequestInit);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    endpointCircuitBreaker.recordServerError(destination, { error: message });
    webhookDeliveryLog.record(job.data, {
      status: 'retrying',
      attempts: attempt,
      lastAttemptAt: timestamp,
      lastError: message,
    });
    throw error;
  } finally {
    clearTimeout(timer);
  }

  if (response.ok) {
    logger.info(
      `Delivered webhook ${job.data.deliveryId} to ${destination.url} with status ${response.status}`
    );
    endpointCircuitBreaker.recordSuccess(destination, response.status);
    webhookDeliveryLog.record(job.data, {
      status: 'delivered',
      attempts: attempt,
      lastAttemptAt: timestamp,
      lastStatusCode: response.status,
      lastError: undefined,
      nextRetryAt: undefined,
    });
    recordDeliveryState(
      job.data.idempotencyKey,
      'delivered',
      job.data.deliveryId,
      job.data.event,
      destination,
      { attemptsMade: attempt }
    );
    return { statusCode: response.status, deliveryId: job.data.deliveryId };
  }

  const statusCode = response.status;
  const responseText = await response.text().catch(() => '');

  if (!isRetryableStatusCode(statusCode)) {
    endpointCircuitBreaker.recordSuccess(destination, statusCode);
    webhookDeliveryLog.record(job.data, {
      status: 'failed',
      attempts: attempt,
      lastAttemptAt: timestamp,
      lastStatusCode: statusCode,
      lastError: `HTTP ${statusCode}: ${responseText.slice(0, 200)}`,
    });
    throw new PermanentWebhookDeliveryError(
      `Non-retryable HTTP ${statusCode} from ${destination.url}`,
      statusCode
    );
  }

  endpointCircuitBreaker.recordServerError(destination, { statusCode });
  webhookDeliveryLog.record(job.data, {
    status: 'retrying',
    attempts: attempt,
    lastAttemptAt: timestamp,
    lastStatusCode: statusCode,
    lastError: `HTTP ${statusCode}: ${responseText.slice(0, 200)}`,
  });
  throw new Error(`Retryable HTTP ${statusCode} from ${destination.url}`);
};

shutdownCoordinator.registerWorker(stopWebhookWorker);
