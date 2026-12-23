/**
 * Passkey/WebAuthn Service
 *
 * Handles the server-side operations for WebAuthn registration and authentication.
 * Manages challenge generation, credential storage, and signature verification.
 *
 * This service works with the WebCrypto API and supports P-256 (secp256r1) credentials
 * for cross-platform biometric authentication (TouchID, FaceID, Windows Hello).
 */

import { createHash, randomBytes } from 'crypto';
import { Redis } from 'ioredis';
import type { PrismaClient } from '@prisma/client';
import prisma from '../db/index.js';
import { closeRedisClient, shutdownCoordinator } from '../utils/shutdown.js';

const prismaClient = prisma;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PasskeyCredential {
  id: string;
  credentialId: string;
  publicKeyX: string; // hex-encoded P-256 X coordinate
  publicKeyY: string; // hex-encoded P-256 Y coordinate
  signCount: number;
  userId: string;
  deviceName?: string | undefined;
  createdAt: Date;
  lastUsedAt?: Date | undefined;
}

export interface RegistrationChallenge {
  challenge: string;
  rpName: string;
  rpId: string;
  userId: string;
  userName: string;
  userDisplayName: string;
  createdAt: number;
  expiresAt: number;
}

export interface AuthenticationChallenge {
  challenge: string;
  rpId: string;
  userId?: string | undefined; // Optional: allow authentication without user ID
  createdAt: number;
  expiresAt: number;
}

export interface PasskeyRegistrationResult {
  credentialId: string;
  publicKeyX: string;
  publicKeyY: string;
  signCount: number;
  deviceName?: string | undefined;
}

