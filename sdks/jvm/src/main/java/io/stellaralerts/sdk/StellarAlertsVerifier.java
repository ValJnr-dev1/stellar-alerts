package io.stellaralerts.sdk;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.LongSupplier;

/**
 * Official JVM verifier for Stellar Alerts webhook deliveries.
 *
 * <p>Supports HMAC-SHA256 headers written by
 * {@code apps/api/src/utils/webhook-signer.ts}
 * ({@code t=<ms>[,n=<nonce>],v1=<hex>}) with constant-time comparison via
 * {@link MessageDigest#isEqual(byte[], byte[])}, dual-secret rotation, and
 * Ed25519 headers written by {@code ed25519-signer.ts}
 * ({@code t=<ms>,s=<128 hex>[,pk=<G...>]}) using the JDK {@link Signature}
 * Ed25519 implementation.</p>
 */
public final class StellarAlertsVerifier {

    public static final String HMAC_SIGNATURE_HEADER = "X-Stellar-Signature";
    public static final String ALERTS_SIGNATURE_HEADER = "X-Stellar-Alerts-Signature";
    public static final String SECONDARY_SIGNATURE_HEADER = "X-Stellar-Signature-Secondary";
    public static final String LEGACY_SECONDARY_SIGNATURE_HEADER = "X-Signature-Secondary";
    public static final String ED25519_SIGNATURE_HEADER = "Stellar-Ed25519-Signature";
    public static final long DEFAULT_TOLERANCE_MS = 300_000L;

    private static final int MAX_HEADER_LENGTH = 8192;
    private static final int MAX_NONCE_LENGTH = 128;
    private static final byte ED25519_SPKI_PREFIX = 0x30;

    private final List<String> secrets;
    private final List<String> publicKeys;
    private final long toleranceMs;
    private final ReplayGuard replayGuard;
    private final LongSupplier clock;

    private StellarAlertsVerifier(Builder builder) {
        this.secrets = new ArrayList<>(builder.secrets);
        this.publicKeys = new ArrayList<>(builder.publicKeys);
        this.toleranceMs = builder.toleranceMs;
        this.replayGuard = builder.replayGuard;
        this.clock = builder.clock == null ? System::currentTimeMillis : builder.clock;
    }

    public static Builder builder() {
        return new Builder();
    }

    public long toleranceMs() {
        return toleranceMs;
    }

    /**
     * Rotates to {@code newSecret}, keeping the current primary as a previous
     * secret so in-flight deliveries keep verifying during rollout.
     */
    public synchronized void rotateSecret(String newSecret) {
        if (newSecret == null || newSecret.isEmpty()) {
            throw new IllegalArgumentException("New secret must not be empty");
        }
        if (!secrets.isEmpty() && secrets.get(0).equals(newSecret)) {
            return;
        }
        if (!secrets.isEmpty()) {
            String previous = secrets.get(0);
            List<String> rotated = new ArrayList<>();
            rotated.add(newSecret);
            rotated.add(previous);
            for (int i = 1; i < secrets.size() && rotated.size() < 2; i++) {
                if (!rotated.contains(secrets.get(i))) {
                    rotated.add(secrets.get(i));
                }
            }
            secrets.clear();
            secrets.addAll(rotated);
        } else {
            secrets.add(newSecret);
        }
    }

    public synchronized List<String> supportedSecretCount() {
        return Collections.unmodifiableList(new ArrayList<>(secrets));
    }

    /** Verifies a delivery using the current system clock. */
    public VerificationResult verify(String payload, Map<String, String> headers) {
        return verify(payload, headers, clock.getAsLong());
    }

