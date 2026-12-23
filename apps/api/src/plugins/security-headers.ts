import crypto from 'node:crypto';
import fp from 'fastify-plugin';
import { FastifyInstance, FastifyPluginAsync } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** Per-request CSP nonce (#735), base64-encoded, 128 bits of randomness. */
    cspNonce?: string;
  }
}

/** 128 bits, matching the issue's "128-bit cryptographically secure random nonce". */
const NONCE_BYTES = 16;

export function generateCspNonce(): string {
  return crypto.randomBytes(NONCE_BYTES).toString('base64');
}

/**
 * Builds a strict Content-Security-Policy header value for the given nonce.
 * `strict-dynamic` lets nonce-bearing scripts load further scripts they
 * themselves inject, without needing to list every third-party origin; the
 * `https:`/`http:` fallback is ignored by browsers that support
 * `strict-dynamic` and only used as a graceful fallback on ones that don't.
 */
export function buildCspHeaderValue(nonce: string): string {
  return [
    `script-src 'nonce-${nonce}' 'strict-dynamic' https: http:`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `frame-ancestors 'none'`,
  ].join('; ');
}

/**
 * Fastify plugin (#735): generates a fresh cryptographically random nonce
 * per request, exposes it on `request.cspNonce` (for server-rendered pages
 * to embed into `<script nonce="...">` tags), and sets a strict
 * `Content-Security-Policy` response header built from it. Replaces
 * `'unsafe-inline'`/wildcard `script-src` policies, which let an attacker's
 * injected `<script>` execute freely.
 */
const securityHeadersPluginAsync: FastifyPluginAsync = async (server: FastifyInstance) => {
  server.addHook('onRequest', async (request) => {
    request.cspNonce = generateCspNonce();
  });

  server.addHook('onSend', async (request, reply, payload) => {
    if (!reply.raw.headersSent && request.cspNonce) {
      reply.header('Content-Security-Policy', buildCspHeaderValue(request.cspNonce));
    }
    return payload;
  });
};

export const securityHeadersPlugin = fp(securityHeadersPluginAsync, {
  name: 'security-headers',
});

export default securityHeadersPlugin;
