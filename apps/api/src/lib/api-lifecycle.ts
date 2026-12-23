/**
 * Public REST API version lifecycle (#1208).
 *
 * - Versioned namespace: `/api/v1/<route>` resolves to the unversioned route
 *   `/<route>` whenever no route is registered under the versioned prefix.
 *   Existing unversioned consumers keep working; nothing is removed here.
 * - Deprecation metadata: every declared deprecation emits RFC 9745
 *   `Deprecation`, RFC 8594 `Sunset` and a `Link` to its successor.
 * - Consistency: declarations are checked against the generated OpenAPI spec
 *   by `scripts/check-api-lifecycle.ts`, which runs in CI.
 *
 * Pure helpers only, so the CI script and the tests can import this file
 * without loading env, Postgres or Redis.
 */

export const VERSIONED_PREFIX = '/api/v1';

export type LifecycleMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface LifecycleDeclaration {
  method: LifecycleMethod;
  /** Unversioned route pattern as Fastify reports it, for example `/wallets/:id`. */
  path: string;
  /** ISO date (YYYY-MM-DD) from which the operation is deprecated. */
  deprecatedOn: string;
  /** ISO date (YYYY-MM-DD) after which the operation may be removed. */
  sunsetOn: string;
  /** Unversioned path of the replacement operation, when one exists. */
  successorPath?: string;
  /** Short migration note, also referenced from docs/api-lifecycle.md. */
  migrationNote: string;
}

/**
 * Declared deprecations. Empty today: no public operation has been retired.
 * Adding an entry requires the matching `deprecated: true` in the generated
 * OpenAPI document, which the lifecycle check enforces.
 */
export const API_LIFECYCLE_DECLARATIONS: readonly LifecycleDeclaration[] = [];

export interface LifecycleHeaders {
  Deprecation: string;
  Sunset: string;
  Link?: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDate(value: string): number | null {
  if (!ISO_DATE.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) ? time : null;
}

/**
 * Rewrites `/api/v1/x?y` to `/x?y` only when `/x` matches a registered route and
 * no route is registered for `/api/v1/x` itself. `matches` tests a concrete URL.
 */
export function resolveVersionAlias(
  url: string,
  method: string,
  matches: (method: string, url: string) => boolean,
): string | null {
  const queryIndex = url.indexOf('?');
  const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex);
  const query = queryIndex === -1 ? '' : url.slice(queryIndex);
  if (pathname !== VERSIONED_PREFIX && !pathname.startsWith(`${VERSIONED_PREFIX}/`)) return null;

  const unversioned = pathname.slice(VERSIONED_PREFIX.length) || '/';
  if (matches(method, pathname)) return null;
  if (!matches(method, unversioned)) return null;
  return `${unversioned}${query}`;
}

/** Minimal route table surface: Fastify's `findRoute` matches a concrete URL and returns null when nothing matches. */
export interface RouteTable {
  findRoute(options: { method: string; url: string }): unknown;
}

/**
 * Computes the URL Fastify should route, for the `rewriteUrl` option. Fastify
 * calls it with the instance as `this`, so the route table is read from there.
 */
export function rewriteVersionAliasUrl(routes: RouteTable, req: { url?: string; method?: string }): string {
  const url = req.url ?? '/';
  const method = (req.method ?? 'GET').toUpperCase();
  const rewritten = resolveVersionAlias(url, method, (candidateMethod, candidateUrl) =>
    routes.findRoute({ method: candidateMethod, url: candidateUrl }) != null,
  );
  return rewritten ?? url;
}

export function lifecycleHeaders(declaration: LifecycleDeclaration): LifecycleHeaders {
  const deprecatedAt = parseIsoDate(declaration.deprecatedOn);
  const sunsetAt = parseIsoDate(declaration.sunsetOn);
  if (deprecatedAt === null || sunsetAt === null) {
    throw new Error(`Invalid lifecycle dates for ${declaration.method} ${declaration.path}`);
  }
  const headers: LifecycleHeaders = {
    Deprecation: `@${Math.floor(deprecatedAt / 1000)}`,
    Sunset: new Date(sunsetAt).toUTCString(),
  };
  if (declaration.successorPath) {
    headers.Link = `<${VERSIONED_PREFIX}${declaration.successorPath}>; rel="successor-version"`;
  }
  return headers;
}

