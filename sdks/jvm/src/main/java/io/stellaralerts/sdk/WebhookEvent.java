package io.stellaralerts.sdk;

import com.fasterxml.jackson.annotation.JsonIgnoreProperties;

import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Typed, immutable model of a canonical Stellar Alerts webhook envelope.
 *
 * <p>Deserializes with Jackson from payloads shaped like:</p>
 * <pre>{@code
 * {
 *   "event": "payment.received",
 *   "timestamp": "2026-01-01T00:00:00.000Z",
 *   "data": { ... }
 * }
 * }</pre>
 */
@JsonIgnoreProperties(ignoreUnknown = true)
public record WebhookEvent(String event, String timestamp, String id, Map<String, Object> data) {

    public WebhookEvent {
        data = data == null
                ? Collections.emptyMap()
                : Collections.unmodifiableMap(new LinkedHashMap<>(data));
    }
}
