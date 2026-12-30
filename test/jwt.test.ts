import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { verifyJwtToken } from '../src/jwt.ts';

describe('JWT verification (RS256 + JWKS)', () => {
  let privateKey: KeyLike;
  let localJwks: ReturnType<typeof createLocalJWKSet>;

  beforeAll(async () => {
    const pair = await generateKeyPair('RS256');
    privateKey = pair.privateKey;
    const publicJwk = await exportJWK(pair.publicKey);
    publicJwk.kid = 'test-key-1';
    publicJwk.alg = 'RS256';
    publicJwk.use = 'sig';
    localJwks = createLocalJWKSet({ keys: [publicJwk] });
  });

  async function signToken(claims: Record<string, unknown>, exp = '5m') {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .setIssuedAt()
      .setIssuer('https://auth.example.test/auth/v1')
      .setAudience('authenticated')
      .setExpirationTime(exp)
      .sign(privateKey);
  }

  it('verifies a valid RS256 Bearer token and returns subject claims', async () => {
    const token = await signToken({ sub: 'user-abc', email: 'user@example.test', role: 'authenticated' });
    const req = new Request('https://api.example.test/ai/classify', {
      headers: { Authorization: `Bearer ${token}` },
    });

    const user = await verifyJwtToken(req, localJwks, {
      issuer: 'https://auth.example.test/auth/v1',
      audience: 'authenticated',
    });

    expect(user.sub).toBe('user-abc');
    expect(user.email).toBe('user@example.test');
    expect(user.role).toBe('authenticated');
  });

  it('rejects missing Authorization Bearer headers', async () => {
    const req = new Request('https://api.example.test/ai/classify');
    await expect(verifyJwtToken(req, localJwks)).rejects.toThrow('missing_bearer');
  });

  it('rejects expired tokens, wrong issuer, wrong audience, and missing sub', async () => {
    const expired = await signToken({ sub: 'user-abc' }, '-10s');
    const reqExpired = new Request('https://api.example.test/ai/classify', {
      headers: { Authorization: `Bearer ${expired}` },
    });
    await expect(
      verifyJwtToken(reqExpired, localJwks, {
        issuer: 'https://auth.example.test/auth/v1',
        audience: 'authenticated',
      }),
    ).rejects.toThrow();

    const valid = await signToken({ sub: 'user-abc' });
    const reqWrongIss = new Request('https://api.example.test/ai/classify', {
      headers: { Authorization: `Bearer ${valid}` },
    });
    await expect(
      verifyJwtToken(reqWrongIss, localJwks, { issuer: 'https://other.example.test' }),
    ).rejects.toThrow();
    await expect(
      verifyJwtToken(reqWrongIss, localJwks, { audience: 'other-aud' }),
    ).rejects.toThrow();

    const noSub = await signToken({ role: 'authenticated' });
    const reqNoSub = new Request('https://api.example.test/ai/classify', {
      headers: { Authorization: `Bearer ${noSub}` },
    });
    await expect(verifyJwtToken(reqNoSub, localJwks)).rejects.toThrow('missing_sub');
  });
});
