package io.stellaralerts.sdk.spring;

import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import io.stellaralerts.sdk.VerificationResult;
import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;

class StellarAlertsMetricsTest {

    @Test
    void recordsValidAndInvalidVerificationCounters() {
        SimpleMeterRegistry registry = new SimpleMeterRegistry();
        StellarAlertsMetrics metrics = new StellarAlertsMetrics(registry);

        metrics.record(VerificationResult.success(VerificationResult.SCHEME_HMAC, 1L, "n1", 0));
        metrics.record(VerificationResult.failure("invalid-signature", "bad"));

        assertEquals(1.0, registry.counter(
                StellarAlertsMetrics.VERIFICATION_COUNTER,
                "outcome", "valid",
                "scheme", "hmac-sha256",
                "reason", "none").count());
        assertEquals(1.0, registry.counter(
                StellarAlertsMetrics.VERIFICATION_COUNTER,
                "outcome", "invalid",
                "scheme", "none",
                "reason", "invalid-signature").count());
    }

    @Test
    void isSafeWithoutMeterRegistry() {
        StellarAlertsMetrics metrics = new StellarAlertsMetrics(null);
        metrics.record(VerificationResult.failure("invalid-signature", "bad"));
    }
}
