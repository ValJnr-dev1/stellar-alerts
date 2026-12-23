package io.stellaralerts.sdk.spring;

import io.micrometer.core.instrument.MeterRegistry;
import io.stellaralerts.sdk.VerificationResult;

/**
 * Optional Micrometer verification counters for the Spring Boot filter.
 *
 * <p>Metrics are skipped cleanly when no {@link MeterRegistry} bean exists.</p>
 */
public class StellarAlertsMetrics {

    public static final String VERIFICATION_COUNTER = "stellar.alerts.webhook.verifications";

    private final MeterRegistry registry;

    public StellarAlertsMetrics(MeterRegistry registry) {
        this.registry = registry;
    }

    public void record(VerificationResult result) {
        if (registry == null || result == null) {
            return;
        }
        String outcome = result.valid() ? "valid" : "invalid";
        String scheme = result.scheme() == null ? "none" : result.scheme();
        String reason = result.valid() ? "none" : (result.reason() == null ? "unknown" : result.reason());
        registry.counter(
                        VERIFICATION_COUNTER,
                        "outcome", outcome,
                        "scheme", scheme,
                        "reason", reason)
                .increment();
    }

    public MeterRegistry registry() {
        return registry;
    }
}