    /**
     * Verifies a raw request body against case-insensitive signature headers.
     * Never throws for malformed or forged deliveries; inspect the returned
     * {@link VerificationResult} instead.
     */
    public VerificationResult verify(String payload, Map<String, String> headers, long nowMs) {
        String body = payload == null ? "" : payload;
        Map<String, String> normalized = normalizeHeaders(headers);
        List<String> hmacHeaders = new ArrayList<>();
        addIfPresent(hmacHeaders, normalized, HMAC_SIGNATURE_HEADER);
        addIfPresent(hmacHeaders, normalized, ALERTS_SIGNATURE_HEADER);
        addIfPresent(hmacHeaders, normalized, SECONDARY_SIGNATURE_HEADER);
        addIfPresent(hmacHeaders, normalized, LEGACY_SECONDARY_SIGNATURE_HEADER);
        String ed25519Header = normalized.get(ED25519_SIGNATURE_HEADER.toLowerCase(Locale.ROOT));

        boolean hasSecrets;
        boolean hasPublicKeys;
        synchronized (this) {
            hasSecrets = !secrets.isEmpty();
            hasPublicKeys = !publicKeys.isEmpty();
        }

        if (hmacHeaders.isEmpty() && (ed25519Header == null || ed25519Header.isEmpty())) {
            return VerificationResult.failure("missing-signature", "No supported signature header is present");
        }

        VerificationResult firstFailure = null;

        if (hasSecrets && !hmacHeaders.isEmpty()) {
            for (String header : hmacHeaders) {
                VerificationResult result = verifyHmac(body, header, nowMs, synchronizedSecrets());
                if (result.valid()) {
                    return applyReplayProtection(result);
                }
                if (firstFailure == null) {
                    firstFailure = result;
                }
            }
        }

        if (hasPublicKeys && ed25519Header != null && !ed25519Header.isEmpty()) {
            VerificationResult result = verifyEd25519(body, ed25519Header, nowMs, synchronizedPublicKeys());
            if (result.valid()) {
                return applyReplayProtection(result);
            }
            if (firstFailure == null) {
                firstFailure = result;
            }
        }

        if (firstFailure != null) {
            return firstFailure;
        }
        return VerificationResult.failure(
                "missing-signature", "No signature header matched the configured keys");
    }

    private synchronized List<String> synchronizedSecrets() {
        return new ArrayList<>(secrets);
    }

    private synchronized List<String> synchronizedPublicKeys() {
        return new ArrayList<>(publicKeys);
    }

    private VerificationResult applyReplayProtection(VerificationResult result) {
        if (replayGuard == null) {
            return result;
        }
        String replayKey = result.nonce() != null && !result.nonce().isEmpty()
                ? "hmac:n:" + result.nonce()
                : VerificationResult.SCHEME_ED25519.equals(result.scheme())
                    ? "ed25519:s:" + result.timestamp() + ":" + result.keyIndex()
                    : "hmac:s:" + result.timestamp() + ":" + result.keyIndex();
        if (!replayGuard.checkAndStore(replayKey)) {
            return VerificationResult.failure("replayed", "This delivery has already been processed");
        }
        return result;
    }

    private VerificationResult verifyHmac(
            String payload, String header, long nowMs, List<String> activeSecrets) {
        ParsedHmacHeader parsed = parseHmacHeader(header);
        if (parsed == null) {
            return VerificationResult.failure("malformed-header", "Malformed HMAC signature header");
        }
        if (Math.abs(nowMs - parsed.timestamp) > toleranceMs) {
            return VerificationResult.failure(
                    "timestamp-out-of-tolerance",
                    "timestamp differs from the current time by more than " + toleranceMs + "ms");
        }

        String dataToSign = parsed.nonce.isEmpty()
                ? parsed.timestamp + "." + payload
                : parsed.timestamp + "." + parsed.nonce + "." + payload;
        byte[] dataBytes = dataToSign.getBytes(StandardCharsets.UTF_8);
        byte[] providedSignature = parsed.signature;

        for (int index = 0; index < activeSecrets.size(); index++) {
            String secret = activeSecrets.get(index);
            if (secret == null || secret.isEmpty()) {
                continue;
            }
            byte[] expected = hmacSha256(dataBytes, secret.getBytes(StandardCharsets.UTF_8));
            if (MessageDigest.isEqual(expected, providedSignature)) {
                return VerificationResult.success(
                        VerificationResult.SCHEME_HMAC,
                        parsed.timestamp,
                        parsed.nonce.isEmpty() ? null : parsed.nonce,
                        index);
            }
        }
        return VerificationResult.failure("invalid-signature", "Signature does not match any configured secret");
    }

