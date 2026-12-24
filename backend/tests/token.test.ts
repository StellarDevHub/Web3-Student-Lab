import fs from 'fs';
import path from 'path';
import {
  generateRefreshToken,
  rotateRefreshToken,
  verifyRefreshToken,
  revokeFamily,
  revokeAllUserTokens,
  getUserFamiliesKey,
} from '../src/auth/token.service.js';
import redis from '../src/utils/redis.js';

describe('BE-106: Non-blocking O(F) User Token Family Revocation', () => {
  const userA = 'be106-user-alpha';
  const userB = 'be106-user-beta';

  beforeEach(async () => {
    jest.restoreAllMocks();
    process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'be106-test-access-secret';
    process.env.REFRESH_TOKEN_SECRET = process.env.REFRESH_TOKEN_SECRET || 'be106-test-refresh-secret';
    if (redis && typeof redis.keys === 'function') {
      const existing = await redis.keys('rt:*');
      if (existing.length > 0 && typeof redis.del === 'function') {
        await redis.del(...existing);
      }
    }
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('contains zero redis.keys() calls in token.service.ts source and at runtime', async () => {
    const sourcePath = path.resolve(process.cwd(), 'src/auth/token.service.ts');
    const source = fs.readFileSync(sourcePath, 'utf8');
    expect(source).not.toMatch(/redis\.keys\s*\(/);

    const keysSpy = jest.spyOn(redis, 'keys').mockImplementation(async () => {
      throw new Error('Blocking redis.keys() must never be called');
    });

    const t1 = await generateRefreshToken({ userId: userA });
    const t2 = await generateRefreshToken({ userId: userA });
    const rotated = await rotateRefreshToken(t1);
    await revokeAllUserTokens(userA);

    expect(keysSpy).not.toHaveBeenCalled();
    await expect(verifyRefreshToken(rotated.refreshToken)).rejects.toThrow(
      'Refresh token has been reused or revoked'
    );
    await expect(verifyRefreshToken(t2)).rejects.toThrow(
      'Refresh token has been reused or revoked'
    );
  });

  it('maintains per-user SET rt:user_families:<userId> across create, rotate, and single-family revoke', async () => {
    const token1 = await generateRefreshToken({ userId: userA });
    const token2 = await generateRefreshToken({ userId: userA });

    const p1 = await verifyRefreshToken(token1);
    const p2 = await verifyRefreshToken(token2);

    const membersBefore = await redis.smembers(getUserFamiliesKey(userA));
    expect(new Set(membersBefore)).toEqual(new Set([p1.familyId, p2.familyId]));

    const rotated1 = await rotateRefreshToken(token1);
    const membersAfterRotate = await redis.smembers(getUserFamiliesKey(userA));
    expect(new Set(membersAfterRotate)).toEqual(new Set([p1.familyId, p2.familyId]));

    await revokeFamily(p1.familyId!);
    const membersAfterSingleRevoke = await redis.smembers(getUserFamiliesKey(userA));
    expect(membersAfterSingleRevoke).toEqual([p2.familyId]);

    await expect(verifyRefreshToken(rotated1.refreshToken)).rejects.toThrow(
      'Refresh token has been reused or revoked'
    );
    expect((await verifyRefreshToken(token2)).userId).toBe(userA);
  });

  it('revokes all active user token families on password reset / logout-all in O(F) operations', async () => {
    // Populate unrelated Redis keys to prove complexity depends strictly on F (userA family count)
    for (let i = 0; i < 50; i++) {
      await generateRefreshToken({ userId: `unrelated-user-${i}` });
    }
    const userBToken = await generateRefreshToken({ userId: userB });

    const deviceTokens = await Promise.all([
      generateRefreshToken({ userId: userA }),
      generateRefreshToken({ userId: userA }),
      generateRefreshToken({ userId: userA }),
    ]);
    const rotatedDevice0 = await rotateRefreshToken(deviceTokens[0]!);

    const smembersSpy = jest.spyOn(redis, 'smembers');
    const getSpy = jest.spyOn(redis, 'get');
    const keysSpy = jest.spyOn(redis, 'keys');

    await revokeAllUserTokens(userA);

    expect(keysSpy).not.toHaveBeenCalled();
    expect(smembersSpy).toHaveBeenCalledTimes(1);
    expect(smembersSpy).toHaveBeenCalledWith(getUserFamiliesKey(userA));
    // O(F): exactly 1 read per family in userA's set (F = 3)
    expect(getSpy).toHaveBeenCalledTimes(3);

    // UserA's set is unlinked/emptied and all sessions (initial + rotated) are revoked
    expect(await redis.smembers(getUserFamiliesKey(userA))).toEqual([]);
    await expect(verifyRefreshToken(rotatedDevice0.refreshToken)).rejects.toThrow(
      'Refresh token has been reused or revoked'
    );
    await expect(verifyRefreshToken(deviceTokens[1]!)).rejects.toThrow(
      'Refresh token has been reused or revoked'
    );
    await expect(verifyRefreshToken(deviceTokens[2]!)).rejects.toThrow(
      'Refresh token has been reused or revoked'
    );

    // Other user's session remains completely unaffected
    const verifiedB = await verifyRefreshToken(userBToken);
    expect(verifiedB.userId).toBe(userB);
  });

  it('handles users with zero active families gracefully without errors', async () => {
    const keysSpy = jest.spyOn(redis, 'keys');
    await expect(revokeAllUserTokens('user-with-no-sessions')).resolves.toBeUndefined();
    expect(keysSpy).not.toHaveBeenCalled();
  });

  it('retains unrevoked family in user set if a transient Redis write failure occurs during bulk revocation', async () => {
    const t1 = await generateRefreshToken({ userId: userA });
    const t2 = await generateRefreshToken({ userId: userA });
    const p1 = await verifyRefreshToken(t1);
    const p2 = await verifyRefreshToken(t2);

    const origSet = redis.set.bind(redis);
    jest.spyOn(redis, 'set').mockImplementation(async (key: string, val: string, ...args: any[]) => {
      if (key === `rt:fam:${p2.familyId}`) {
        throw new Error('Simulated transient write failure');
      }
      return origSet(key, val, ...args);
    });
    // Prevent emergency del fallback from deleting family 2 during simulated outage
    jest.spyOn(redis, 'del').mockImplementation(async () => 0);

    await revokeAllUserTokens(userA);

    // Family 1 was removed from set, while failed Family 2 remains tracked for retry
    expect(await redis.smembers(getUserFamiliesKey(userA))).toEqual([p2.familyId]);
    await expect(verifyRefreshToken(t1)).rejects.toThrow('Refresh token has been reused or revoked');
  });
});
