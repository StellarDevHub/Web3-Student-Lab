import { Router, type Request, type Response } from 'express';
import { constants as zlibConstants, createGzip } from 'node:zlib';
import logger from '../utils/logger.js';
import {
  isContractId,
  streamContractEvents,
  type EventStreamOptions,
  type StreamedContractEvent,
} from '../services/eventStreamer.js';

const router: ReturnType<typeof Router> = Router();
const TOPIC_PATTERN = /^[a-zA-Z0-9_]{1,32}$/;

function singleQueryValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseTopics(value: unknown): string[] | null {
  if (value === undefined) return [];
  const rawValues = Array.isArray(value) ? value : [value];
  if (!rawValues.every((item) => typeof item === 'string')) return null;

  const topics = rawValues
    .flatMap((item) => (item as string).split(','))
    .map((topic) => topic.trim())
    .filter(Boolean);

  if (topics.length > 16 || topics.some((topic) => !TOPIC_PATTERN.test(topic))) return null;
  return [...new Set(topics)];
}

function acceptsGzip(request: Request): boolean {
  return (request.get('accept-encoding') ?? '')
    .split(',')
    .some((encoding) => {
      const [name, ...parameters] = encoding.trim().toLowerCase().split(';');
      const quality = parameters.find((parameter) => parameter.trim().startsWith('q='));
      return name === 'gzip' && (quality === undefined || Number(quality.trim().slice(2)) > 0);
    });
}

function parseStartLedger(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return null;
  const ledger = Number(value);
  return Number.isSafeInteger(ledger) ? ledger : null;
}

function sendEvent(
  response: Response,
  gzip: ReturnType<typeof createGzip> | null,
  event: StreamedContractEvent
): void {
  const frame = `id: ${event.id}\nevent: contract\ndata: ${JSON.stringify(event)}\n\n`;
  if (gzip) {
    gzip.write(frame);
    gzip.flush(zlibConstants.Z_SYNC_FLUSH);
  } else {
    response.write(frame);
  }
}

router.get('/events', (request, response) => {
  const contractId = singleQueryValue(request.query.contractId);
  if (!contractId || !isContractId(contractId)) {
    return response.status(400).json({ error: 'A valid contractId query parameter is required.' });
  }

  const topics = parseTopics(request.query.topics ?? request.query.topic);
  if (!topics) {
    return response.status(400).json({
      error: 'topics must contain up to 16 comma-separated symbol names.',
    });
  }

  const startLedger = parseStartLedger(request.query.startLedger);
  if (startLedger === null) {
    return response.status(400).json({ error: 'startLedger must be a positive integer.' });
  }

  const cursor = request.get('last-event-id') || singleQueryValue(request.query.cursor);
  const options: EventStreamOptions = {
    contractId,
    topics,
    ...(startLedger === undefined ? {} : { startLedger }),
    ...(cursor ? { cursor } : {}),
  };
  const abortController = new AbortController();
  const gzip = acceptsGzip(request) ? createGzip({ flush: zlibConstants.Z_SYNC_FLUSH }) : null;
  let heartbeat: NodeJS.Timeout | undefined;

  response.status(200);
  response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  response.setHeader('Cache-Control', 'no-cache, no-transform');
  response.setHeader('Connection', 'keep-alive');
  response.setHeader('X-Accel-Buffering', 'no');
  response.setHeader('Vary', 'Accept-Encoding');
  if (gzip) {
    response.setHeader('Content-Encoding', 'gzip');
    gzip.on('error', (error) => {
      logger.warn('[eventStreamer] Failed to compress SSE response', { error: error.message });
      if (!response.destroyed) response.destroy(error);
    });
    gzip.pipe(response);
  }
  response.flushHeaders();
  if (gzip) {
    gzip.write('retry: 3000\n\n');
    gzip.flush(zlibConstants.Z_SYNC_FLUSH);
  } else {
    response.write('retry: 3000\n\n');
  }

  const writeHeartbeat = () => {
    if (response.destroyed) return;
    const heartbeatFrame = ': keep-alive\n\n';
    if (gzip) {
      gzip.write(heartbeatFrame);
      gzip.flush(zlibConstants.Z_SYNC_FLUSH);
    } else {
      response.write(heartbeatFrame);
    }
  };
  heartbeat = setInterval(writeHeartbeat, 15_000);
  heartbeat.unref();

  const cleanup = () => {
    abortController.abort();
    if (heartbeat) clearInterval(heartbeat);
  };
  response.once('close', cleanup);

  void (async () => {
    try {
      for await (const event of streamContractEvents(options, abortController.signal)) {
        if (response.destroyed) break;
        sendEvent(response, gzip, event);
      }
    } catch (error) {
      logger.warn('[eventStreamer] Soroban event stream failed', {
        contractId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (!response.destroyed) {
        const errorFrame = 'event: error\ndata: {"error":"Event stream temporarily unavailable"}\n\n';
        if (gzip) {
          gzip.write(errorFrame);
          gzip.flush(zlibConstants.Z_SYNC_FLUSH);
        } else {
          response.write(errorFrame);
        }
      }
    } finally {
      cleanup();
      if (!response.destroyed && !response.writableEnded) {
        if (gzip) gzip.end();
        else response.end();
      }
    }
  })();
});

export default router;
