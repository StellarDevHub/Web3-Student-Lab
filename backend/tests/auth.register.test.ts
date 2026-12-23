import express from 'express';
import request from 'supertest';
import { Keypair } from '@stellar/stellar-sdk';

const mockStudentFindUnique = jest.fn();
const mockStudentUpdate = jest.fn();
const mockStudentCreate = jest.fn();
const mockTransaction = jest.fn();

jest.mock('../src/db/index.js', () => ({
  __esModule: true,
  default: {
    student: {
      findUnique: mockStudentFindUnique,
      findFirst: jest.fn(),
      create: mockStudentCreate,
      update: mockStudentUpdate,
      delete: jest.fn(),
      findMany: jest.fn(),
    },
    authNonce: {
      findFirst: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    $transaction: mockTransaction,
    $connect: jest.fn(),
    $disconnect: jest.fn(),
  },
}));

jest.mock('../src/middleware/turnstile.js', () => ({
  requireTurnstile: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

let app: express.Application;

beforeAll(async () => {
  const { default: authRoutes } = await import('../src/routes/auth/auth.routes.js');
  app = express();
  app.use(express.json());
  app.use('/api/v1/auth', authRoutes);
});

describe('POST /api/v1/auth/register duplicate email protection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockTransaction.mockImplementation(
      (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          student: {
            findUnique: mockStudentFindUnique,
            update: mockStudentUpdate,
            create: mockStudentCreate,
          },
        })
    );
  });

  it.each([
    ['an existing account without a wallet', null, Keypair.random().publicKey()],
    ['an existing account with a wallet', Keypair.random().publicKey(), undefined],
  ])('rejects registration for %s without changing or authenticating it', async (_label, walletAddress, submittedWallet) => {
    const existingStudent = {
      id: 'existing-student',
      email: 'existing@example.com',
      password: 'stored-password-hash',
      firstName: 'Existing',
      lastName: 'Student',
      walletAddress,
    };
    mockStudentFindUnique.mockResolvedValue(existingStudent);
    const walletAddressToSubmit = submittedWallet || walletAddress || Keypair.random().publicKey();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const response = await request(app)
        .post('/api/v1/auth/register')
        .send({
          email: existingStudent.email,
          password: 'attacker-password',
          firstName: 'Attacker',
          lastName: 'Account',
          walletAddress: walletAddressToSubmit,
        })
        .expect(409);

      expect(response.body.error).toBe('Student with this email already exists');
      expect(response.body).not.toHaveProperty('token');
      expect(response.body).not.toHaveProperty('accessToken');
      expect(response.body).not.toHaveProperty('refreshToken');
      expect(mockStudentUpdate).not.toHaveBeenCalled();
      expect(mockStudentCreate).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });
});
