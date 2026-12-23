/**
 * CI gate for the public API version lifecycle (#1208).
 *
 * Fails (exit 1) when a declared deprecation disagrees with the generated
 * OpenAPI document in `openapi.json`, or when the spec marks an operation as
 * deprecated without a lifecycle declaration. Run with:
 *   npm run api:lifecycle:check
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  API_LIFECYCLE_DECLARATIONS,
  type SpecLike,
  validateLifecycleConsistency,
} from '../apps/api/src/lib/api-lifecycle';

const repoRoot = path.resolve(__dirname, '..');
const DEFAULT_SPEC_PATH = 'openapi.json';

export async function checkApiLifecycle(specPath: string = DEFAULT_SPEC_PATH): Promise<string[]> {
  const raw = await fs.readFile(path.resolve(repoRoot, specPath), 'utf8');
  const spec = JSON.parse(raw) as SpecLike;
  return validateLifecycleConsistency(API_LIFECYCLE_DECLARATIONS, spec);
}

async function main(): Promise<void> {
  const errors = await checkApiLifecycle(process.argv[2] ?? DEFAULT_SPEC_PATH);
  if (errors.length === 0) {
    console.log(`API lifecycle is consistent with the OpenAPI spec (${API_LIFECYCLE_DECLARATIONS.length} declared deprecations).`);
    return;
  }
  console.error('API lifecycle is inconsistent with the OpenAPI spec:');
  for (const error of errors) console.error(`  - ${error}`);
  process.exitCode = 1;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  });
}