/** Minimal OpenAPI shape needed by the consistency check. */
export interface SpecLike {
  paths?: Record<string, Record<string, { deprecated?: boolean } | undefined> | undefined>;
}

const HTTP_METHODS: readonly string[] = ['get', 'post', 'put', 'patch', 'delete'];

/**
 * Returns every inconsistency between the declared lifecycle and the spec.
 * An empty array means the declarations and the spec agree.
 */
export function validateLifecycleConsistency(
  declarations: readonly LifecycleDeclaration[],
  spec: SpecLike,
): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  const paths = spec.paths ?? {};

  const operationAt = (method: string, path: string) =>
    paths[path]?.[method.toLowerCase()];

  for (const declaration of declarations) {
    const label = `${declaration.method} ${declaration.path}`;
    const key = `${declaration.method} ${declaration.path}`;
    if (seen.has(key)) errors.push(`${label}: declared more than once`);
    seen.add(key);

    const deprecatedAt = parseIsoDate(declaration.deprecatedOn);
    const sunsetAt = parseIsoDate(declaration.sunsetOn);
    if (deprecatedAt === null) errors.push(`${label}: deprecatedOn must be YYYY-MM-DD`);
    if (sunsetAt === null) errors.push(`${label}: sunsetOn must be YYYY-MM-DD`);
    if (deprecatedAt !== null && sunsetAt !== null && sunsetAt <= deprecatedAt) {
      errors.push(`${label}: sunsetOn must be after deprecatedOn`);
    }
    if (!declaration.migrationNote.trim()) errors.push(`${label}: migrationNote is required`);

    const operation = operationAt(declaration.method, declaration.path);
    if (!operation) {
      errors.push(`${label}: declared deprecated but missing from the OpenAPI spec`);
    } else if (operation.deprecated !== true) {
      errors.push(`${label}: declared deprecated but the spec operation is not marked deprecated`);
    }

    if (declaration.successorPath && !paths[declaration.successorPath]) {
      errors.push(`${label}: successorPath ${declaration.successorPath} is not in the OpenAPI spec`);
    }
  }

  const declared = new Set(declarations.map((d) => `${d.method} ${d.path}`));
  for (const [path, item] of Object.entries(paths)) {
    for (const method of HTTP_METHODS) {
      const operation = item?.[method];
      if (operation?.deprecated === true) {
        const key = `${method.toUpperCase()} ${path}`;
        if (!declared.has(key)) {
          errors.push(`${key}: marked deprecated in the spec but has no lifecycle declaration`);
        }
      }
    }
  }

  return errors;
}

/**
 * Adds Deprecation/Sunset/Link headers to responses of declared operations.
 * Matching uses the route pattern, so `/api/v1/x` and `/x` both carry them.
 */
export function applyLifecycleHeaders(
  app: {
    addHook(
      name: 'onSend',
      handler: (
        request: { method: string; routeOptions: { url?: string } },
        reply: { header(name: string, value: string): unknown },
        payload: unknown,
        done: (err: Error | null, payload?: unknown) => void,
      ) => void,
    ): unknown;
  },
  declarations: readonly LifecycleDeclaration[] = API_LIFECYCLE_DECLARATIONS,
): void {
  if (declarations.length === 0) return;
  const byRoute = new Map<string, LifecycleHeaders>();
  for (const declaration of declarations) {
    byRoute.set(`${declaration.method} ${declaration.path}`, lifecycleHeaders(declaration));
  }
  app.addHook('onSend', (request, reply, payload, done) => {
    const headers = byRoute.get(`${request.method.toUpperCase()} ${request.routeOptions.url ?? ''}`);
    if (headers) {
      reply.header('Deprecation', headers.Deprecation);
      reply.header('Sunset', headers.Sunset);
      if (headers.Link) reply.header('Link', headers.Link);
    }
    done(null, payload);
  });
}
