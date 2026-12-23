import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const srcDir = __dirname.endsWith('src') ? __dirname : join(__dirname, 'src');
const sources = readdirSync(srcDir).filter((f) => f.endsWith('.ts') && !f.includes('.test.') && f !== 'fixtures.ts');

describe('edge-runtime portability', () => {
  it('finds the source files', () => {
    expect(sources).toEqual(
      expect.arrayContaining(['encoding.ts', 'replay.ts', 'router.ts', 'types.ts', 'verifier.ts', 'index.ts']),
    );
  });

  it.each(sources)('%s imports no Node built-ins and uses no Node globals', (file) => {
    const code = readFileSync(join(srcDir, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/from\s+['"]node:/);
    expect(code).not.toMatch(/require\(/);
    expect(code).not.toMatch(/\bBuffer\b/);
    expect(code).not.toMatch(/\bprocess\./);
    expect(code).not.toMatch(/from\s+['"](crypto|fs|path|stream|util|os|http|https|buffer)['"]/);
  });

  it('has no runtime dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(srcDir, '..', 'package.json'), 'utf8'));
    expect(pkg.dependencies ?? {}).toEqual({});
  });

  it('imports only from sibling modules', () => {
    for (const file of sources) {
      const imports = [...readFileSync(join(srcDir, file), 'utf8').matchAll(/from\s+'([^']+)'/g)];
      for (const [, spec] of imports) expect(spec).toMatch(/^\.\//);
    }
  });
});
