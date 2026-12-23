package io.stellaralerts.sdk;

import org.junit.jupiter.api.Test;

import java.util.LinkedHashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

/**
 * JUnit 5 parity suite against canonical vectors produced by
 * apps/api/src/utils/webhook-signer.ts and
 * apps/api/src/modules/webhooks/ed25519-signer.ts (shared with
 * sdks/typescript/src/fixtures.ts).
 */
class StellarAlertsVerifierTest {

    // Canonical golden vectors from sdks/typescript/src/fixtures.ts.
    private static final String GOLDEN_BODY =
            "{\"event\":\"payment.received\",\"timestamp\":\"2026-01-01T00:00:00.000Z\","
                    + "\"data\":{\"txHash\":\"abc\",\"asset\":\"XLM\",\"amount\":\"1.0000000\",\"memo\":\"héllo\"}}";
    private static final long GOLDEN_TIMESTAMP = 1767225600000L;
    private static final String GOLDEN_SECRET = "whsec_test_secret";
    private static final String GOLDEN_HMAC_WITH_NONCE =
            "t=1767225600000,n=nonce-123,v1=af06c303d5b6df51e0aefbd15ada1ed752895f50c92d0dbb67da7b57fa21e974";
    private static final String GOLDEN_HMAC_NO_NONCE =
            "t=1767225600000,v1=705503c84c067190e172aad74a4f636940e6a0aae9600d7787b2366e73e7ef22";
    private static final String GOLDEN_ED25519_PUBLIC_KEY =
            "GD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQRSL";
    private static final String GOLDEN_ED25519_HEADER =
            "t=1767225600000,s=3c7d07868af666a922fedfad77d32ce2e0374c016adbc239ed85e9662699ecfb"
                    + "53aed81496136374b31afca18a719091d3200b4d48a86b7982c501d08723ef05,"
                    + "pk=GD6ROJBYLKQMOW3E7N4M2YBPUHMZD7PL65VRHRMO24BOVSBV5H3BQRSL";

    private static Map<String, String> headers(String name, String value) {
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put(name, value);
        return headers;
    }

    @Test
    void verifiesCanonicalHmacVectorWithNonce() {
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .build();

        VerificationResult result = verifier.verify(
                GOLDEN_BODY,
                headers("X-Stellar-Signature", GOLDEN_HMAC_WITH_NONCE),
                GOLDEN_TIMESTAMP);

        assertTrue(result.valid());
        assertEquals(VerificationResult.SCHEME_HMAC, result.scheme());
        assertEquals(GOLDEN_TIMESTAMP, result.timestamp());
        assertEquals("nonce-123", result.nonce());
        assertEquals(0, result.keyIndex());
        assertNull(result.reason());
    }

    @Test
    void verifiesCanonicalHmacVectorWithoutNonceAndLegacyHeaderName() {
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .build();

        VerificationResult result = verifier.verify(
                GOLDEN_BODY,
                headers("x-stellar-alerts-signature", GOLDEN_HMAC_NO_NONCE),
                GOLDEN_TIMESTAMP);

        assertTrue(result.valid());
        assertEquals(VerificationResult.SCHEME_HMAC, result.scheme());
        assertNull(result.nonce());
    }

    @Test
    void rejectsTamperedBodies() {
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .build();

        String tampered = GOLDEN_BODY.replace("1.0000000", "1000.0000000");
        VerificationResult result = verifier.verify(
                tampered,
                headers("X-Stellar-Signature", GOLDEN_HMAC_WITH_NONCE),
                GOLDEN_TIMESTAMP);

        assertFalse(result.valid());
        assertEquals("invalid-signature", result.reason());
    }

    @Test
    void rejectsExpiredTimestamps() {
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .build();

        VerificationResult result = verifier.verify(
                GOLDEN_BODY,
                headers("X-Stellar-Signature", GOLDEN_HMAC_WITH_NONCE),
                GOLDEN_TIMESTAMP + 500_000L);

        assertFalse(result.valid());
        assertEquals("timestamp-out-of-tolerance", result.reason());
    }

    @Test
    void acceptsPreviousSecretDuringZeroDowntimeRotation() {
        StellarAlertsVerifier builderConfigured = StellarAlertsVerifier.builder()
                .secret("whsec_new_primary")
                .previousSecret(GOLDEN_SECRET)
                .build();
        VerificationResult previousResult = builderConfigured.verify(
                GOLDEN_BODY,
                headers("X-Stellar-Signature", GOLDEN_HMAC_WITH_NONCE),
                GOLDEN_TIMESTAMP);
        assertTrue(previousResult.valid());
        assertEquals(1, previousResult.keyIndex());

        StellarAlertsVerifier rotated = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .build();
        rotated.rotateSecret("whsec_new_primary");
        VerificationResult rotatedResult = rotated.verify(
                GOLDEN_BODY,
                headers("X-Stellar-Signature", GOLDEN_HMAC_WITH_NONCE),
                GOLDEN_TIMESTAMP);
        assertTrue(rotatedResult.valid());
        assertEquals(1, rotatedResult.keyIndex());
    }

    @Test
    void verifiesCanonicalEd25519VectorWithJdkSignatureApi() {
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .publicKey(GOLDEN_ED25519_PUBLIC_KEY)
                .build();

        VerificationResult result = verifier.verify(
                GOLDEN_BODY,
                headers("Stellar-Ed25519-Signature", GOLDEN_ED25519_HEADER),
                GOLDEN_TIMESTAMP);

        assertTrue(result.valid(), result.message());
        assertEquals(VerificationResult.SCHEME_ED25519, result.scheme());
        assertEquals(0, result.keyIndex());

        String tampered = GOLDEN_BODY.replace("abc", "abd");
        VerificationResult tamperedResult = verifier.verify(
                tampered,
                headers("Stellar-Ed25519-Signature", GOLDEN_ED25519_HEADER),
                GOLDEN_TIMESTAMP);
        assertFalse(tamperedResult.valid());
        assertEquals("invalid-signature", tamperedResult.reason());
    }

    @Test
    void rejectsReplayedDeliveriesWhenReplayGuardIsConfigured() {
        ReplayGuard guard = new ReplayGuard(100, 600_000L, () -> GOLDEN_TIMESTAMP);
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .replayGuard(guard)
                .build();
        Map<String, String> headers = headers("X-Stellar-Signature", GOLDEN_HMAC_WITH_NONCE);

        assertTrue(verifier.verify(GOLDEN_BODY, headers, GOLDEN_TIMESTAMP).valid());
        VerificationResult replay = verifier.verify(GOLDEN_BODY, headers, GOLDEN_TIMESTAMP);
        assertFalse(replay.valid());
        assertEquals("replayed", replay.reason());
    }

    @Test
    void rejectsMissingAndMalformedHeaders() {
        StellarAlertsVerifier verifier = StellarAlertsVerifier.builder()
                .secret(GOLDEN_SECRET)
                .build();

        assertEquals("missing-signature",
                verifier.verify(GOLDEN_BODY, Map.of(), GOLDEN_TIMESTAMP).reason());
        assertEquals("malformed-header",
                verifier.verify(GOLDEN_BODY,
                        headers("X-Stellar-Signature", "t=abc,v1=nothex"),
                        GOLDEN_TIMESTAMP).reason());
    }
}