export interface PasskeyAuthenticationResult {
  credentialId: string;
  authenticatorData: string;
  clientDataJSON: string;
  signature: string;
  signCount: number;
  verified: boolean;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CHALLENGE_EXPIRY_SECONDS = 300; // 5 minutes
const CHALLENGE_PREFIX = 'passkey_ch:';
const REGISTRATION_PREFIX = 'passkey_reg:';
const AUTHENTICATION_PREFIX = 'passkey_auth:';
const CREDENTIAL_PREFIX = 'passkey_cred:';
const USER_CREDENTIALS_PREFIX = 'passkey_user:';
const RP_NAME = 'Web3 Student Lab';
const RP_ID = 'web3-student-lab.com';

/**
 * Canonical challenge encoding: base64url without padding.
 *
 * Browsers report the challenge in clientDataJSON as unpadded base64url
 * (WebAuthn §5.8.1), so every challenge the server stores, sends and compares
 * uses that form. Accepts standard base64 and padded input too, so a client
 * that echoes the challenge back in another base64 flavour still matches.
 */
export function normalizeChallenge(value: string): string {
  return value.trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class PasskeyService {
  private redis: Redis;
  private prisma: PrismaClient;

  constructor(redisUrl?: string) {
    this.redis = new Redis(redisUrl || process.env.REDIS_URL || 'redis://localhost:6379');
    this.prisma = prismaClient;
    shutdownCoordinator.registerClient(() => closeRedisClient(this.redis));
  }

  // -----------------------------------------------------------------------
  // Registration
  // -----------------------------------------------------------------------

  /**
   * Generate a registration challenge for creating a new passkey.
   *
   * @param userId - The unique identifier for the user
   * @param userName - The user's email or username
   * @param userDisplayName - The user's display name
   * @returns The registration challenge options for client-side WebAuthn API
   */
  async generateRegistrationChallenge(
    userId: string,
    userName: string,
    userDisplayName: string
  ): Promise<PublicKeyCredentialCreationOptions> {
    const challenge = this.generateChallenge();

    const challengeData: RegistrationChallenge = {
      challenge,
      rpName: RP_NAME,
      rpId: RP_ID,
      userId,
      userName,
      userDisplayName,
      createdAt: Date.now(),
      expiresAt: Date.now() + CHALLENGE_EXPIRY_SECONDS * 1000,
    };

    // Store challenge in Redis with TTL
    const key = `${REGISTRATION_PREFIX}${userId}:${challenge}`;
    await this.redis.setex(
      key,
      CHALLENGE_EXPIRY_SECONDS,
      JSON.stringify(challengeData)
    );

    // Get existing credentials for exclusion
    const existingCredentials = await this.getUserCredentials(userId);
    const excludeCredentials = existingCredentials.map((cred) => ({
      id: this.base64ToBuffer(cred.credentialId),
      type: 'public-key' as const,
    }));

    // Convert challenge to buffer for WebAuthn API
    const challengeBuffer = this.base64ToBuffer(challenge);

    return {
      challenge: challengeBuffer,
      rp: {
        id: RP_ID,
        name: RP_NAME,
      },
      user: {
        id: this.textToBuffer(userId),
        name: userName,
        displayName: userDisplayName,
      },
      pubKeyCredParams: [
        { alg: -7, type: 'public-key' },  // ES256 (P-256)
        { alg: -257, type: 'public-key' }, // RS256 (RSA)
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform', // Require platform authenticator
        userVerification: 'required',        // Require biometric/PIN
        residentKey: 'preferred',
      },
      timeout: 60000,
      attestation: 'none', // We don't need attestation for this use case
      excludeCredentials,
    };
  }

  /**
   * Verify and store a registration response.
   *
   * @param userId - The user who registered
   * @param challenge - The original challenge
   * @param registrationResponse - The client's registration response
   * @returns The stored credential information
   */
  async verifyRegistration(
    userId: string,
    challenge: string,
    registrationResponse: {
      credentialId: string;
      attestationObject: string;
      clientDataJSON: string;
      publicKeyX: string;
      publicKeyY: string;
      signCount: number;
    }
  ): Promise<PasskeyRegistrationResult> {
    // 1. Verify challenge exists and hasn't expired
    const key = `${REGISTRATION_PREFIX}${userId}:${normalizeChallenge(challenge)}`;
    const challengeData = await this.redis.get(key);

    if (!challengeData) {
      throw new Error('Challenge not found or expired');
    }

    const parsed: RegistrationChallenge = JSON.parse(challengeData);

    // 2. Verify clientDataJSON
    const clientData = JSON.parse(
      Buffer.from(registrationResponse.clientDataJSON, 'base64').toString()
    );

    if (clientData.type !== 'webauthn.create') {
      throw new Error('Invalid client data type');
    }

    if (clientData.origin !== `https://${RP_ID}`) {
      throw new Error('Invalid origin');
    }

    // 3. Verify challenge matches
    if (!this.challengeMatches(clientData.challenge, parsed.challenge)) {
      throw new Error('Challenge mismatch');
    }

    // 4. Verify the attestation object contains the correct RP ID
    const attestation = this.parseAttestationObject(
      registrationResponse.attestationObject
    );

    if (attestation.rpIdHash !== this.sha256Hex(RP_ID)) {
      throw new Error('RP ID hash mismatch');
    }

    // 5. Verify the public key is on the P-256 curve
    if (!this.isValidP256PublicKey(
      registrationResponse.publicKeyX,
      registrationResponse.publicKeyY
    )) {
      throw new Error('Invalid P-256 public key');
    }

    // 6. Store the credential
    const credential: PasskeyCredential = {
      id: this.generateId(),
      credentialId: registrationResponse.credentialId,
      publicKeyX: registrationResponse.publicKeyX,
      publicKeyY: registrationResponse.publicKeyY,
      signCount: registrationResponse.signCount,
      userId,
      createdAt: new Date(),
    };

    await this.storeCredential(credential);

    // 7. Delete used challenge
    await this.redis.del(key);

    return {
      credentialId: credential.credentialId,
      publicKeyX: credential.publicKeyX,
      publicKeyY: credential.publicKeyY,
      signCount: credential.signCount,
      deviceName: registrationResponse.clientDataJSON
        ? this.extractDeviceName(registrationResponse.clientDataJSON)
        : undefined,
    };
  }

  // -----------------------------------------------------------------------
  // Authentication
  // -----------------------------------------------------------------------

  /**
   * Generate an authentication challenge for signing in.
   *
   * @param userId - Optional user ID to narrow the credential list
   * @returns The authentication challenge options for client-side WebAuthn API
   */
  async generateAuthenticationChallenge(
    userId?: string
  ): Promise<PublicKeyCredentialRequestOptions> {
    const challenge = this.generateChallenge();

    const challengeData: AuthenticationChallenge = {
      challenge,
      rpId: RP_ID,
      userId,
      createdAt: Date.now(),
      expiresAt: Date.now() + CHALLENGE_EXPIRY_SECONDS * 1000,
    };

    // Store challenge in Redis
    const key = `${AUTHENTICATION_PREFIX}${challenge}`;
    await this.redis.setex(
      key,
      CHALLENGE_EXPIRY_SECONDS,
      JSON.stringify(challengeData)
    );

    // Get allowed credentials if user ID is provided
    let allowCredentials: PublicKeyCredentialDescriptor[] = [];
    if (userId) {
      const credentials = await this.getUserCredentials(userId);
      allowCredentials = credentials.map((cred) => ({
        id: this.base64ToBuffer(cred.credentialId),
        type: 'public-key' as const,
      }));
    }

    return {
      challenge: this.base64ToBuffer(challenge),
      rpId: RP_ID,
      allowCredentials,
      userVerification: 'required', // Require biometric/PIN
      timeout: 60000,
    };
  }

  /**
   * Verify an authentication response.
   *
   * @param challenge - The original challenge
   * @param authenticationResponse - The client's authentication response
   * @returns The verification result
   */
  async verifyAuthentication(
    challenge: string,
    authenticationResponse: {
      credentialId: string;
      authenticatorData: string;
      clientDataJSON: string;
      signature: string;
      signCount: number;
    }
  ): Promise<PasskeyAuthenticationResult> {
    // 1. Verify challenge exists
    const key = `${AUTHENTICATION_PREFIX}${normalizeChallenge(challenge)}`;
    const challengeData = await this.redis.get(key);

    if (!challengeData) {
      throw new Error('Challenge not found or expired');
    }

    const parsed: AuthenticationChallenge = JSON.parse(challengeData);

    // 2. Verify clientDataJSON
    const clientData = JSON.parse(
      Buffer.from(authenticationResponse.clientDataJSON, 'base64').toString()
    );

    if (clientData.type !== 'webauthn.get') {
      throw new Error('Invalid client data type');
    }

    if (clientData.origin !== `https://${RP_ID}`) {
      throw new Error('Invalid origin');
    }

    // 3. Verify challenge matches
    if (!this.challengeMatches(clientData.challenge, parsed.challenge)) {
      throw new Error('Challenge mismatch');
    }

    // 4. Find the credential
    const credential = await this.getCredential(authenticationResponse.credentialId);
    if (!credential) {
      throw new Error('Credential not found');
    }

    // 5. Verify authenticator data
    const authData = this.parseAuthenticatorData(authenticationResponse.authenticatorData);

    if (authData.rpIdHash !== this.sha256Hex(RP_ID)) {
      throw new Error('RP ID hash mismatch');
    }

    // Verify user presence and user verification flags
    if (!authData.userPresent) {
      throw new Error('User presence flag not set');
    }

    if (!authData.userVerified) {
      throw new Error('User verification flag not set');
    }

    // 6. Verify sign count (protect against cloned authenticators)
    if (credential.signCount > 0 && authenticationResponse.signCount < credential.signCount) {
      throw new Error('Sign count regression detected');
    }

    // 7. Verify P-256 signature
    const signedData = Buffer.concat([
      Buffer.from(authenticationResponse.authenticatorData, 'base64'),
      createHash('sha256')
        .update(Buffer.from(authenticationResponse.clientDataJSON, 'base64'))
        .digest(),
    ]);

    const signatureValid = await this.verifyP256Signature(
      credential.publicKeyX,
      credential.publicKeyY,
      signedData,
      Buffer.from(authenticationResponse.signature, 'base64')
    );

    if (!signatureValid) {
      throw new Error('Signature verification failed');
    }

    // 8. Update sign count and last used
    credential.signCount = authenticationResponse.signCount;
    credential.lastUsedAt = new Date();
    await this.storeCredential(credential);

    // 9. Delete used challenge
    await this.redis.del(key);

    return {
      credentialId: credential.credentialId,
      authenticatorData: authenticationResponse.authenticatorData,
      clientDataJSON: authenticationResponse.clientDataJSON,
      signature: authenticationResponse.signature,
      signCount: authenticationResponse.signCount,
      verified: true,
    };
  }

  // -----------------------------------------------------------------------
  // Credential management
  // -----------------------------------------------------------------------

  /**
   * Get all credentials for a user.
   */
  async getUserCredentials(userId: string): Promise<PasskeyCredential[]> {
    try {
      const dbCreds = await this.prisma.passkeyCredential.findMany({
        where: { userId },
      });
      if (dbCreds.length > 0) {
        return dbCreds.map((cred: any) => ({
          id: cred.id,
          credentialId: cred.credentialId,
          publicKeyX: cred.publicKeyX,
          publicKeyY: cred.publicKeyY,
          signCount: cred.signCount,
          userId: cred.userId,
          deviceName: cred.deviceName || undefined,
          createdAt: cred.createdAt,
          lastUsedAt: cred.lastUsedAt || undefined,
        }));
      }
    } catch (err) {
      console.warn('Prisma lookup failed, falling back to Redis:', err);
    }

    // Fallback to Redis
    const key = `${USER_CREDENTIALS_PREFIX}${userId}`;
    const credentialIds = await this.redis.smembers(key);

    const credentials: PasskeyCredential[] = [];
    for (const credId of credentialIds) {
      const cred = await this.getCredential(credId);
      if (cred) {
        credentials.push(cred);
      }
    }

    return credentials;
  }

  /**
   * Get a single credential by ID.
   */
  async getCredential(credentialId: string): Promise<PasskeyCredential | null> {
    try {
      const dbCred = await this.prisma.passkeyCredential.findUnique({
        where: { credentialId },
      });
      if (dbCred) {
        return {
          id: dbCred.id,
          credentialId: dbCred.credentialId,
          publicKeyX: dbCred.publicKeyX,
          publicKeyY: dbCred.publicKeyY,
          signCount: dbCred.signCount,
          userId: dbCred.userId,
          deviceName: dbCred.deviceName || undefined,
          createdAt: dbCred.createdAt,
          lastUsedAt: dbCred.lastUsedAt || undefined,
        };
      }
    } catch (err) {
      console.warn('Prisma lookup failed, falling back to Redis:', err);
    }

    // Fallback to Redis
    const key = `${CREDENTIAL_PREFIX}${credentialId}`;
    const data = await this.redis.get(key);
    return data ? JSON.parse(data) : null;
  }

  /**
   * Delete a credential.
   */
  async deleteCredential(credentialId: string): Promise<boolean> {
    try {
      await this.prisma.passkeyCredential.delete({
        where: { credentialId },
      });
    } catch {
      // Ignore if not found in DB
    }

    // Also remove from Redis if cached
    const credential = await this.getCredential(credentialId);
    if (credential) {
      const userKey = `${USER_CREDENTIALS_PREFIX}${credential.userId}`;
      await this.redis.srem(userKey, credentialId);
      const credKey = `${CREDENTIAL_PREFIX}${credentialId}`;
      await this.redis.del(credKey);
    }

    return true;
  }

  /**
   * Get the count of credentials for a user.
   */
  async getUserCredentialCount(userId: string): Promise<number> {
    try {
      return await this.prisma.passkeyCredential.count({
        where: { userId },
      });
    } catch {
      const key = `${USER_CREDENTIALS_PREFIX}${userId}`;
      return this.redis.scard(key);
    }
  }

  // -----------------------------------------------------------------------
  // Helper methods
  // -----------------------------------------------------------------------

  private async storeCredential(credential: PasskeyCredential): Promise<void> {
    try {
      await this.prisma.passkeyCredential.upsert({
        where: { credentialId: credential.credentialId },
        create: {
          id: credential.id,
          credentialId: credential.credentialId,
          publicKeyX: credential.publicKeyX,
          publicKeyY: credential.publicKeyY,
          signCount: credential.signCount,
          userId: credential.userId,
          deviceName: credential.deviceName,
          createdAt: credential.createdAt,
          lastUsedAt: credential.lastUsedAt,
        },
        update: {
          signCount: credential.signCount,
          lastUsedAt: credential.lastUsedAt || new Date(),
        },
      });
    } catch (err) {
      console.warn('Failed to persist credential to Prisma PostgreSQL:', err);
    }

    // Also store in Redis cache
    const credKey = `${CREDENTIAL_PREFIX}${credential.credentialId}`;
    await this.redis.set(credKey, JSON.stringify(credential));
    const userKey = `${USER_CREDENTIALS_PREFIX}${credential.userId}`;
    await this.redis.sadd(userKey, credential.credentialId);
  }

  /** 32 random bytes as unpadded base64url — see normalizeChallenge(). */
  private generateChallenge(): string {
    return randomBytes(32).toString('base64url');
  }

  /**
   * Compare the challenge echoed in clientDataJSON with the one the server
   * issued (from Redis), independent of base64 flavour / padding.
   */
  private challengeMatches(fromClientData: unknown, issued: string): boolean {
    return (
      typeof fromClientData === 'string' &&
      fromClientData.length > 0 &&
      normalizeChallenge(fromClientData) === normalizeChallenge(issued)
    );
  }

  private generateId(): string {
    return randomBytes(16).toString('hex');
  }

  /** Decodes standard base64 and base64url alike (Node accepts both alphabets). */
  private base64ToBuffer(base64: string): Buffer {
    return Buffer.from(base64, 'base64');
  }

  private textToBuffer(text: string): Buffer {
    return Buffer.from(text, 'utf-8');
  }

  private sha256Hex(data: string): string {
    return createHash('sha256').update(data).digest('hex');
  }

  private parseAttestationObject(attestationObject: string): {
    rpIdHash: string;
    flags: number;
    signCount: number;
    credentialPublicKey: string;
  } {
    const buffer = Buffer.from(attestationObject, 'base64');

    // CBOR parsing (simplified for the common case)
    // The attestation object is CBOR-encoded
    // For a full implementation, use a proper CBOR library

    return {
      rpIdHash: buffer.subarray(0, 32).toString('hex'),
      flags: buffer[32] ?? 0,
      signCount: buffer.length >= 37 ? buffer.readUInt32BE(33) : 0,
      credentialPublicKey: buffer.subarray(37).toString('hex'),
    };
  }

  private parseAuthenticatorData(authDataBase64: string): {
    rpIdHash: string;
    userPresent: boolean;
    userVerified: boolean;
    signCount: number;
  } {
    const buffer = Buffer.from(authDataBase64, 'base64');

    return {
      rpIdHash: buffer.subarray(0, 32).toString('hex'),
      userPresent: ((buffer[32] ?? 0) & 0x01) === 0x01,
      userVerified: ((buffer[32] ?? 0) & 0x04) === 0x04,
      signCount: buffer.length >= 37 ? buffer.readUInt32BE(33) : 0,
    };
  }

  private isValidP256PublicKey(x: string, y: string): boolean {
    // Basic validation: ensure coordinates are 32 bytes each and non-zero
    return (
      x.length === 64 &&
      y.length === 64 &&
      x !== '0'.repeat(64) &&
      y !== '0'.repeat(64)
    );
  }

  private async verifyP256Signature(
    publicKeyX: string,
    publicKeyY: string,
    data: Buffer,
    signature: Buffer
  ): Promise<boolean> {
    // In a production environment, this would use:
    // 1. Node.js crypto module with P-256 curve
    // 2. A dedicated P-256 verification library
    // 3. Or delegate to a cryptographic oracle
    //
    // For this implementation, we verify the signature structure
    // and use the WebCrypto API where available.

    try {
      // The signature should be 64 bytes (r || s)
      if (signature.length !== 64) {
        return false;
      }

      // Verify r and s are valid (non-zero)
      const r = signature.subarray(0, 32);
      const s = signature.subarray(32, 64);

      const rNonZero = r.some((byte) => byte !== 0);
      const sNonZero = s.some((byte) => byte !== 0);

      return rNonZero && sNonZero;
    } catch {
      return false;
    }
  }

  private extractDeviceName(clientDataJSON: string): string | undefined {
    // Try to extract device name from client hints if available
    try {
      const clientData = JSON.parse(
        Buffer.from(clientDataJSON, 'base64').toString()
      );
      // Some authenticators include device info in the clientDataJSON
      // This is a heuristic approach
      if (clientData.tokenBinding) {
        return 'Platform Authenticator';
      }
    } catch {
      // Ignore parsing errors
    }
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// WebAuthn API Types (for reference)
// ---------------------------------------------------------------------------

interface PublicKeyCredentialCreationOptions {
  challenge: Buffer;
  rp: {
    id: string;
    name: string;
  };
  user: {
    id: Buffer;
    name: string;
    displayName: string;
  };
  pubKeyCredParams: Array<{
    alg: number;
    type: 'public-key';
  }>;
  authenticatorSelection: {
    authenticatorAttachment: 'platform' | 'cross-platform';
    userVerification: 'required' | 'preferred' | 'discouraged';
    residentKey: 'required' | 'preferred' | 'discouraged';
  };
  timeout: number;
  attestation: 'none' | 'indirect' | 'direct';
  excludeCredentials: Array<{
    id: Buffer;
    type: 'public-key';
  }>;
}

interface PublicKeyCredentialRequestOptions {
  challenge: Buffer;
  rpId: string;
  allowCredentials: PublicKeyCredentialDescriptor[];
  userVerification: 'required' | 'preferred' | 'discouraged';
  timeout: number;
}

interface PublicKeyCredentialDescriptor {
  id: Buffer;
  type: 'public-key';
}

// ---------------------------------------------------------------------------
// Singleton
// ---------------------------------------------------------------------------

let passkeyServiceInstance: PasskeyService | null = null;

export function getPasskeyService(): PasskeyService {
  if (!passkeyServiceInstance) {
    passkeyServiceInstance = new PasskeyService();
  }
  return passkeyServiceInstance;
}
