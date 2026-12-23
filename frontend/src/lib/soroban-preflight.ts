import { rpc, SorobanDataBuilder, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';

import { STROOPS_PER_XLM, suggestedBid, type FeeStats } from './stellarFeeStats';

export type FeeSpeed = 'slow' | 'normal' | 'fast';

const FEE_TARGETS: Record<FeeSpeed, number> = {
  slow: 0.5,
  normal: 0.9,
  fast: 0.99,
};

const SAFETY_PADDING_PERCENT = 15;

export interface TransactionPreflight {
  transaction: Transaction;
  simulation?: Awaited<ReturnType<InstanceType<typeof rpc.Server>['simulateTransaction']>>;
}

export interface FeeQuote {
  speed: FeeSpeed;
  feePerOperation: number;
  inclusionFee: number;
  resourceFee: number;
  totalFee: number;
  totalXlm: number;
  preparedXdr: string;
  isSoroban: boolean;
  instructions: number;
  diskReadBytes: number;
  writeBytes: number;
  readOnlyKeys: number;
  readWriteKeys: number;
}

export async function simulateTransactionEnvelope(
  envelopeXdr: string,
  networkPassphrase: string,
  rpcUrl?: string
): Promise<TransactionPreflight> {
  const parsed = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
  if (!(parsed instanceof Transaction)) {
    throw new Error('Fee preflight only supports standard transaction envelopes');
  }

  const envelope = parsed.toEnvelope();
  if (envelope.switch().name !== 'envelopeTypeTx') {
    throw new Error('Fee preflight requires an unsigned standard transaction envelope');
  }
  if (envelope.v1().signatures().length > 0) {
    throw new Error('Remove existing signatures before running fee preflight');
  }

  const hasSorobanOperation = parsed.operations.some(
    (operation) => operation.type === 'invokeHostFunction'
  );
  if (!hasSorobanOperation) {
    return { transaction: parsed };
  }
  if (!rpcUrl) {
    throw new Error('A Soroban RPC URL for this network is required to simulate this transaction');
  }

  const server = new rpc.Server(rpcUrl);
  const simulation = await server.simulateTransaction(parsed);

  if (rpc.Api.isSimulationError(simulation)) {
    throw new Error(`Soroban simulation failed: ${simulation.error}`);
  }
  if (rpc.Api.isSimulationRestore(simulation)) {
    throw new Error(
      'This transaction needs an expired Soroban footprint restored before it can be signed'
    );
  }

  return { transaction: parsed, simulation };
}

export function buildFeeQuotes(
  preflight: TransactionPreflight,
  stats: FeeStats
): Record<FeeSpeed, FeeQuote> {
  const result = {} as Record<FeeSpeed, FeeQuote>;
  const operationCount = preflight.transaction.operations.length;
  if (operationCount === 0) throw new Error('A transaction needs at least one operation');

  for (const speed of Object.keys(FEE_TARGETS) as FeeSpeed[]) {
    const feePerOperation = padInclusionFee(suggestedBid(stats, FEE_TARGETS[speed]));
    let prepared: Transaction;
    let resourceFee = 0;
    let instructions = 0;
    let diskReadBytes = 0;
    let writeBytes = 0;
    let readOnlyKeys = 0;
    let readWriteKeys = 0;

    if (preflight.simulation) {
      const simulation = preflight.simulation;
      if (!rpc.Api.isSimulationSuccess(simulation)) {
        throw new Error('Soroban simulation did not return usable transaction resources');
      }

      const simulatedData = simulation.transactionData;
      const resources = simulatedData.build().resources();
      instructions = padResource(resources.instructions());
      diskReadBytes = padResource(resources.diskReadBytes());
      writeBytes = padResource(resources.writeBytes());
      readOnlyKeys = resources.footprint().readOnly().length;
      readWriteKeys = resources.footprint().readWrite().length;
      const paddedResourceFee = padResourceFee(simulation.minResourceFee);
      if (paddedResourceFee > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error('Soroban resource fee is outside the safe display range');
      }
      resourceFee = Number(paddedResourceFee);

      const paddedData = new SorobanDataBuilder(simulatedData.build())
        .setResources(instructions, diskReadBytes, writeBytes)
        .setResourceFee(paddedResourceFee.toString())
        .build();
      const assembled = rpc.assembleTransaction(preflight.transaction, simulation).build();
      const builder = TransactionBuilder.cloneFrom(assembled, {
        fee: String(feePerOperation),
        networkPassphrase: preflight.transaction.networkPassphrase,
      });
      prepared = builder.setSorobanData(paddedData).build();
    } else {
      prepared = TransactionBuilder.cloneFrom(preflight.transaction, {
        fee: String(feePerOperation),
        networkPassphrase: preflight.transaction.networkPassphrase,
      }).build();
    }

    const totalFee = prepared.toEnvelope().v1().tx().fee();
    result[speed] = {
      speed,
      feePerOperation,
      inclusionFee: feePerOperation * operationCount,
      resourceFee,
      totalFee,
      totalXlm: totalFee / STROOPS_PER_XLM,
      preparedXdr: prepared.toEnvelope().toXDR('base64'),
      isSoroban: Boolean(preflight.simulation),
      instructions,
      diskReadBytes,
      writeBytes,
      readOnlyKeys,
      readWriteKeys,
    };
  }

  return result;
}

function padInclusionFee(fee: number): number {
  if (!Number.isSafeInteger(fee) || fee < 0) {
    throw new Error('The live fee estimate is outside the safe stroop range');
  }
  return Math.ceil((fee * (100 + SAFETY_PADDING_PERCENT)) / 100);
}

function padResource(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('Soroban simulation returned an invalid resource estimate');
  }
  return Math.ceil((value * (100 + SAFETY_PADDING_PERCENT)) / 100);
}

function padResourceFee(fee: string): bigint {
  if (!/^\d+$/.test(fee)) {
    throw new Error('Soroban simulation returned an invalid resource fee');
  }
  const amount = BigInt(fee);
  return (amount * BigInt(100 + SAFETY_PADDING_PERCENT) + 99n) / 100n;
}
