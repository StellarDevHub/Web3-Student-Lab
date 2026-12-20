//! Ed25519 cryptographic signature verification wrapper.

use soroban_sdk::{Bytes, BytesN, Env};

pub struct Ed25519Verifier;

impl Ed25519Verifier {
    /// Returns `true` if `public_key` is all zero bytes.
    #[inline]
    pub fn is_zero_key(public_key: &BytesN<32>) -> bool {
        public_key.to_array() == [0u8; 32]
    }

    /// Verifies an Ed25519 signature over a message against the expected public key.
    ///
    /// # Panics
    /// Panics if `public_key` is all zeros, the signature is invalid, or the
    /// signature does not match `public_key`.
    #[inline]
    pub fn verify(
        env: &Env,
        public_key: &BytesN<32>,
        message: &Bytes,
        signature: &BytesN<64>,
    ) {
        assert!(!Self::is_zero_key(public_key), "ed25519 public key cannot be zero");
        env.crypto().ed25519_verify(public_key, message, signature);
    }

    /// Attempts to verify an Ed25519 signature, returning `Ok(())` on success
    /// or `Err(())` if the key is zero or verification traps in the host.
    #[inline]
    pub fn try_verify(
        env: &Env,
        public_key: &BytesN<32>,
        message: &Bytes,
        signature: &BytesN<64>,
    ) -> Result<(), ()> {
        if Self::is_zero_key(public_key) {
            return Err(());
        }
        env.crypto().ed25519_verify(public_key, message, signature);
        Ok(())
    }
}
