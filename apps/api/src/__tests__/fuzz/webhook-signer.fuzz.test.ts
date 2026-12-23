/**
 * Property-based fuzzing for webhook/request signers (#1185).
 *
 * Targets:
 *  - `generateWebhookSignature`/`verifyWebhookSignatureSync` (HMAC-SHA256
 *    outbound webhook signing, utils/webhook-signer.ts)
 *  - `verifyDiscordSignature`/`verifyDiscordRequest` (Ed25519 inbound
 *    interaction verification, modules/discord-interactions)
 *
 * The core invariant for both: a signature that verified against the
 * original payload must stop verifying the instant a single bit anywhere in
 * the signed material (payload, header value, or raw signature bytes)
 * flips — otherwise an attacker could tamper with a payload en route and
 * still pass verification.
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import crypto from "node:crypto";
import {
  generateWebhookSignature,
  verifyWebhookSignatureSync,
} from "../../utils/webhook-signer";
import {
  verifyDiscordSignature,
  verifyDiscordRequest,
  exportRawEd25519PublicKey,
} from "../../modules/discord-interactions/discord-interactions.signature";

/** Flips a single random bit in a hex string, preserving its length and hex-ness. */
function flipOneHexNibble(hex: string, nibbleIndex: number): string {
  const chars = hex.split("");
  const index = nibbleIndex % chars.length;
  const current = parseInt(chars[index], 16);
  // XOR with a non-zero nibble so the value always actually changes.
  chars[index] = ((current ^ 0b1010) & 0xf).toString(16);
  return chars.join("");
}

function flipOneCharacter(text: string, charIndex: number): string {
  if (text.length === 0) return text;
  const index = charIndex % text.length;
  const chars = text.split("");
  const code = chars[index].charCodeAt(0);
  chars[index] = String.fromCharCode(code ^ 1);
  return chars.join("");
}

describe("fuzz: HMAC webhook signer (#1185)", () => {
  it("a freshly generated signature always verifies against its own payload", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 512 }),
        fc.string({ minLength: 16, maxLength: 64 }),
        (payload, secret) => {
          const { headerValue } = generateWebhookSignature(
            payload,
            secret,
            Date.now(),
          );
          expect(verifyWebhookSignatureSync(payload, headerValue, secret)).toBe(
            true,
          );
        },
      ),
      { numRuns: 5_000 },
    );
  });

  it("verification never throws for arbitrary (garbage) header values", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 256 }),
        fc.string({ maxLength: 256 }),
        fc.string({ minLength: 1, maxLength: 64 }),
        (payload, header, secret) => {
          expect(() =>
            verifyWebhookSignatureSync(payload, header, secret),
          ).not.toThrow();
        },
      ),
      { numRuns: 10_000 },
    );
  });

  it("fails verification the instant a single character of the payload is mutated", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 256 }),
        fc.string({ minLength: 16, maxLength: 64 }),
        fc.nat(),
        (payload, secret, mutationIndex) => {
          const timestamp = Date.now();
          const { headerValue } = generateWebhookSignature(
            payload,
            secret,
            timestamp,
          );
          const mutatedPayload = flipOneCharacter(payload, mutationIndex);
          if (mutatedPayload === payload) return; // all-zero-length guard; filtered by minLength above anyway
          expect(
            verifyWebhookSignatureSync(mutatedPayload, headerValue, secret),
          ).toBe(false);
        },
      ),
      { numRuns: 5_000 },
    );
  });

  it("fails verification the instant a single hex nibble of the signature is mutated", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 256 }),
        fc.string({ minLength: 16, maxLength: 64 }),
        fc.nat(),
        (payload, secret, mutationIndex) => {
          const timestamp = Date.now();
          const { headerValue, signature, nonce } = generateWebhookSignature(
            payload,
            secret,
            timestamp,
          );
          const mutatedSignature = flipOneHexNibble(signature, mutationIndex);
          const mutatedHeaderValue = headerValue.replace(
            signature,
            mutatedSignature,
          );
          // Guard against the rare case where the signature contains no hex digits to flip meaningfully,
          // or the replacement collided back to the original (shouldn't happen given the XOR, but be defensive).
          if (mutatedHeaderValue === headerValue) return;
          void nonce;
          expect(
            verifyWebhookSignatureSync(payload, mutatedHeaderValue, secret),
          ).toBe(false);
        },
      ),
      { numRuns: 5_000 },
    );
  });

  it("fails verification when the wrong secret is used", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 256 }),
        fc.string({ minLength: 16, maxLength: 64 }),
        fc.string({ minLength: 16, maxLength: 64 }),
        (payload, secretA, secretB) => {
          if (secretA === secretB) return;
          const { headerValue } = generateWebhookSignature(
            payload,
            secretA,
            Date.now(),
          );
          expect(
            verifyWebhookSignatureSync(payload, headerValue, secretB),
          ).toBe(false);
        },
      ),
      { numRuns: 2_000 },
    );
  });
});

