import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import {
  checkEdgeRateLimit,
  createRateLimitHeaders,
  extractClientIp,
  extractStudentId,
} from './lib/security/edgeRateLimit';
import { evaluateBotPolicy, isReadOnlyMethod } from './lib/security/botDetection';

const NONCE_HEADER = 'x-nonce';
const ADMIN_ROUTE_PREFIX = '/admin';
const LOGIN_ROUTE = '/login';

// FE-100: static assets bypass application middleware policies.
const PRECOMPRESSED_ASSET = /^\/_next\/static\/.+\.(?:js|mjs|css|json|svg|txt|xml)$/i;

// Security settings
const ALLOWED_ADMIN_IPS = (process.env.ALLOWED_ADMIN_IPS || '').split(',').filter(Boolean);
const ALLOWED_ADMIN_COUNTRIES = (process.env.ALLOWED_ADMIN_COUNTRIES || '')
  .split(',')
  .filter(Boolean);

/**
 * Resolve the JWT signing secret. In production, the secret MUST be set via
 * the JWT_SECRET environment variable — no fallback is allowed, because a
 * hardcoded fallback would let an attacker forge valid admin JWTs.
 * Returns null when the secret is unavailable so callers can fail closed.
 */
function resolveJwtSecret(): string | null {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  if (process.env.NODE_ENV === 'production') {
    // Fail closed: no secret in production means we cannot verify tokens.
    return null;
  }
  // Non-production only: allow an explicit dev fallback when JWT_SECRET is unset.
  return process.env.JWT_SECRET_DEV_FALLBACK || null;
}

// Rate Limiting (In-memory simple rate limit for edge, resets per worker)
const rateLimitMap = new Map<string, { count: number; resetTime: number }>();
const MAX_REQUESTS = 100;
const STRICT_MAX_REQUESTS = 20;
const WINDOW_MS = 60 * 1000;

function checkRateLimit(ip: string, maxRequests = MAX_REQUESTS): boolean {
  if (
    process.env.CI ||
    process.env.NODE_ENV === 'test' ||
    ip === '127.0.0.1' ||
    ip === '::1' ||
    ip === 'localhost'
  ) {
    return true;
  }
  const now = Date.now();
  const record = rateLimitMap.get(ip);
  if (!record || now > record.resetTime) {
    rateLimitMap.set(ip, { count: 1, resetTime: now + WINDOW_MS });
    return true;
  }
  if (record.count >= maxRequests) {
    return false;
  }
  record.count += 1;
  return true;
}

// Web Crypto JWT Validation
function base64UrlDecode(str: string): string {
  let base64 = str.replace(/-/g, '+').replace(/_/g, '/');
  const pad = base64.length % 4;
  if (pad) {
    base64 += '='.repeat(4 - pad);
  }
  return atob(base64);
}

function str2ab(str: string): ArrayBuffer {
  const buf = new ArrayBuffer(str.length);
  const bufView = new Uint8Array(buf);
  for (let i = 0, strLen = str.length; i < strLen; i++) {
    bufView[i] = str.charCodeAt(i);
  }
  return buf;
}

async function verifyJWT(token: string, secret: string) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, payloadB64, signatureB64] = parts;
    const header = JSON.parse(base64UrlDecode(headerB64));
    const payload = JSON.parse(base64UrlDecode(payloadB64));

    if (header.alg !== 'HS256') return null;

    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;

    const keyData = str2ab(secret);
    const cryptoKey = await crypto.subtle.importKey(
      'raw',
      keyData,
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );

    const data = str2ab(`${headerB64}.${payloadB64}`);
    const signature = str2ab(
      atob(signatureB64.replace(/-/g, '+').replace(/_/g, '/'))
    );

    const valid = await crypto.subtle.verify('HMAC', cryptoKey, signature, data);
    if (!valid) return null;

    return payload;
  } catch {
    return null;
  }
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (PRECOMPRESSED_ASSET.test(pathname)) {
    return NextResponse.next();
  }

  const clientIp = extractClientIp(request) || '127.0.0.1';
  const isDev = process.env.NODE_ENV === 'development';

  const isAdminRoute = pathname.startsWith(ADMIN_ROUTE_PREFIX);

  if (isAdminRoute) {
    const jwtSecret = resolveJwtSecret();

    // Fail closed: if the JWT secret is not configured in production, deny all admin requests.
    if (!jwtSecret) {
      console.error(
        '[middleware] JWT_SECRET is not set. Denying all admin requests to prevent insecure fallback.'
      );
      return new NextResponse(
        JSON.stringify({ error: 'Service unavailable: authentication not configured' }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // IP allowlist check
    if (ALLOWED_ADMIN_IPS.length > 0 && !ALLOWED_ADMIN_IPS.includes(clientIp)) {
      return new NextResponse(JSON.stringify({ error: 'Forbidden' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // JWT verification
    const token =
      request.headers.get('authorization')?.replace('Bearer ', '') ||
      request.cookies.get('admin_token')?.value;

    if (!token) {
      return NextResponse.redirect(new URL(LOGIN_ROUTE, request.url));
    }

    const payload = await verifyJWT(token, jwtSecret);
    if (payload && payload.role === 'admin') {
      const response = NextResponse.next();
      return response;
    }

    return NextResponse.redirect(new URL(LOGIN_ROUTE, request.url));
  }

  return NextResponse.next();
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
