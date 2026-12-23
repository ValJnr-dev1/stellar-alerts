package io.stellaralerts.sdk;

/**
 * Immutable outcome of a webhook verification attempt. Stable {@code reason}
 * strings allow callers to log or switch on rejection causes safely.
 */
public record VerificationResult(
        boolean valid,
        String scheme,
        Long timestamp,
        String nonce,
        Integer keyIndex,
        String reason,
        String message) {

    public static final String SCHEME_HMAC = "hmac-sha256";
    public static final String SCHEME_ED25519 = "ed25519";

    public static VerificationResult success(String scheme, long timestamp, String nonce, int keyIndex) {
        return new VerificationResult(true, scheme, timestamp, nonce, keyIndex, null, null);
    }

    public static VerificationResult failure(String reason, String message) {
        return new VerificationResult(false, null, null, null, null, reason, message);
    }
}
