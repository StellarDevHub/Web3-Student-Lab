import { get as httpGet } from 'node:http';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { StrKey, xdr } from '@stellar/stellar-sdk';
import streamsRouter from '../src/routes/streams.routes.js';
import { streamContractEvents } from '../src/services/eventStreamer.js';

jest.mock('../src/services/eventStreamer.js', () => {
  const actual = jest.requireActual('../src/services/eventStreamer.js') as typeof import('../src/services/eventStreamer.js');
  return { ...actual, streamContractEvents: jest.fn() };
});

const mockedStream = jest.mocked(streamContractEvents);
const contractId = StrKey.encodeContract(Buffer.alloc(32));

describe('streams routes', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('streams compact decoded events as gzipped SSE and passes topic filters', async () => {
    mockedStream.mockImplementation(async function* () {
      for (let index = 0; index < 100; index += 1) {
        yield {
          id: `event-${index}`,
          c: contractId,
          t: ['transfer'],
          v: 'payload',
          l: 42 + index,
          tx: index.toString(16).padStart(64, '0'),
        };
      }
    });

    const app = express();
    app.use('/streams', streamsRouter);
    const server = app.listen(0);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not start test server.');

    try {
      const { headers, statusCode, wirePayload } = await new Promise<{
        headers: Record<string, string | string[] | undefined>;
        statusCode: number;
        wirePayload: Buffer;
      }>((resolve, reject) => {
        const clientRequest = httpGet(
          {
            hostname: '127.0.0.1',
            port: address.port,
            path: `/streams/events?contractId=${contractId}&topics=transfer%2Cmint`,
            headers: { 'Accept-Encoding': 'gzip' },
          },
          (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk: Buffer) => chunks.push(chunk));
            response.on('end', () =>
              resolve({
                headers: response.headers,
                statusCode: response.statusCode ?? 0,
                wirePayload: Buffer.concat(chunks),
              })
            );
            response.on('error', reject);
          }
        );
        clientRequest.on('error', reject);
      });

      expect(statusCode).toBe(200);
      expect(headers['content-type']).toMatch(/text\/event-stream/);
      expect(headers['content-encoding']).toBe('gzip');
      const decodedStream = gunzipSync(wirePayload).toString('utf8');
      expect(decodedStream).toContain('event: contract');
      expect(decodedStream).toContain('"t":["transfer"]');

      const rawTopic = xdr.ScVal.scvSymbol('transfer').toXDR('base64');
      const rawValue = xdr.ScVal.scvSymbol('payload').toXDR('base64');
      const rawXdrEvents = Array.from({ length: 100 }, (_, index) => ({
        id: `event-${index}`,
        type: 'contract',
        ledger: 42 + index,
        ledgerClosedAt: '2026-12-17T00:00:00Z',
        transactionIndex: index,
        operationIndex: 0,
        inSuccessfulContractCall: true,
        txHash: index.toString(16).padStart(64, '0'),
        contractId,
        topic: [rawTopic],
        value: rawValue,
      }));
      const rawXdrBytes = Buffer.byteLength(JSON.stringify(rawXdrEvents));
      expect(wirePayload.length).toBeLessThan(rawXdrBytes * 0.3);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }

    expect(mockedStream).toHaveBeenCalledWith(
      { contractId, topics: ['transfer', 'mint'] },
      expect.any(AbortSignal)
    );
  });

  it('rejects invalid contracts and topic filters before opening a stream', async () => {
    const app = express();
    app.use('/streams', streamsRouter);

    const invalidContract = await request(app).get('/streams/events?contractId=invalid');
    const invalidTopics = await request(app)
      .get('/streams/events')
      .query({ contractId, topics: 'transfer,not-valid!' });

    expect(invalidContract.status).toBe(400);
    expect(invalidTopics.status).toBe(400);
    expect(mockedStream).not.toHaveBeenCalled();
  });
});
