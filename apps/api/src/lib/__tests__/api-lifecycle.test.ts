import Fastify, { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyLifecycleHeaders,
  lifecycleHeaders,
  LifecycleDeclaration,
  resolveVersionAlias,
  rewriteVersionAliasUrl,
} from '../api-lifecycle';

const DECLARATION: LifecycleDeclaration = {
  method: 'GET',
  path: '/legacy/items/:id',
  deprecatedOn: '2026-01-01',
  sunsetOn: '2026-07-01',
  successorPath: '/items/:id',
  migrationNote: 'Call /api/v1/items/:id instead.',
};

async function buildFixtureApp(declarations: LifecycleDeclaration[] = [DECLARATION]): Promise<FastifyInstance> {
  const app = Fastify({
    rewriteUrl(this: FastifyInstance, req) {
      return rewriteVersionAliasUrl(this, req);
    },
  });
  app.get('/items/:id', async (request) => ({ id: (request.params as { id: string }).id, source: 'items' }));
  app.get('/items', async (request) => ({ query: request.query, source: 'items-list' }));
  app.get('/legacy/items/:id', async (request) => ({ id: (request.params as { id: string }).id, source: 'legacy' }));
  app.get('/shadow', async () => ({ source: 'unversioned-shadow' }));
  app.get('/api/v1/shadow', async () => ({ source: 'explicit-v1' }));
  applyLifecycleHeaders(app, declarations);
  await app.ready();
  return app;
}

describe('version aliases (#1208)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildFixtureApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('serves the unversioned route through /api/v1 without changing the body', async () => {
    const unversioned = await app.inject({ method: 'GET', url: '/items/42' });
    const versioned = await app.inject({ method: 'GET', url: '/api/v1/items/42' });
    expect(versioned.statusCode).toBe(200);
    expect(versioned.json()).toEqual(unversioned.json());
  });

  it('keeps the unversioned route working during the migration window', async () => {
    const response = await app.inject({ method: 'GET', url: '/items/42' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: '42', source: 'items' });
  });

  it('preserves the query string when aliasing', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/items?limit=5&cursor=abc' });
    expect(response.json()).toEqual({ query: { limit: '5', cursor: 'abc' }, source: 'items-list' });
  });

  it('does not rewrite when a versioned route already exists at that path', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/shadow' });
    expect(response.json()).toEqual({ source: 'explicit-v1' });
  });

  it('returns 404 for a versioned path with no matching unversioned route', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/unknown/thing' });
    expect(response.statusCode).toBe(404);
  });

  it('resolveVersionAlias only rewrites the /api/v1 prefix, never similar prefixes', () => {
    const matches = (_method: string, url: string) => url === '/items' || url === '/items/42';
    expect(resolveVersionAlias('/api/v1/items', 'GET', matches)).toBe('/items');
    expect(resolveVersionAlias('/api/v1/items/42?x=1', 'GET', matches)).toBe('/items/42?x=1');
    expect(resolveVersionAlias('/api/v10/items', 'GET', matches)).toBeNull();
    expect(resolveVersionAlias('/items', 'GET', matches)).toBeNull();
  });
});

describe('deprecation headers (#1208)', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildFixtureApp();
  });

  afterEach(async () => {
    await app.close();
  });

  it('emits Deprecation, Sunset and successor Link on a declared operation', async () => {
    const response = await app.inject({ method: 'GET', url: '/legacy/items/7' });
    expect(response.statusCode).toBe(200);
    expect(response.headers.deprecation).toBe('@1767225600');
    expect(response.headers.sunset).toBe(new Date('2026-07-01T00:00:00Z').toUTCString());
    expect(response.headers.link).toBe('</api/v1/items/:id>; rel="successor-version"');
  });

  it('attaches the same headers to the versioned alias of a declared operation', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/v1/legacy/items/7' });
    expect(response.statusCode).toBe(200);
    expect(response.headers.deprecation).toBe('@1767225600');
  });

  it('does not emit lifecycle headers on undeclared operations', async () => {
    const response = await app.inject({ method: 'GET', url: '/items/7' });
    expect(response.headers.deprecation).toBeUndefined();
    expect(response.headers.sunset).toBeUndefined();
  });

  it('rejects malformed lifecycle dates before any header is emitted', () => {
    expect(() => lifecycleHeaders({ ...DECLARATION, sunsetOn: 'next year' })).toThrow(/Invalid lifecycle dates/);
  });
});
