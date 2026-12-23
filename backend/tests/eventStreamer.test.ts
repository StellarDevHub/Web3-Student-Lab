import { Contract, StrKey, xdr } from '@stellar/stellar-sdk';
import type { Api } from '@stellar/stellar-sdk/rpc';
import { describe, expect, it } from '@jest/globals';
import {
  streamContractEvents,
  type EventRpcClient,
} from '../src/services/eventStreamer.js';

describe('streamContractEvents', () => {
  it('pushes topic filters to RPC and decodes event XDR to native JSON values', async () => {
    const contractId = StrKey.encodeContract(Buffer.alloc(32));
    const topic = xdr.ScVal.scvSymbol('transfer');
    const value = xdr.ScVal.scvSymbol('payload');
    const event: Api.EventResponse = {
      id: 'event-1',
      type: 'contract',
      contractId: new Contract(contractId),
      topic: [topic],
      value,
      ledger: 42,
      ledgerClosedAt: '2026-12-17T00:00:00Z',
      transactionIndex: 0,
      operationIndex: 0,
      inSuccessfulContractCall: true,
      txHash: 'transaction-hash',
    };
    const requests: Api.GetEventsRequest[] = [];
    const client: EventRpcClient = {
      getLatestLedger: async () => ({
        id: 'latest-ledger',
        sequence: 42,
        protocolVersion: '22',
      }),
      getEvents: async (request) => {
        requests.push(request);
        return {
          events: [event],
          cursor: 'next-cursor',
          latestLedger: 42,
          oldestLedger: 1,
          latestLedgerCloseTime: '2026-12-17T00:00:00Z',
          oldestLedgerCloseTime: '2026-12-16T00:00:00Z',
        };
      },
    };
    const controller = new AbortController();
    const stream = streamContractEvents(
      { contractId, topics: ['transfer'] },
      controller.signal,
      client
    );

    const result = await stream.next();
    expect(result.done).toBe(false);
    expect(result.value).toEqual({
      id: 'event-1',
      c: contractId,
      t: ['transfer'],
      v: 'payload',
      l: 42,
      tx: 'transaction-hash',
    });
    expect(requests[0]?.filters[0]?.topics?.[0]?.[0]).toBe(topic.toXDR('base64'));

    controller.abort();
    await stream.next();
  });
});
