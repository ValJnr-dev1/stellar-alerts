import { describe, expect, it } from 'vitest';
import { appendEntry, canonicalJson, verifyChain, type ChainedAuditEntry } from './platform-audit-chain';

function build(n: number): ChainedAuditEntry[] {
  const out: ChainedAuditEntry[] = [];
  for (let i = 0; i < n; i++) out.push(appendEntry(out[out.length - 1] ?? null, { action: 'dlq.replay', n: i }));
  return out;
}

describe('platform audit hash chain', () => {
  it('canonicalises key order so equal payloads hash equally', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('verifies an untouched chain', () => {
    expect(verifyChain(build(5))).toEqual({ valid: true, checked: 5 });
  });

  it('pinpoints the first entry whose payload was mutated', () => {
    const chain = build(5);
    chain[2] = { ...chain[2], payload: { action: 'dlq.replay', n: 999 } };
    expect(verifyChain(chain)).toMatchObject({ valid: false, brokenAt: 3, reason: 'hash_mismatch' });
  });

  it('detects a deleted middle row as a sequence gap', () => {
    const chain = build(5);
    chain.splice(2, 1);
    expect(verifyChain(chain)).toMatchObject({ valid: false, brokenAt: 4, reason: 'sequence_gap' });
  });

  it('detects a re-hashed row that no longer links to its predecessor', () => {
    const chain = build(3);
    const forged = appendEntry(chain[0], { action: 'forged' });
    chain[1] = { ...forged, sequence: 2 };
    // The forged row is internally consistent. The break shows at the next
    // row, whose stored prevHash still points at the original entry.
    expect(verifyChain(chain)).toMatchObject({ valid: false, brokenAt: 3, reason: 'prev_link_mismatch' });
  });
});
