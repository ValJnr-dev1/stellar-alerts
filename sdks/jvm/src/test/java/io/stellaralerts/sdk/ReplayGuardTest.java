package io.stellaralerts.sdk;

import org.junit.jupiter.api.Test;

import java.util.concurrent.atomic.AtomicLong;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

class ReplayGuardTest {

    @Test
    void rejectsDuplicateWithinTtlAndAllowsAfterExpiry() {
        AtomicLong now = new AtomicLong(1_000L);
        ReplayGuard guard = new ReplayGuard(10, 500L, now::get);

        assertTrue(guard.checkAndStore("nonce-1"));
        assertFalse(guard.checkAndStore("nonce-1"));

        now.set(1_601L);
        assertTrue(guard.checkAndStore("nonce-1"));
        assertFalse(guard.checkAndStore("nonce-1"));
    }

    @Test
    void boundsMemoryWithLruEviction() {
        AtomicLong now = new AtomicLong(1_000L);
        ReplayGuard guard = new ReplayGuard(2, 10_000L, now::get);

        assertTrue(guard.checkAndStore("a"));
        assertTrue(guard.checkAndStore("b"));
        // Touch "a" so "b" becomes the least recently used entry.
        assertFalse(guard.checkAndStore("a"));
        assertTrue(guard.checkAndStore("c"));
        assertEquals(2, guard.size());

        // "b" was evicted and is accepted again; "a" is still blocked.
        assertFalse(guard.checkAndStore("a"));
        assertTrue(guard.checkAndStore("b"));
        assertEquals(2, guard.size());

        // Adding "b" evicted "c", which is now fresh again.
        assertTrue(guard.checkAndStore("c"));
        assertEquals(2, guard.size());
    }

    @Test
    void validatesConstructorArguments() {
        assertThrows(IllegalArgumentException.class, () -> new ReplayGuard(0, 100L));
        assertThrows(IllegalArgumentException.class, () -> new ReplayGuard(10, 0L));
    }
}
