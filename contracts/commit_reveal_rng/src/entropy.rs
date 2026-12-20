//! # Entropy Management
//!
//! Submodule handling entropy accumulation and bias-resistant random generation.
//!
//! Because block timestamps and hashes can be manipulated or front-run by validators,
//! entropy in this commit-reveal beacon is derived purely from participant secrets.
//! During the reveal phase, each revealed secret (or salt) is validated and XORed
//! into the running entropy accumulator. Upon finalisation, the accumulator is
//! domain-separated and hashed using SHA-256 to produce a uniform random result.

use soroban_sdk::{Bytes, BytesN, Env};

const FINALIZE_DOMAIN_TAG: &[u8] = b"TRELLIS_ENTROPY_FINALIZE_V1";

/// Returns `true` if a 32-byte digest is all zeros.
#[inline]
pub fn is_zero_bytes32(value: &BytesN<32>) -> bool {
    value.to_array() == [0u8; 32]
}

/// Compute the SHA-256 hash of a non-empty secret/salt commitment.
///
/// # Panics
/// Panics if `secret` is empty.
#[inline]
pub fn hash_secret(env: &Env, secret: &Bytes) -> BytesN<32> {
    assert!(!secret.is_empty(), "entropy secret cannot be empty");
    env.crypto().sha256(secret).into()
}

/// Verify that `secret` hashes to the expected `commitment`.
#[inline]
pub fn verify_commitment(env: &Env, secret: &Bytes, commitment: &BytesN<32>) -> bool {
    if secret.is_empty() {
        return false;
    }
    hash_secret(env, secret) == *commitment
}

/// Element-wise XOR of two 32-byte arrays to accumulate entropy.
#[inline]
pub fn xor_bytes32(env: &Env, a: &BytesN<32>, b: &BytesN<32>) -> BytesN<32> {
    let a_arr = a.to_array();
    let b_arr = b.to_array();
    let mut result = [0u8; 32];
    for i in 0..32 {
        result[i] = a_arr[i] ^ b_arr[i];
    }
    BytesN::from_array(env, &result)
}

/// Accumulate a newly revealed secret hash into the existing entropy accumulator.
#[inline]
pub fn accumulate_entropy(
    env: &Env,
    current_entropy: &BytesN<32>,
    secret_hash: &BytesN<32>,
) -> BytesN<32> {
    xor_bytes32(env, current_entropy, secret_hash)
}

/// Finalize entropy with domain separation and SHA-256 for uniform distribution.
pub fn finalize_entropy(env: &Env, entropy_accumulator: &BytesN<32>) -> BytesN<32> {
    let mut preimage = Bytes::from_slice(env, FINALIZE_DOMAIN_TAG);
    let raw: Bytes = entropy_accumulator.clone().into();
    preimage.append(&raw);
    env.crypto().sha256(&preimage).into()
}
