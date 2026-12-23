package io.stellaralerts.sdk;

import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.LongSupplier;

/**
 * Bounded in-memory replay nonce/signature cache with a configurable TTL.
 *
 * <p>Entries are kept in access order and evicted oldest-first once
 * {@code maxEntries} is exceeded (bounded LRU), so an attacker cannot grow
 * memory without bound by sending unique nonces. Expired entries are purged on
 * every check.</p>
 */
public final class ReplayGuard {

    public static final int DEFAULT_MAX_ENTRIES = 10_000;
    public static final long DEFAULT_TTL_MS = 10 * 60 * 1000L;

    private final int maxEntries;
    private final long ttlMs;
    private final LongSupplier clock;
    private final LinkedHashMap<String, Long> seen;

    public ReplayGuard() {
        this(DEFAULT_MAX_ENTRIES, DEFAULT_TTL_MS, System::currentTimeMillis);
    }

    public ReplayGuard(int maxEntries, long ttlMs) {
        this(maxEntries, ttlMs, System::currentTimeMillis);
    }

    public ReplayGuard(int maxEntries, long ttlMs, LongSupplier clock) {
        if (maxEntries <= 0) {
            throw new IllegalArgumentException("maxEntries must be positive");
        }
        if (ttlMs <= 0) {
            throw new IllegalArgumentException("ttlMs must be positive");
        }
        if (clock == null) {
            throw new IllegalArgumentException("clock must not be null");
        }
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        this.clock = clock;
        this.seen = new LinkedHashMap<>(16, 0.75f, true);
    }

    public int maxEntries() {
        return maxEntries;
    }

    public long ttlMs() {
        return ttlMs;
    }

    public synchronized int size() {
        pruneExpired(clock.getAsLong());
        return seen.size();
    }

    /** Atomically records {@code key}. Returns true when fresh, false when replayed. */
    public synchronized boolean checkAndStore(String key) {
        return checkAndStore(key, clock.getAsLong());
    }

    /** Test-friendly variant that uses an explicit Unix-millisecond timestamp. */
    public synchronized boolean checkAndStore(String key, long nowMs) {
        if (key == null || key.isEmpty()) {
            return false;
        }
        pruneExpired(nowMs);
        Long existing = seen.get(key);
        if (existing != null && nowMs - existing <= ttlMs) {
            return false;
        }
        seen.put(key, nowMs);
        evictOverflow();
        return true;
    }

    public synchronized void clear() {
        seen.clear();
    }

    private void pruneExpired(long nowMs) {
        Iterator<Map.Entry<String, Long>> iterator = seen.entrySet().iterator();
        while (iterator.hasNext()) {
            Map.Entry<String, Long> entry = iterator.next();
            if (nowMs - entry.getValue() > ttlMs) {
                iterator.remove();
            }
        }
    }

    private void evictOverflow() {
        Iterator<Map.Entry<String, Long>> iterator = seen.entrySet().iterator();
        while (seen.size() > maxEntries && iterator.hasNext()) {
            iterator.next();
            iterator.remove();
        }
    }
}
