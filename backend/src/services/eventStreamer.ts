import { rpc, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk';
import type { Api } from '@stellar/stellar-sdk/rpc';
import { SOROBAN_RPC_URL } from '../config/rpcConfig.js';

const EVENT_PAGE_SIZE = 100;
const POLL_INTERVAL_MS = 1_000;

const rpcUrl = new URL(SOROBAN_RPC_URL);
const isLoopbackHost = ['localhost', '127.0.0.1', '[::1]'].includes(rpcUrl.hostname);
const rpcServer = new rpc.Server(SOROBAN_RPC_URL, {
  timeout: 5_000,
  allowHttp: rpcUrl.protocol === 'http:' && isLoopbackHost,
});

export interface EventStreamOptions {
  contractId: string;
  topics: string[];
  startLedger?: number;
  cursor?: string;
}

export interface StreamedContractEvent {
  id: string;
  c: string;
  t: unknown[];
  v: unknown;
  l: number;
  tx: string;
}

export type EventRpcClient = Pick<rpc.Server, 'getEvents' | 'getLatestLedger'>;

function toJsonValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
  if (value instanceof Map) {
    return Object.fromEntries(
      [...value.entries()].map(([key, item]) => [String(toJsonValue(key)), toJsonValue(item)])
    );
  }
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, toJsonValue(item)])
    );
  }
  return value;
}

function decodeEvent(event: Api.EventResponse): StreamedContractEvent {
  return {
    id: event.id,
    c: event.contractId?.toString() ?? '',
    t: event.topic.map((topic) => toJsonValue(scValToNative(topic))),
    v: toJsonValue(scValToNative(event.value)),
    l: event.ledger,
    tx: event.txHash,
  };
}

function buildFilters(contractId: string, topics: string[]): Api.EventFilter[] {
  const contractFilter = { type: 'contract' as const, contractIds: [contractId] };
  if (topics.length === 0) return [contractFilter];

  return topics.map((topic) => ({
    ...contractFilter,
    topics: [[xdr.ScVal.scvSymbol(topic).toXDR('base64')]],
  }));
}

function waitForNextPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, POLL_INTERVAL_MS);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function* streamContractEvents(
  options: EventStreamOptions,
  signal: AbortSignal,
  client: EventRpcClient = rpcServer
): AsyncGenerator<StreamedContractEvent> {
  const filters = buildFilters(options.contractId, options.topics);
  let cursor = options.cursor;
  let startLedger = options.startLedger;

  if (!cursor && startLedger === undefined) {
    startLedger = (await client.getLatestLedger()).sequence;
  }

  while (!signal.aborted) {
    const request: Api.GetEventsRequest = cursor
      ? { filters, cursor, limit: EVENT_PAGE_SIZE }
      : { filters, startLedger: startLedger!, limit: EVENT_PAGE_SIZE };
    const page = await client.getEvents(request);

    for (const event of page.events) {
      cursor = event.id;
      const decoded = decodeEvent(event);
      const firstTopic = decoded.t[0];
      if (
        options.topics.length > 0 &&
        (typeof firstTopic !== 'string' ||
          !options.topics.some((topic) => topic.toLowerCase() === firstTopic.toLowerCase()))
      ) {
        continue;
      }
      yield decoded;
    }

    cursor = page.cursor || cursor;
    startLedger = undefined;

    if (page.events.length === 0) {
      await waitForNextPoll(signal);
    }
  }
}

export function isContractId(value: string): boolean {
  return StrKey.isValidContract(value);
}
