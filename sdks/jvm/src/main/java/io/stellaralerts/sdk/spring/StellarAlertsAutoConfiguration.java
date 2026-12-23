package io.stellaralerts.sdk.spring;

import io.micrometer.core.instrument.MeterRegistry;
import io.stellaralerts.sdk.ReplayGuard;
import io.stellaralerts.sdk.StellarAlertsVerifier;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.boot.autoconfigure.AutoConfiguration;
import org.springframework.boot.autoconfigure.condition.ConditionalOnClass;
import org.springframework.boot.autoconfigure.condition.ConditionalOnMissingBean;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;

import java.util.ArrayList;
import java.util.List;

/**
 * Opt-in Spring Boot auto-configuration for the Stellar Alerts JVM webhook SDK.
 *
 * <p>Enable it with {@code stellar-alerts.webhook.enabled=true} and configure
 * {@code stellar-alerts.webhook.secret} and/or
 * {@code stellar-alerts.webhook.public-keys}. When enabled, the module creates
 * a {@link StellarAlertsVerifier}, a bounded LRU {@link ReplayGuard}, optional
 * Micrometer counters, and a {@link StellarAlertsWebhookFilter} registered for
 * the configured path prefix.</p>
 */
@AutoConfiguration
@EnableConfigurationProperties(StellarAlertsProperties.class)
@ConditionalOnProperty(prefix = "stellar-alerts.webhook", name = "enabled", havingValue = "true")
public class StellarAlertsAutoConfiguration {

    @Bean
    @ConditionalOnMissingBean
    public ReplayGuard stellarAlertsReplayGuard(StellarAlertsProperties properties) {
        return new ReplayGuard(properties.getReplayMaxEntries(), properties.getReplayTtlMs());
    }

    @Bean
    @ConditionalOnMissingBean
    public StellarAlertsVerifier stellarAlertsVerifier(
            StellarAlertsProperties properties,
            ObjectProvider<ReplayGuard> replayGuardProvider) {
        StellarAlertsVerifier.Builder builder = StellarAlertsVerifier.builder()
                .toleranceMs(properties.getToleranceMs())
                .replayGuard(replayGuardProvider.getIfAvailable());

        List<String> secrets = new ArrayList<>();
        if (properties.getSecret() != null && !properties.getSecret().isEmpty()) {
            secrets.add(properties.getSecret());
        }
        secrets.addAll(properties.getPreviousSecrets());
        builder.secrets(secrets);
        builder.publicKeys(properties.getPublicKeys());

        if (secrets.isEmpty() && (properties.getPublicKeys() == null || properties.getPublicKeys().isEmpty())) {
            throw new IllegalStateException(
                    "Configure stellar-alerts.webhook.secret and/or stellar-alerts.webhook.public-keys");
        }
        return builder.build();
    }

    @Bean
    @ConditionalOnClass(MeterRegistry.class)
    @ConditionalOnMissingBean
    public StellarAlertsMetrics stellarAlertsMetrics(ObjectProvider<MeterRegistry> registryProvider) {
        return new StellarAlertsMetrics(registryProvider.getIfAvailable());
    }

    @Bean
    @ConditionalOnClass(name = "jakarta.servlet.Filter")
    @ConditionalOnMissingBean
    public StellarAlertsWebhookFilter stellarAlertsWebhookFilter(
            StellarAlertsVerifier verifier,
            StellarAlertsProperties properties,
            ObjectProvider<StellarAlertsMetrics> metricsProvider) {
        return new StellarAlertsWebhookFilter(
                verifier,
                properties.getPathPrefix(),
                metricsProvider.getIfAvailable());
    }

    @Bean
    @ConditionalOnClass(name = "org.springframework.boot.web.servlet.FilterRegistrationBean")
    @ConditionalOnMissingBean(name = "stellarAlertsWebhookFilterRegistration")
    public FilterRegistrationBean<StellarAlertsWebhookFilter> stellarAlertsWebhookFilterRegistration(
            StellarAlertsWebhookFilter filter,
            StellarAlertsProperties properties) {
        FilterRegistrationBean<StellarAlertsWebhookFilter> registration =
                new FilterRegistrationBean<>(filter);
        String prefix = properties.getPathPrefix();
        if (prefix == null || prefix.isEmpty()) {
            prefix = "/webhooks";
        }
        registration.addUrlPatterns(prefix.endsWith("/*") ? prefix : prefix + "/*");
        registration.setName("stellarAlertsWebhookFilter");
        registration.setOrder(10);
        return registration;
    }
}
