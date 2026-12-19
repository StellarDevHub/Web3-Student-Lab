/**
 * Minimal ambient declarations for `snarkjs`, which ships without type
 * definitions. Only the APIs used by the ZK prover worker are declared.
 */
declare module 'snarkjs' {
  /** Witness in memory, as produced by `wtns.calculate`. */
  interface WitnessInMemory {
    type: 'mem';
    data?: Uint8Array;
  }

  interface Groth16Proof {
    pi_a: string[];
    pi_b: string[][];
    pi_c: string[];
    protocol?: string;
    curve?: string;
  }

  interface Groth16Result {
    proof: Groth16Proof;
    publicSignals: string[];
  }

  type ProverLogger = Record<string, (...args: unknown[]) => void>;

  const wtns: {
    calculate(
      input: unknown,
      wasmFile: string | Uint8Array,
      witnessFile: string | WitnessInMemory,
      options?: Record<string, unknown>,
    ): Promise<void>;
  };

  const groth16: {
    prove(
      zkeyFile: string | Uint8Array,
      witnessFile: string | WitnessInMemory,
      logger?: ProverLogger,
    ): Promise<Groth16Result>;
    verify(
      verificationKey: unknown,
      publicSignals: string[],
      proof: Groth16Proof,
      logger?: ProverLogger,
    ): Promise<boolean>;
  };

  export { wtns, groth16 };
}
