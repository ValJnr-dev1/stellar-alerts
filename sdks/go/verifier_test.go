package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"testing"
	"time"
)

func sign(secret string, timestamp int64, nonce string, payload []byte) string {
	signingPayload := fmt.Sprintf("%d.%s.%s", timestamp, nonce, string(payload))
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(signingPayload))
	return hex.EncodeToString(mac.Sum(nil))
}

func TestVerify_ValidSignature(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secret-1", ts, "", payload))

	result := v.Verify(payload, header, "")
	if !result.Valid {
		t.Fatalf("expected valid signature, got error: %s", result.Error)
	}
}

func TestVerify_InvalidSignature(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("wrong-secret", ts, "", payload))

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected invalid signature to be rejected")
	}
}

func TestVerify_TamperedBody(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	original := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secret-1", ts, "", original))

	tampered := []byte(`{"eventId":"evt_2"}`)
	result := v.Verify(tampered, header, "")
	if result.Valid {
		t.Fatal("expected tampered body to be rejected")
	}
}

func TestVerify_StaleTimestampRejected(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().Add(-10 * time.Minute).UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secret-1", ts, "", payload))

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected stale timestamp to be rejected")
	}
}

func TestVerify_FutureTimestampRejected(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().Add(10 * time.Minute).UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secret-1", ts, "", payload))

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected future timestamp beyond tolerance to be rejected")
	}
}

func TestVerify_MalformedHeaderMissingSignature(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	header := fmt.Sprintf("t=%d", time.Now().UnixMilli())

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected missing signature to be rejected")
	}
}

func TestVerify_MalformedHeaderNonNumericTimestamp(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	header := "t=not-a-number,v1=deadbeef"

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected non-numeric timestamp to be rejected")
	}
}

func TestVerify_ReplayNonceRejectedOnSecondUse(t *testing.T) {
	v := NewVerifier("secret-1", DefaultToleranceMs)
	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	nonce := "nonce-123"
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secret-1", ts, nonce, payload))

	first := v.Verify(payload, header, nonce)
	if !first.Valid {
		t.Fatalf("expected first use to be valid, got: %s", first.Error)
	}

	second := v.Verify(payload, header, nonce)
	if second.Valid {
		t.Fatal("expected replayed nonce to be rejected")
	}
}

func TestVerify_KeyRotation_PrimarySignatureStillAccepted(t *testing.T) {
	v := NewVerifier("primary-secret", DefaultToleranceMs)
	v.SetRotationSecret("secondary-secret")

	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("primary-secret", ts, "", payload))

	result := v.Verify(payload, header, "")
	if !result.Valid {
		t.Fatalf("expected primary signature to verify during rotation, got: %s", result.Error)
	}
}

func TestVerify_KeyRotation_SecondarySignatureAccepted(t *testing.T) {
	v := NewVerifier("primary-secret", DefaultToleranceMs)
	v.SetRotationSecret("secondary-secret")

	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secondary-secret", ts, "", payload))

	result := v.Verify(payload, header, "")
	if !result.Valid {
		t.Fatalf("expected secondary signature to verify during rotation, got: %s", result.Error)
	}
}

func TestVerify_KeyRotation_DualSignatureHeaderBothPresent(t *testing.T) {
	v := NewVerifier("primary-secret", DefaultToleranceMs)
	v.SetRotationSecret("secondary-secret")

	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	primarySig := sign("primary-secret", ts, "", payload)
	secondarySig := sign("secondary-secret", ts, "", payload)
	header := fmt.Sprintf("t=%d,v1=%s,v1=%s", ts, primarySig, secondarySig)

	result := v.Verify(payload, header, "")
	if !result.Valid {
		t.Fatalf("expected dual-signature header to verify, got: %s", result.Error)
	}
}

func TestVerify_KeyRotation_NeitherSecretMatches(t *testing.T) {
	v := NewVerifier("primary-secret", DefaultToleranceMs)
	v.SetRotationSecret("secondary-secret")

	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("totally-unrelated-secret", ts, "", payload))

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected signature matching neither primary nor secondary secret to be rejected")
	}
}

func TestVerify_AfterRotationCleared_OnlyPrimaryAccepted(t *testing.T) {
	v := NewVerifier("primary-secret", DefaultToleranceMs)
	v.SetRotationSecret("secondary-secret")
	v.SetRotationSecret("")

	payload := []byte(`{"eventId":"evt_1"}`)
	ts := time.Now().UnixMilli()
	header := fmt.Sprintf("t=%d,v1=%s", ts, sign("secondary-secret", ts, "", payload))

	result := v.Verify(payload, header, "")
	if result.Valid {
		t.Fatal("expected secondary signature to be rejected once rotation secret is cleared")
	}
}
