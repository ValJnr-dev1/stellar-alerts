/**
 * Property-based fuzzing for XDR/ScVal decoding and StrKey/stroops parsing
 * (#1185).
 *
 * Targets:
 *  - `decodeScValSafe` (lib/soroban/call-graph-tracer.ts) — the repo's own
 *    crash-safe ScVal -> JSON decoder.
 *  - `@stellar/stellar-sdk`'s `xdr.ScVal.fromXDR` — raw, untrusted binary
 *    input (the "malformed on-chain memo" scenario from the issue).
 *  - `@stellar/stellar-sdk`'s `StrKey` address validators/decoders.
 *  - `parseStroops`/`formatXlm` (modules/stellar/amounts.ts) — the
 *    arbitrary-precision stroops <-> decimal-string round trip.
 *
 * Every property here asserts total crash-freedom: the function under test
 * must never throw an uncaught, unexpected error or hang for any input in
 * its documented domain. fast-check prints the exact failing seed and
 * shrunk counterexample on assertion failure, satisfying the issue's
 * "deterministic seed replay on failure" requirement with no extra
 * bookkeeping — it's fast-check's own default behavior.
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { xdr, StrKey } from "stellar-sdk";
import { decodeScValSafe } from "../../lib/soroban/call-graph-tracer";
import {
  parseStroops,
  formatXlm,
  STROOPS_PER_XLM,
} from "../../modules/stellar/amounts";

// ---------------------------------------------------------------------------
// Arbitraries
// ---------------------------------------------------------------------------

/** Depth-bounded arbitrary ScVal tree, covering every primitive + container variant. */
const scValArbitrary: fc.Arbitrary<xdr.ScVal> = fc.letrec((tie) => ({
  scalar: fc.oneof(
    fc.constant(xdr.ScVal.scvVoid()),
    fc.boolean().map((b) => xdr.ScVal.scvBool(b)),
    fc
      .integer({ min: -(2 ** 31), max: 2 ** 31 - 1 })
      .map((n) => xdr.ScVal.scvI32(n)),
    fc.integer({ min: 0, max: 2 ** 32 - 1 }).map((n) => xdr.ScVal.scvU32(n)),
    fc
      .bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n })
      .map((n) => xdr.ScVal.scvI64(xdr.Int64.fromString(n.toString()))),
    fc
      .bigInt({ min: 0n, max: 2n ** 64n - 1n })
      .map((n) => xdr.ScVal.scvU64(xdr.Uint64.fromString(n.toString()))),
    fc.string({ maxLength: 64 }).map((s) => xdr.ScVal.scvString(s)),
    fc
      .string({ maxLength: 32 })
      .filter((s) => /^[A-Za-z0-9_]*$/.test(s))
      .map((s) => xdr.ScVal.scvSymbol(s)),
    fc
      .uint8Array({ maxLength: 64 })
      .map((bytes) => xdr.ScVal.scvBytes(Buffer.from(bytes))),
  ),
  node: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    tie("scalar"),
    fc
      .array(tie("node") as fc.Arbitrary<xdr.ScVal>, { maxLength: 5 })
      .map((items) => xdr.ScVal.scvVec(items)),
    fc
      .array(
        fc.tuple(
          tie("scalar") as fc.Arbitrary<xdr.ScVal>,
          tie("node") as fc.Arbitrary<xdr.ScVal>,
        ),
        { maxLength: 5 },
      )
      .map((pairs) =>
        xdr.ScVal.scvMap(
          pairs.map(([key, val]) => new xdr.ScMapEntry({ key, val })),
        ),
      ),
  ),
})).node;

describe("fuzz: ScVal decoding (#1185)", () => {
  it("decodeScValSafe never throws for any well-formed, arbitrarily nested ScVal tree", () => {
    fc.assert(
      fc.property(scValArbitrary, (scVal) => {
        expect(() => decodeScValSafe(scVal)).not.toThrow();
      }),
      { numRuns: 10_000 },
    );
  });

  it("decodeScValSafe is deterministic: decoding the same ScVal twice yields the same result", () => {
    fc.assert(
      fc.property(scValArbitrary, (scVal) => {
        expect(decodeScValSafe(scVal)).toEqual(decodeScValSafe(scVal));
      }),
      { numRuns: 2_000 },
    );
  });

  it("round-trips every generated ScVal through raw XDR bytes without throwing", () => {
    fc.assert(
      fc.property(scValArbitrary, (scVal) => {
        const bytes = scVal.toXDR();
        const decoded = xdr.ScVal.fromXDR(bytes);
        expect(() => decodeScValSafe(decoded)).not.toThrow();
      }),
      { numRuns: 5_000 },
    );
  });

  it("never hangs or crashes the process on arbitrary (likely malformed) byte buffers", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), (bytes) => {
        try {
          const scVal = xdr.ScVal.fromXDR(Buffer.from(bytes));
          expect(() => decodeScValSafe(scVal)).not.toThrow();
        } catch (err) {
          // Malformed XDR is expected to be rejected — as long as it's a
          // clean, catchable Error and not a crash/hang.
          expect(err).toBeInstanceOf(Error);
        }
      }),
      { numRuns: 10_000 },
    );
  });
});

describe("fuzz: StrKey address validation (#1185)", () => {
  it("isValidEd25519PublicKey never throws for arbitrary strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), (candidate) => {
        expect(() => StrKey.isValidEd25519PublicKey(candidate)).not.toThrow();
      }),
      { numRuns: 10_000 },
    );
  });

  it("a string isValidEd25519PublicKey accepts always decodes cleanly", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 128 }), (candidate) => {
        if (StrKey.isValidEd25519PublicKey(candidate)) {
          expect(() => StrKey.decodeEd25519PublicKey(candidate)).not.toThrow();
        }
      }),
      { numRuns: 10_000 },
    );
  });

  it("round-trips valid, freshly-generated Ed25519 public keys through encode/decode", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        (rawBytes) => {
          const raw = Buffer.from(rawBytes);
          const encoded = StrKey.encodeEd25519PublicKey(raw);
          expect(StrKey.isValidEd25519PublicKey(encoded)).toBe(true);
          expect(StrKey.decodeEd25519PublicKey(encoded).equals(raw)).toBe(true);
        },
      ),
      { numRuns: 2_000 },
    );
  });
});

describe("fuzz: stroops <-> decimal round trip (#1185)", () => {
  it("parseStroops(formatXlm(x)) === x for arbitrary non-negative stroops amounts", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: STROOPS_PER_XLM * 10_000_000_000n }),
        (stroops) => {
          const formatted = formatXlm(stroops);
          expect(parseStroops(formatted)).toBe(stroops);
        },
      ),
      { numRuns: 10_000 },
    );
  });

  it("parseStroops never throws for arbitrary (likely malformed) strings", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 64 }), (candidate) => {
        expect(() => parseStroops(candidate)).not.toThrow();
      }),
      { numRuns: 10_000 },
    );
  });

  it("parseStroops rejects (returns null for) a string with any non-numeric character left after trimming", () => {
    // parseStroops trims the input before validating, so only characters
    // that survive a trim (i.e. aren't purely leading/trailing whitespace)
    // can make an otherwise-invalid string reject.
    fc.assert(
      fc.property(
        fc.string({ maxLength: 32 }).filter((s) => /[^0-9.]/.test(s.trim())),
        (garbage) => {
          expect(parseStroops(garbage)).toBeNull();
        },
      ),
      { numRuns: 5_000 },
    );
  });
});
