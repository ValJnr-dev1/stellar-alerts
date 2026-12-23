package io.stellaralerts.sdk.spring;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.util.ArrayList;
import java.util.List;

/**
 * Spring Boot configuration properties under {@code stellar-alerts.webhook}.
 */
@ConfigurationProperties(prefix = "stellar-alerts.webhook")
public class StellarAlertsProperties {

    /** Opt-in switch for the auto-configured verifier and servlet filter. */
    private boolean enabled = false;

    /** Primary HMAC-SHA256 signing secret. */
    private String secret;

    /** Previous HMAC secrets accepted during zero-downtime rotation. */
    private List<String> previousSecrets = new ArrayList<>();

    /** Trusted Ed25519 Stellar public keys (G...). */
    private List<String> publicKeys = new ArrayList<>();

    /** Maximum allowed clock skew in milliseconds. */
    private long toleranceMs = 300_000L;

    /** Replay nonce cache TTL in milliseconds. */
    private long replayTtlMs = 600_000L;

    /** Maximum number of replay nonces retained in memory. */
    private int replayMaxEntries = 10_000;

    /** Request path prefix guarded by the auto-configured filter. */
    private String pathPrefix = "/webhooks";

    public boolean isEnabled() {
        return enabled;
    }

    public void setEnabled(boolean enabled) {
        this.enabled = enabled;
    }

    public String getSecret() {
        return secret;
    }

    public void setSecret(String secret) {
        this.secret = secret;
    }

    public List<String> getPreviousSecrets() {
        return previousSecrets;
    }

    public void setPreviousSecrets(List<String> previousSecrets) {
        this.previousSecrets = previousSecrets == null ? new ArrayList<>() : new ArrayList<>(previousSecrets);
    }

    public List<String> getPublicKeys() {
        return publicKeys;
    }

    public void setPublicKeys(List<String> publicKeys) {
        this.publicKeys = publicKeys == null ? new ArrayList<>() : new ArrayList<>(publicKeys);
    }

    public long getToleranceMs() {
        return toleranceMs;
    }

    public void setToleranceMs(long toleranceMs) {
        this.toleranceMs = toleranceMs;
    }

    public long getReplayTtlMs() {
        return replayTtlMs;
    }

    public void setReplayTtlMs(long replayTtlMs) {
        this.replayTtlMs = replayTtlMs;
    }

    public int getReplayMaxEntries() {
        return replayMaxEntries;
    }

    public void setReplayMaxEntries(int replayMaxEntries) {
        this.replayMaxEntries = replayMaxEntries;
    }

    public String getPathPrefix() {
        return pathPrefix;
    }

    public void setPathPrefix(String pathPrefix) {
        this.pathPrefix = pathPrefix;
    }
}