    private VerificationResult verifyEd25519(
            String payload, String header, long nowMs, List<String> activePublicKeys) {
        ParsedEd25519Header parsed = parseEd25519Header(header);
        if (parsed == null) {
            return VerificationResult.failure("malformed-header", "Malformed Ed25519 signature header");
        }
        if (Math.abs(nowMs - parsed.timestamp) > toleranceMs) {
            return VerificationResult.failure(
                    "timestamp-out-of-tolerance",
                    "timestamp differs from the current time by more than " + toleranceMs + "ms");
        }

        byte[] claimedRaw = null;
        if (parsed.publicKey != null) {
            claimedRaw = decodeEd25519PublicKey(parsed.publicKey);
            if (claimedRaw == null) {
                return VerificationResult.failure("malformed-header", "pk is not a valid Ed25519 public key");
            }
        }

        byte[] message = (parsed.timestamp + "." + payload).getBytes(StandardCharsets.UTF_8);
        for (int index = 0; index < activePublicKeys.size(); index++) {
            byte[] raw = decodeEd25519PublicKey(activePublicKeys.get(index));
            if (raw == null) {
                continue;
            }
            if (claimedRaw != null && !MessageDigest.isEqual(claimedRaw, raw)) {
                continue;
            }
            if (verifyEd25519Signature(raw, message, parsed.signature)) {
                return VerificationResult.success(
                        VerificationResult.SCHEME_ED25519, parsed.timestamp, null, index);
            }
        }
        return VerificationResult.failure(
                "invalid-signature", "Signature does not match any trusted public key");
    }

