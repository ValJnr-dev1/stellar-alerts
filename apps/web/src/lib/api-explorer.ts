/**
 * Helpers for the customer-facing API explorer (issue #1114).
 * Pure functions: the page wires them to the OpenAPI spec and workspace context.
 */

export type HttpMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';
const MUTATING: ReadonlySet<string> = new Set(['post', 'put', 'patch', 'delete']);

/** Path prefixes that are internal and never shown to customers. */
const INTERNAL_PREFIXES = ['/admin', '/secops'];

export function isMutatingMethod(method: string): boolean {
  return MUTATING.has(method.toLowerCase());
}

/** Drop internal routes from an OpenAPI `paths` object. */
export function customerFacingPaths<T>(paths: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const [path, item] of Object.entries(paths)) {
    if (INTERNAL_PREFIXES.some((p) => path === p || path.startsWith(`${p}/`))) continue;
    out[path] = item;
  }
  return out;
}

/** Viewers can read but may not run mutating requests live. */
export function canRunLive(role: string | null | undefined, method: string): boolean {
  if (!isMutatingMethod(method)) return true;
  return role !== 'viewer' && role !== null && role !== undefined;
}

export interface SnippetInput {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Copy-ready curl, Node fetch and Python requests snippets. */
export function buildSnippets({ method, url, headers, body }: SnippetInput) {
  const verb = method.toUpperCase();
  const hasBody = body !== undefined;
  const bodyJson = hasBody ? JSON.stringify(body) : undefined;

  const headerFlags = Object.entries(headers).map(([k, v]) => `-H ${shellQuote(`${k}: ${v}`)}`);
  const curl = [
    `curl -X ${verb} ${shellQuote(url)}`,
    ...headerFlags,
    ...(bodyJson ? [`-d ${shellQuote(bodyJson)}`] : []),
  ].join(' \\\n  ');

  const jsHeaders = JSON.stringify(headers, null, 2);
  const fetchSnippet = [
    `const res = await fetch(${JSON.stringify(url)}, {`,
    `  method: ${JSON.stringify(verb)},`,
    `  headers: ${jsHeaders.split('\n').join('\n  ')},`,
    ...(bodyJson ? [`  body: ${JSON.stringify(bodyJson)},`] : []),
    `});`,
  ].join('\n');

  const pyHeaders = JSON.stringify(headers);
  const pyLines = [
    'import requests',
    '',
    `resp = requests.request(${JSON.stringify(verb)}, ${JSON.stringify(url)},`,
    `    headers=${pyHeaders}${bodyJson ? ',' : ''}`,
    ...(bodyJson ? [`    data=${JSON.stringify(bodyJson)})`] : [')']),
  ];

  return { curl, fetch: fetchSnippet, python: pyLines.join('\n') };
}