describe("fuzz: Ed25519 request signer (#1185)", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const publicKeyHex = exportRawEd25519PublicKey(publicKey);

  function sign(timestamp: string, body: string): string {
    const message = Buffer.concat([
      Buffer.from(timestamp, "utf8"),
      Buffer.from(body, "utf8"),
    ]);
    return crypto.sign(null, message, privateKey).toString("hex");
  }

  it("a freshly signed request always verifies", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 512 }), (body) => {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const signatureHex = sign(timestamp, body);
        expect(
          verifyDiscordSignature({
            publicKeyHex,
            signatureHex,
            timestamp,
            body,
          }),
        ).toBe(true);
      }),
      { numRuns: 2_000 },
    );
  });

  it("fails the instant a single character of the body is mutated", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 256 }),
        fc.nat(),
        (body, mutationIndex) => {
          const timestamp = String(Math.floor(Date.now() / 1000));
          const signatureHex = sign(timestamp, body);
          const mutatedBody = flipOneCharacter(body, mutationIndex);
          if (mutatedBody === body) return;
          expect(
            verifyDiscordSignature({
              publicKeyHex,
              signatureHex,
              timestamp,
              body: mutatedBody,
            }),
          ).toBe(false);
        },
      ),
      // Lower than the pure-JS properties above: this one calls real Ed25519 signing per iteration.
      { numRuns: 1_500 },
    );
  });

  it("fails the instant a single hex nibble of the signature is mutated", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 256 }),
        fc.nat(),
        (body, mutationIndex) => {
          const timestamp = String(Math.floor(Date.now() / 1000));
          const signatureHex = sign(timestamp, body);
          const mutatedSignatureHex = flipOneHexNibble(
            signatureHex,
            mutationIndex,
          );
          if (mutatedSignatureHex === signatureHex) return;
          expect(
            verifyDiscordSignature({
              publicKeyHex,
              signatureHex: mutatedSignatureHex,
              timestamp,
              body,
            }),
          ).toBe(false);
        },
      ),
      { numRuns: 1_500 },
    );
  });

  it("never throws for arbitrary (garbage) header material", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 128 }),
        fc.string({ maxLength: 128 }),
        fc.string({ maxLength: 32 }),
        fc.string({ maxLength: 512 }),
        (candidatePublicKey, candidateSignature, candidateTimestamp, body) => {
          expect(() =>
            verifyDiscordRequest({
              publicKeyHex: candidatePublicKey,
              signatureHex: candidateSignature,
              timestamp: candidateTimestamp,
              body,
            }),
          ).not.toThrow();
        },
      ),
      { numRuns: 10_000 },
    );
  });

  it("a request with a stale (out-of-tolerance) timestamp never verifies, even with a correct signature", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 128 }),
        fc.integer({ min: 301, max: 1_000_000 }),
        (body, secondsOffset) => {
          const staleTimestamp = String(
            Math.floor(Date.now() / 1000) - secondsOffset,
          );
          const signatureHex = sign(staleTimestamp, body);
          const result = verifyDiscordRequest({
            publicKeyHex,
            signatureHex,
            timestamp: staleTimestamp,
            body,
          });
          expect(result.ok).toBe(false);
        },
      ),
      { numRuns: 2_000 },
    );
  });
});