    private static byte[] hmacSha256(byte[] data, byte[] secret) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            return mac.doFinal(data);
        } catch (Exception error) {
            throw new IllegalStateException("HmacSHA256 is unavailable", error);
        }
    }

    private static boolean verifyEd25519Signature(byte[] rawPublicKey, byte[] message, byte[] signature) {
        try {
            byte[] spki = new byte[12 + rawPublicKey.length];
            byte[] prefix = new byte[] {
                    0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00
            };
            System.arraycopy(prefix, 0, spki, 0, prefix.length);
            System.arraycopy(rawPublicKey, 0, spki, prefix.length, rawPublicKey.length);
            PublicKey publicKey = KeyFactory.getInstance("Ed25519")
                    .generatePublic(new X509EncodedKeySpec(spki));
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(publicKey);
            verifier.update(message);
            return verifier.verify(signature);
        } catch (Exception error) {
            return false;
        }
    }

    private static Map<String, String> normalizeHeaders(Map<String, String> headers) {
        Map<String, String> normalized = new LinkedHashMap<>();
        if (headers == null) {
            return normalized;
        }
        for (Map.Entry<String, String> entry : headers.entrySet()) {
            if (entry.getKey() == null) {
                continue;
            }
            normalized.putIfAbsent(entry.getKey().toLowerCase(Locale.ROOT), entry.getValue());
        }
        return normalized;
    }

    private static void addIfPresent(List<String> target, Map<String, String> headers, String name) {
        String value = headers.get(name.toLowerCase(Locale.ROOT));
        if (value != null && !value.isEmpty()) {
            target.add(value);
        }
    }

    private static String validateHeaderShape(String header) {
        if (header == null || header.isEmpty()) {
            return "empty signature header";
        }
        if (header.length() > MAX_HEADER_LENGTH) {
            return "signature header exceeds maximum length";
        }
        for (int i = 0; i < header.length(); i++) {
            char c = header.charAt(i);
            if (c < 0x20 || c == 0x7f) {
                return "signature header contains control characters";
            }
        }
        return null;
    }

    private static final class ParsedHmacHeader {
        final long timestamp;
        final String nonce;
        final byte[] signature;

        ParsedHmacHeader(long timestamp, String nonce, byte[] signature) {
            this.timestamp = timestamp;
            this.nonce = nonce;
            this.signature = signature;
        }
    }

    private static ParsedHmacHeader parseHmacHeader(String header) {
        if (validateHeaderShape(header) != null) {
            return null;
        }
        Long timestamp = null;
        String nonce = null;
        byte[] signature = null;
        for (String raw : header.split(",")) {
            String part = raw.trim();
            if (part.startsWith("t=")) {
                if (timestamp != null) {
                    return null;
                }
                timestamp = parseTimestamp(part.substring(2));
                if (timestamp == null) {
                    return null;
                }
            } else if (part.startsWith("n=")) {
                if (nonce != null) {
                    return null;
                }
                nonce = part.substring(2);
                if (nonce.length() > MAX_NONCE_LENGTH) {
                    return null;
                }
            } else if (part.startsWith("v1=")) {
                if (signature != null) {
                    return null;
                }
                signature = hexToBytes(part.substring(3), 32);
                if (signature == null) {
                    return null;
                }
            } else {
                return null;
            }
        }
        if (timestamp == null || signature == null) {
            return null;
        }
        return new ParsedHmacHeader(timestamp, nonce == null ? "" : nonce, signature);
    }

    private static final class ParsedEd25519Header {
        final long timestamp;
        final byte[] signature;
        final String publicKey;

        ParsedEd25519Header(long timestamp, byte[] signature, String publicKey) {
            this.timestamp = timestamp;
            this.signature = signature;
            this.publicKey = publicKey;
        }
    }

    private static ParsedEd25519Header parseEd25519Header(String header) {
        if (validateHeaderShape(header) != null) {
            return null;
        }
        Long timestamp = null;
        byte[] signature = null;
        String publicKey = null;
        for (String raw : header.split(",")) {
            String part = raw.trim();
            int eq = part.indexOf('=');
            if (eq <= 0) {
                return null;
            }
            String key = part.substring(0, eq);
            String value = part.substring(eq + 1);
            if ("t".equals(key)) {
                if (timestamp != null) {
                    return null;
                }
                timestamp = parseTimestamp(value);
                if (timestamp == null) {
                    return null;
                }
            } else if ("s".equals(key)) {
                if (signature != null) {
                    return null;
                }
                signature = hexToBytes(value, 64);
                if (signature == null) {
                    return null;
                }
            } else if ("pk".equals(key)) {
                if (publicKey != null) {
                    return null;
                }
                publicKey = value;
            } else {
                return null;
            }
        }
        if (timestamp == null || signature == null) {
            return null;
        }
        return new ParsedEd25519Header(timestamp, signature, publicKey);
    }

    private static Long parseTimestamp(String raw) {
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        for (int i = 0; i < raw.length(); i++) {
            if (!Character.isDigit(raw.charAt(i))) {
                return null;
            }
        }
        try {
            long value = Long.parseLong(raw);
            return value > 0 ? value : null;
        } catch (NumberFormatException error) {
            return null;
        }
    }

    private static byte[] hexToBytes(String hex, int expectedBytes) {
        if (hex == null || hex.length() != expectedBytes * 2) {
            return null;
        }
        byte[] output = new byte[expectedBytes];
        for (int i = 0; i < expectedBytes; i++) {
            int high = Character.digit(hex.charAt(i * 2), 16);
            int low = Character.digit(hex.charAt(i * 2 + 1), 16);
            if (high < 0 || low < 0) {
                return null;
            }
            output[i] = (byte) ((high << 4) | low);
        }
        return output;
    }

    /**
     * Decodes a Stellar {@code G...} StrKey Ed25519 public key (or a 64-char
     * hex raw key) into its 32-byte raw form. Returns null when invalid.
     */
    static byte[] decodeEd25519PublicKey(String value) {
        if (value == null || value.isEmpty()) {
            return null;
        }
        String trimmed = value.trim();
        if (trimmed.length() == 64 && trimmed.matches("[0-9a-fA-F]{64}")) {
            return hexToBytes(trimmed, 32);
        }
        if (trimmed.length() != 56 || trimmed.charAt(0) != 'G') {
            return null;
        }
        byte[] decoded = base32Decode(trimmed);
        if (decoded == null || decoded.length != 35) {
            return null;
        }
        int version = decoded[0] & 0xff;
        if (version != 6 << 3) {
            return null;
        }
        int crc = crc16Xmodem(decoded, 0, 33);
        int expectedCrc = (decoded[33] & 0xff) | ((decoded[34] & 0xff) << 8);
        if ((crc & 0xffff) != expectedCrc) {
            return null;
        }
        byte[] raw = new byte[32];
        System.arraycopy(decoded, 1, raw, 0, 32);
        return raw;
    }

    private static byte[] base32Decode(String encoded) {
        final String alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
        int bits = 0;
        int value = 0;
        byte[] output = new byte[(encoded.length() * 5) / 8];
        int index = 0;
        for (int i = 0; i < encoded.length(); i++) {
            int digit = alphabet.indexOf(encoded.charAt(i));
            if (digit < 0) {
                return null;
            }
            value = (value << 5) | digit;
            bits += 5;
            if (bits >= 8) {
                bits -= 8;
                if (index >= output.length) {
                    return null;
                }
                output[index++] = (byte) ((value >> bits) & 0xff);
            }
        }
        return index == output.length ? output : null;
    }

    private static int crc16Xmodem(byte[] data, int offset, int length) {
        int crc = 0;
        for (int i = offset; i < offset + length; i++) {
            crc ^= (data[i] & 0xff) << 8;
            for (int bit = 0; bit < 8; bit++) {
                if ((crc & 0x8000) != 0) {
                    crc = ((crc << 1) ^ 0x1021) & 0xffff;
                } else {
                    crc = (crc << 1) & 0xffff;
                }
            }
        }
        return crc & 0xffff;
    }

    public static final class Builder {
        private final List<String> secrets = new ArrayList<>();
        private final List<String> publicKeys = new ArrayList<>();
        private long toleranceMs = DEFAULT_TOLERANCE_MS;
        private ReplayGuard replayGuard;
        private LongSupplier clock;

        public Builder secret(String secret) {
            if (secret != null && !secret.isEmpty()) {
                secrets.add(secret);
            }
            return this;
        }

        public Builder secrets(List<String> values) {
            if (values != null) {
                for (String value : values) {
                    secret(value);
                }
            }
            return this;
        }

        public Builder previousSecret(String secret) {
            return secret(secret);
        }

        public Builder publicKey(String publicKey) {
            if (publicKey != null && !publicKey.isEmpty()) {
                publicKeys.add(publicKey);
            }
            return this;
        }

        public Builder publicKeys(List<String> values) {
            if (values != null) {
                for (String value : values) {
                    publicKey(value);
                }
            }
            return this;
        }

        public Builder toleranceMs(long toleranceMs) {
            if (toleranceMs <= 0) {
                throw new IllegalArgumentException("toleranceMs must be positive");
            }
            this.toleranceMs = toleranceMs;
            return this;
        }

        public Builder replayGuard(ReplayGuard replayGuard) {
            this.replayGuard = replayGuard;
            return this;
        }

        public Builder clock(LongSupplier clock) {
            this.clock = clock;
            return this;
        }

        public StellarAlertsVerifier build() {
            if (secrets.isEmpty() && publicKeys.isEmpty()) {
                throw new IllegalStateException(
                        "At least one HMAC secret or Ed25519 public key must be configured");
            }
            return new StellarAlertsVerifier(this);
        }
    }
}
