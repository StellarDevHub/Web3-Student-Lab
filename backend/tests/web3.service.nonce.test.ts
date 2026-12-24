import crypto from 'node:crypto';
import { ethers } from 'ethers';

jest.mock('../src/db/index.js', () => ({
  __esModule: true,
  default: {
    authNonce: {
      deleteMany: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      delete: jest.fn(),
    },
    student: {
      findUnique: jest.fn(),
      create: jest.fn(),
    },
    $connect: jest.fn(),
    $disconnect: jest.fn(),
  },
}));

jest.mock('../src/auth/auth.service.js', () => ({
  formatUserResponse: (s: unknown) => s,
}));

jest.mock('../src/auth/token.service.js', () => ({
  generateAccessToken: () => 'mock-access-token',
  generateRefreshToken: async () => 'mock-refresh-token',
}));

import prisma from '../src/db/index.js';
import { createNonce, generateNonce, verifySignature } from '../src/auth/web3.service.js';

describe('Web3 Service CSPRNG Nonce Generation (BE-104)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses crypto.randomBytes(32) exclusively and never invokes Math.random()', () => {
    const randomBytesSpy = jest.spyOn(crypto, 'randomBytes');
    const mathRandomSpy = jest.spyOn(Math, 'random').mockImplementation(() => {
      throw new Error('Math.random() must not be used for auth nonces');
    });

    const nonce = generateNonce();

    expect(randomBytesSpy).toHaveBeenCalledTimes(1);
    expect(randomBytesSpy).toHaveBeenCalledWith(32);
    expect(mathRandomSpy).not.toHaveBeenCalled();
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
  });

  it('produces >= 256-bit (32-byte) entropy nonces with zero collisions across batches', () => {
    const sampleSize = 512;
    const seen = new Set<string>();

    for (let i = 0; i < sampleSize; i++) {
      const nonce = generateNonce();
      const decoded = Buffer.from(nonce, 'hex');
      expect(decoded.byteLength).toBe(32);
      expect(decoded.byteLength * 8).toBeGreaterThanOrEqual(256);
      seen.add(nonce);
    }

    expect(seen.size).toBe(sampleSize);
  });

  it('persists CSPRNG nonces in createNonce and verifies wallet signatures end-to-end', async () => {
    const wallet = ethers.Wallet.createRandom();
    (prisma.authNonce.deleteMany as jest.Mock).mockResolvedValue({ count: 0 });
    (prisma.authNonce.create as jest.Mock).mockImplementation(
      async (args: { data: Record<string, unknown> }) => ({ id: 'nonce-1', ...args.data })
    );

    const nonce = await createNonce(wallet.address.toLowerCase());
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(prisma.authNonce.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ walletAddress: wallet.address, nonce }),
      })
    );

    (prisma.authNonce.findFirst as jest.Mock).mockResolvedValue({
      id: 'nonce-1',
      walletAddress: wallet.address,
      nonce,
      expiresAt: new Date(Date.now() + 60_000),
    });
    (prisma.authNonce.delete as jest.Mock).mockResolvedValue({});
    (prisma.student.findUnique as jest.Mock).mockResolvedValue({
      id: 'student-1',
      email: `${wallet.address}@wallet.auth`,
      firstName: 'Wallet',
      lastName: 'User',
      walletAddress: wallet.address,
    });

    const signature = await wallet.signMessage(
      `Sign this message to authenticate with Web3 Student Lab. Nonce: ${nonce}`
    );
    const verified = await verifySignature(wallet.address, signature, nonce);

    expect(verified.user.id).toBe('student-1');
    expect(typeof verified.accessToken).toBe('string');
  });
});
