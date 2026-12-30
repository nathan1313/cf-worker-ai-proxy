import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey, type JWTVerifyOptions } from 'jose';

export interface VerifiedUser {
  sub: string;
  email: string | null;
  role: string;
  iat: number;
}

export interface JwtVerifyConfig {
  jwksUrl: string;
  issuer?: string;
  audience?: string;
}

export type VerifyJwtFn = (req: Request, config: JwtVerifyConfig) => Promise<VerifiedUser>;

const jwksCache = new Map<string, JWTVerifyGetKey>();

function getJwks(jwksUrl: string): JWTVerifyGetKey {
  let set = jwksCache.get(jwksUrl);
  if (!set) {
    set = createRemoteJWKSet(new URL(jwksUrl));
    jwksCache.set(jwksUrl, set);
  }
  return set;
}

/**
 * Verifies a Bearer JWT against a remote JWKS endpoint (works with Supabase Auth, Auth0, Clerk,
 * Cognito, or any standard OIDC provider) and returns the authenticated subject claims.
 */
export async function verifyJwtToken(
  req: Request,
  keySet: JWTVerifyGetKey,
  options: { issuer?: string; audience?: string } = {},
): Promise<VerifiedUser> {
  const match = (req.headers.get('Authorization') ?? '').match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) throw new Error('missing_bearer');

  const verifyOpts: JWTVerifyOptions = {};
  if (options.issuer) verifyOpts.issuer = options.issuer;
  if (options.audience) verifyOpts.audience = options.audience;

  const { payload } = await jwtVerify(match[1], keySet, verifyOpts);
  if (!payload.sub) throw new Error('missing_sub');

  return {
    sub: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : null,
    role: typeof payload.role === 'string' ? payload.role : 'authenticated',
    iat: Number(payload.iat ?? Math.floor(Date.now() / 1000)),
  };
}

export const verifyJwt: VerifyJwtFn = async (req, config) => {
  if (!config.jwksUrl) throw new Error('missing_jwks_url');

  const parsed = new URL(config.jwksUrl);
  const inferredIssuer =
    config.issuer ??
    (parsed.pathname.endsWith('/auth/v1/.well-known/jwks.json')
      ? `${parsed.protocol}//${parsed.host}/auth/v1`
      : undefined);

  return verifyJwtToken(req, getJwks(config.jwksUrl), {
    issuer: inferredIssuer,
    audience: config.audience,
  });
};
