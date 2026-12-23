package io.stellaralerts.sdk;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;

import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class WebhookEventTest {

    @Test
    void deserializesCanonicalEnvelopeWithJackson() throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        WebhookEvent event = mapper.readValue(
                "{\"event\":\"payment.received\",\"id\":\"evt_1\","
                        + "\"timestamp\":\"2026-01-01T00:00:00.000Z\","
                        + "\"data\":{\"amount\":\"1500.5000000\",\"asset\":\"USDC\"}}",
                WebhookEvent.class);

        assertEquals("payment.received", event.event());
        assertEquals("evt_1", event.id());
        assertEquals("2026-01-01T00:00:00.000Z", event.timestamp());
        assertEquals("1500.5000000", event.data().get("amount"));
        assertEquals(Map.of("amount", "1500.5000000", "asset", "USDC"), event.data());
    }

    @Test
    void exposesImmutableDataMap() throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        WebhookEvent event = mapper.readValue(
                "{\"event\":\"payment.received\",\"data\":{\"amount\":\"1\"}}",
                WebhookEvent.class);
        assertThrows(UnsupportedOperationException.class, () -> event.data().put("x", "y"));
    }

    @Test
    void ignoresUnknownFieldsAndDefaultsNullData() throws Exception {
        ObjectMapper mapper = new ObjectMapper();
        WebhookEvent event = mapper.readValue(
                "{\"event\":\"payment.received\",\"extra\":true}",
                WebhookEvent.class);
        assertTrue(event.data().isEmpty());
    }
}
