import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import securityHeadersPlugin, { buildCspHeaderValue, generateCspNonce } from './security-headers';

describe('Security Headers Plugin (#735)', () => {
  it('sets a Content-Security-Policy header with a nonce-scoped script-src', async () => {
    const app = Fastify();
    await app.register(securityHeadersPlugin);
    app.get('/test', async () => ({ ok: true }));

    const res = await app.inject({ method: 'GET', url: '/test' });

    expect(res.statusCode).toBe(200);
    const csp = res.headers['content-security-policy'] as string;
    expect(csp).toBeDefined();
    expect(csp).toMatch(/script-src 'nonce-[A-Za-z0-9+/=]+' 'strict-dynamic'/);
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");

    await app.close();
  });

  it('generates a fresh nonce per request, not a fixed value', async () => {
    const app = Fastify();
    await app.register(securityHeadersPlugin);
    app.get('/test', async () => ({ ok: true }));

    const [first, second] = await Promise.all([
      app.inject({ method: 'GET', url: '/test' }),
      app.inject({ method: 'GET', url: '/test' }),
    ]);

    const nonceOf = (res: typeof first) =>
      (res.headers['content-security-policy'] as string).match(/'nonce-([^']+)'/)?.[1];

    expect(nonceOf(first)).toBeDefined();
    expect(nonceOf(second)).toBeDefined();
    expect(nonceOf(first)).not.toBe(nonceOf(second));

    await app.close();
  });

  it('exposes the nonce on request.cspNonce for route handlers to embed in markup', async () => {
    const app = Fastify();
    await app.register(securityHeadersPlugin);

    let observedNonce: string | undefined;
    app.get('/test', async (request) => {
      observedNonce = request.cspNonce;
      return { ok: true };
    });

    const res = await app.inject({ method: 'GET', url: '/test' });
    const headerNonce = (res.headers['content-security-policy'] as string).match(
      /'nonce-([^']+)'/,
    )?.[1];

    expect(observedNonce).toBeDefined();
    expect(observedNonce).toBe(headerNonce);

    await app.close();
  });

  it('does not throw when headers were already sent before onSend runs', async () => {
    const app = Fastify();
    await app.register(securityHeadersPlugin);

    app.get('/early-flush', async (_request, reply) => {
      reply.raw.writeHead(200, { 'Content-Type': 'application/json' });
      reply.raw.end(JSON.stringify({ flushed: true }));
      return reply;
    });

    const res = await app.inject({ method: 'GET', url: '/early-flush' });
    expect(res.statusCode).toBe(200);

    await app.close();
  });
});

describe('generateCspNonce (#735)', () => {
  it('returns a base64 string decoding to 128 bits (16 bytes) of randomness', () => {
    const nonce = generateCspNonce();
    expect(Buffer.from(nonce, 'base64').length).toBe(16);
  });

  it('generates distinct values across calls', () => {
    const nonces = new Set(Array.from({ length: 20 }, () => generateCspNonce()));
    expect(nonces.size).toBe(20);
  });
});

describe('buildCspHeaderValue (#735)', () => {
  it('embeds the given nonce into the script-src directive', () => {
    const value = buildCspHeaderValue('abc123==');
    expect(value).toContain("script-src 'nonce-abc123=='");
  });

  it('does not include unsafe-inline or a wildcard script-src', () => {
    const value = buildCspHeaderValue('abc123==');
    expect(value).not.toContain('unsafe-inline');
    expect(value).not.toMatch(/script-src[^;]*\*/);
  });
});
