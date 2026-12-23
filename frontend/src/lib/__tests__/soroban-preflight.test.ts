import {
  Asset,
  Account,
  Networks,
  Operation,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { buildFeeQuotes, simulateTransactionEnvelope } from '../soroban-preflight';
import { parseFeeStats } from '../stellarFeeStats';
import { buildTransactionXdr } from '../xdr-inspector';

const SOURCE = 'GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR';
const DEST = 'GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U';
const CONTRACT = 'CABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGCK3';

const distribution = {
  max: '900',
  min: '100',
  mode: '100',
  p10: '100',
  p20: '100',
  p30: '100',
  p40: '100',
  p50: '100',
  p60: '150',
  p70: '175',
  p80: '190',
  p90: '200',
  p95: '250',
  p99: '300',
};

const stats = parseFeeStats({
  last_ledger: '1',
  last_ledger_base_fee: '100',
  ledger_capacity_usage: '1',
  fee_charged: distribution,
  max_fee: distribution,
});

function buildClassicEnvelope(): string {
  const transaction = new TransactionBuilder(new Account(SOURCE, '42'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: DEST, asset: Asset.native(), amount: '1' }))
    .setTimeout(180)
    .build();

  return transaction.toEnvelope().toXDR('base64');
}

function buildSorobanEnvelope(): string {
  const built = buildTransactionXdr({
    sourceAccount: SOURCE,
    sequence: '42',
    fee: '100',
    networkPassphrase: Networks.TESTNET,
    memo: { type: 'none' },
    timeoutSeconds: 180,
    operations: [
      {
        id: 'contract-call',
        type: 'invokeHostFunction',
        contractId: CONTRACT,
        functionName: 'ping',
      },
    ],
  });
  if (!built.ok || !built.xdr) throw new Error(built.error);
  return built.xdr;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Soroban fee pre-flight', () => {
  it('uses live inclusion presets and pads each fee by 15%', async () => {
    const preflight = await simulateTransactionEnvelope(buildClassicEnvelope(), Networks.TESTNET);
    const quotes = buildFeeQuotes(preflight, stats);

    expect(quotes.slow.feePerOperation).toBe(115);
    expect(quotes.normal.feePerOperation).toBe(230);
    expect(quotes.fast.feePerOperation).toBe(345);
    expect(quotes.normal.totalFee).toBe(230);
    expect(quotes.normal.totalXlm).toBe(0.000023);
  });

  it('simulates Soroban calls and pads CPU, storage bytes, and resource fee', async () => {
    const simulatedData = new SorobanDataBuilder()
      .setResources(101, 200, 301)
      .setResourceFee('1000')
      .build();
    const simulation = {
      id: '1',
      latestLedger: 1,
      events: [],
      _parsed: true,
      transactionData: new SorobanDataBuilder(simulatedData),
      minResourceFee: '1000',
      result: { auth: [], retval: xdr.ScVal.scvVoid() },
    } as Awaited<ReturnType<InstanceType<typeof rpc.Server>['simulateTransaction']>>;
    const simulate = vi
      .spyOn(rpc.Server.prototype, 'simulateTransaction')
      .mockResolvedValue(simulation);

    const preflight = await simulateTransactionEnvelope(
      buildSorobanEnvelope(),
      Networks.TESTNET,
      'https://soroban-testnet.stellar.org'
    );
    const quotes = buildFeeQuotes(preflight, stats);
    const prepared = TransactionBuilder.fromXDR(quotes.normal.preparedXdr, Networks.TESTNET);

    expect(simulate).toHaveBeenCalledTimes(1);
    expect(quotes.normal.isSoroban).toBe(true);
    expect(quotes.normal.instructions).toBe(117);
    expect(quotes.normal.diskReadBytes).toBe(230);
    expect(quotes.normal.writeBytes).toBe(347);
    expect(quotes.normal.resourceFee).toBe(1150);
    expect(prepared).toBeInstanceOf(Transaction);
    const preparedTx = prepared.toEnvelope().v1().tx();
    expect(preparedTx.fee()).toBe(1380);
    const preparedData = preparedTx.ext().value();
    if (!preparedData) throw new Error('Expected Soroban transaction data');
    expect(preparedData.resources().instructions()).toBe(117);
  });
});
