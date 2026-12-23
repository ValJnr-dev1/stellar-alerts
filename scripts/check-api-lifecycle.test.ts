import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkOpenApiBreakingChanges } from './check-openapi-breaking-changes';
import {
  API_LIFECYCLE_DECLARATIONS,
  type LifecycleDeclaration,
  type SpecLike,
  validateLifecycleConsistency,
} from '../apps/api/src/lib/api-lifecycle';

const FIXTURES = 'scripts/__fixtures__/openapi-lifecycle';

function readFixture(name: string): SpecLike {
  return JSON.parse(readFileSync(path.resolve(__dirname, '__fixtures__/openapi-lifecycle', `${name}.json`), 'utf8'));
}

function check(base: string, head: string) {
  return checkOpenApiBreakingChanges({
    basePath: `${FIXTURES}/${base}.json`,
    headPath: `${FIXTURES}/${head}.json`,
  });
}

const successorDeprecation: LifecycleDeclaration = {
  method: 'GET',
  path: '/items/{id}',
  deprecatedOn: '2026-01-01',
  sunsetOn: '2026-07-01',
  successorPath: '/items',
  migrationNote: 'Use GET /items and filter by id.',
};

describe('OpenAPI compatibility fixtures (#1208)', () => {
  it('additive fixture: a new operation is not a breaking change and needs no lifecycle declaration', async () => {
    const result = await check('base', 'additive');
    expect(result.breaking).toBe(false);
    expect(validateLifecycleConsistency([], readFixture('additive'))).toEqual([]);
  });

  it('deprecated fixture: a deprecated operation stays available, so the compatibility check passes', async () => {
    const result = await check('additive', 'deprecated');
    expect(result.breaking).toBe(false);
    expect(validateLifecycleConsistency([successorDeprecation], readFixture('deprecated'))).toEqual([]);
  });

  it('breaking fixture: a removed operation is flagged, and its lifecycle declaration no longer matches the spec', async () => {
    const result = await check('base', 'breaking');
    expect(result.breaking).toBe(true);
    expect(result.acknowledgedByVersionBump).toBe(false);
    const errors = validateLifecycleConsistency([successorDeprecation], readFixture('breaking'));
    expect(errors).toContain('GET /items/{id}: declared deprecated but missing from the OpenAPI spec');
  });
});

describe('validateLifecycleConsistency (#1208)', () => {
  it('reports a declaration whose spec operation is not marked deprecated', () => {
    const errors = validateLifecycleConsistency([successorDeprecation], readFixture('additive'));
    expect(errors).toContain('GET /items/{id}: declared deprecated but the spec operation is not marked deprecated');
  });

  it('reports an undeclared deprecation in the spec', () => {
    const errors = validateLifecycleConsistency([], readFixture('deprecated'));
    expect(errors).toEqual(['GET /items/{id}: marked deprecated in the spec but has no lifecycle declaration']);
  });

  it('rejects a sunset date that is not after the deprecation date', () => {
    const errors = validateLifecycleConsistency(
      [{ ...successorDeprecation, sunsetOn: '2025-12-31' }],
      readFixture('deprecated'),
    );
    expect(errors).toContain('GET /items/{id}: sunsetOn must be after deprecatedOn');
  });

  it('rejects malformed dates, a missing migration note and a successor that is not in the spec', () => {
    const errors = validateLifecycleConsistency(
      [{ ...successorDeprecation, deprecatedOn: '01/01/2026', migrationNote: ' ', successorPath: '/gone' }],
      readFixture('deprecated'),
    );
    expect(errors).toEqual(expect.arrayContaining([
      'GET /items/{id}: deprecatedOn must be YYYY-MM-DD',
      'GET /items/{id}: migrationNote is required',
      'GET /items/{id}: successorPath /gone is not in the OpenAPI spec',
    ]));
  });

  it('rejects a duplicate declaration', () => {
    const errors = validateLifecycleConsistency(
      [successorDeprecation, successorDeprecation],
      readFixture('deprecated'),
    );
    expect(errors).toContain('GET /items/{id}: declared more than once');
  });

  it('ships with no declared deprecations, so the committed spec is consistent by construction', () => {
    expect(API_LIFECYCLE_DECLARATIONS).toEqual([]);
  });
});
