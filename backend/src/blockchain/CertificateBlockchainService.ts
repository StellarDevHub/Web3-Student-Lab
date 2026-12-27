import { NetworkError, Networks, rpc } from '@stellar/stellar-sdk';
import logger from '../utils/logger.js';
import { cbManager } from '../lib/circuit-breaker/CircuitBreakerManager.js';
import type { HorizonLedgerIngestionEngine } from '../jobs/horizonLedgerIngestionEngine.js';

/**
 * Status of the Horizon ledger ingestion pipeline (#1418) — surfaced here
 * so anything already asking this service "what's the state of our
 * Stellar integration?" (mode, contract address) can also learn how far
 * behind the ingested transaction history is, without needing to know
 * `HorizonLedgerIngestionEngine` exists.
 */
export interface IngestionStatus {
  chain: string;
  lastIngestedSequence: number | null;
  /** False when the ingestion pipeline has never successfully queried the database. */
  available: boolean;
  error?: string;
}

export type BlockchainMode = 'simulation' | 'live';

/**
 * Thrown when a live-mode operation is attempted but no real Soroban
 * client is configured (#910). Live-mode Soroban RPC integration requires
 * a deployed certificate contract — none exists in this repository yet
 * (no contracts/certificate_* Soroban package defines a mint/verify/
 * getOwner/revoke interface to call). This is distinct from a
 * NetworkError: it means "not wired up", not "the network is down".
 */
export class BlockchainNotConfiguredError extends Error {
  readonly code = 'BLOCKCHAIN_NOT_CONFIGURED' as const;

  constructor(operation: string) {
    super(
      `Cannot perform '${operation}': live Soroban integration is not configured. ` +
        `Set BLOCKCHAIN_SIMULATION_MODE=true (or leave CERTIFICATE_CONTRACT_ID unset) to use ` +
        `simulation mode, or deploy a certificate contract and wire up a real Soroban RPC client.`
    );
    this.name = 'BlockchainNotConfiguredError';
  }
}

/**
 * Re-thrown for genuine Soroban RPC/network failures, so callers can
 * distinguish "the network call itself failed" from
 * BlockchainNotConfiguredError ("there was no real call to make").
 * Reuses the Stellar SDK's own NetworkError type rather than inventing a
 * parallel one.
 */
export function wrapAsNetworkError(operation: string, cause: unknown): NetworkError {
  const message = `Soroban RPC call failed for '${operation}': ${(cause as Error)?.message ?? String(cause)}`;
  return new NetworkError(message, {});
}

/**
 * Certificate Blockchain Service
 * Interfaces with Soroban/Soroban network for certificate NFTs
 *
 * Note: This is an interface layer with simulation mode.
 * Production integration requires deployed Soroban certificate contract.
 */
export class CertificateBlockchainService {
  private network: string;
  private contractId: string;
  private isSimulationMode: boolean;
  private breaker = cbManager.getOrCreateBreaker('stellar-blockchain', {
    failureThreshold: 5,
    successThreshold: 2,
    timeout: 30000,
    windowMs: 10000,
  });

  constructor() {
    this.network = process.env.STELLAR_NETWORK || 'testnet';
    this.contractId = process.env.CERTIFICATE_CONTRACT_ID || '';

    // Respect BLOCKCHAIN_SIMULATION_MODE=false: only enter simulation when
    // explicitly requested or when no contract ID is provided.
    const explicitSimulation = process.env.BLOCKCHAIN_SIMULATION_MODE === 'true';
    const noContractId = !this.contractId;
    this.isSimulationMode = explicitSimulation || noContractId;

    if (!this.isSimulationMode && this.contractId) {
      this.initializeClient();
    }

    if (!this.isSimulationMode && process.env.NODE_ENV === 'production') {
      // In production, fail closed if required live config is missing.
      if (!this.contractId || !process.env.SOROBAN_RPC_URL) {
        throw new BlockchainNotConfiguredError('constructor');
      }
    }

    logger.info(`Blockchain service initialized in ${this.getMode()} mode`, {
      mode: this.getMode(),
      network: this.network,
      contractConfigured: Boolean(this.contractId),
    });
  }

  /**
   * Returns the service's current mode explicitly — 'simulation' or
   * 'live' — rather than callers having to infer it from side effects
   * (#910's "simulation mode is explicit" requirement).
   */
  getMode(): BlockchainMode {
    return this.isSimulationMode ? 'simulation' : 'live';
  }

  /**
   * Initializes the Soroban client.
   *
   * When BLOCKCHAIN_SIMULATION_MODE=false and CERTIFICATE_CONTRACT_ID is set,
   * we do not force simulation mode — we keep live mode active and throw
   * BlockchainNotConfiguredError on operations that have no real contract
   * implementation, rather than silently returning fake hashes.
   */
  private initializeClient(): void {
    logger.info(
      'Live Soroban client requested (CERTIFICATE_CONTRACT_ID set, BLOCKCHAIN_SIMULATION_MODE=false). ' +
        'Operations without a deployed contract implementation will throw BlockchainNotConfiguredError.'
    );
    // isSimulationMode remains false — live mode is active.
    // A real Soroban RPC client would be wired here when a certificate
    // contract is deployed.
  }

  /**
   * Mints a certificate NFT on-chain
   */
  async mintCertificate(metadata: any): Promise<{
    success: boolean;
    tokenId: string;
    transactionHash: string;
    contractAddress: string;
  }> {
    return this.breaker.execute(
      async () => {
        if (this.isSimulationMode) {
          return this.simulateMint(metadata);
        }

        throw new BlockchainNotConfiguredError('mintCertificate');
      },
      (error) => {
        logger.error('Circuit breaker fallback for mintCertificate triggered', error as Error);
        return {
          success: false,
          tokenId: metadata.verification?.tokenId || 'error-token-id',
          transactionHash: 'circuit-breaker-fallback',
          contractAddress: this.contractId || 'UNKNOWN',
        };
      }
    );
  }
}
