import hashlib
import hmac
import json
import time

import pytest

from stellar_alerts_webhook.verifier import (
    WebhookReplayError,
    WebhookSignatureError,
    WebhookVerifier,
)


def sign(secret: str, timestamp: str, raw_body: bytes) -> str:
    signing_payload = f"{timestamp}.{raw_body.decode('utf-8')}"
    return hmac.new(secret.encode("utf-8"), signing_payload.encode("utf-8"), hashlib.sha256).hexdigest()


def make_body(event_id="evt_1", event_type="payment.received", workspace_id="ws_1", workspace_type="business"):
    return json.dumps(
        {
            "eventId": event_id,
            "eventType": event_type,
            "workspace": {"workspaceId": workspace_id, "workspaceType": workspace_type},
            "createdAt": "2026-01-01T00:00:00Z",
            "payment": {
                "transactionHash": "abc123",
                "asset": "USDC",
                "amount": "10.00",
                "from": "GFROM",
                "to": "GTO",
            },
        }
    ).encode("utf-8")


def test_valid_signature_parses_typed_event():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="secret-1")

    event = verifier.verify(body, f"v1={sign('secret-1', ts, body)}", ts)

    assert event.event_id == "evt_1"
    assert event.workspace_id == "ws_1"
    assert event.workspace_type == "business"
    assert event.payment is not None
    assert event.payment.amount == "10.00"


def test_tampered_body_rejected():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="secret-1")
    signature = sign("secret-1", ts, body)

    tampered_body = make_body(event_id="evt_2")
    with pytest.raises(WebhookSignatureError):
        verifier.verify(tampered_body, f"v1={signature}", ts)


def test_wrong_secret_rejected():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="secret-1")

    with pytest.raises(WebhookSignatureError):
        verifier.verify(body, f"v1={sign('wrong-secret', ts, body)}", ts)


def test_missing_timestamp_raises_replay_error():
    body = make_body()
    verifier = WebhookVerifier(secret="secret-1")

    with pytest.raises(WebhookReplayError):
        verifier.verify(body, "v1=deadbeef", None)


def test_non_numeric_timestamp_raises_replay_error():
    body = make_body()
    verifier = WebhookVerifier(secret="secret-1")

    with pytest.raises(WebhookReplayError):
        verifier.verify(body, "v1=deadbeef", "not-a-number")


def test_stale_timestamp_raises_replay_error():
    body = make_body()
    stale_ts = str(int(time.time()) - 600)
    verifier = WebhookVerifier(secret="secret-1", tolerance_seconds=300)

    with pytest.raises(WebhookReplayError):
        verifier.verify(body, f"v1={sign('secret-1', stale_ts, body)}", stale_ts)


def test_custom_tolerance_accepts_older_timestamp():
    body = make_body()
    ts = str(int(time.time()) - 600)
    verifier = WebhookVerifier(secret="secret-1", tolerance_seconds=900)

    event = verifier.verify(body, f"v1={sign('secret-1', ts, body)}", ts)
    assert event.event_id == "evt_1"


def test_missing_signature_header_raises_signature_error():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="secret-1")

    with pytest.raises(WebhookSignatureError):
        verifier.verify(body, None, ts)


def test_key_rotation_primary_signature_accepted():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="primary-secret", rotation_secret="secondary-secret")

    event = verifier.verify(body, f"v1={sign('primary-secret', ts, body)}", ts)
    assert event.event_id == "evt_1"


def test_key_rotation_secondary_signature_accepted():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="primary-secret", rotation_secret="secondary-secret")

    event = verifier.verify(body, f"v1={sign('secondary-secret', ts, body)}", ts)
    assert event.event_id == "evt_1"


def test_key_rotation_dual_signature_header_both_present():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="primary-secret", rotation_secret="secondary-secret")
    header = f"v1={sign('primary-secret', ts, body)},v1={sign('secondary-secret', ts, body)}"

    event = verifier.verify(body, header, ts)
    assert event.event_id == "evt_1"


def test_key_rotation_neither_secret_matches():
    body = make_body()
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="primary-secret", rotation_secret="secondary-secret")

    with pytest.raises(WebhookSignatureError):
        verifier.verify(body, f"v1={sign('unrelated-secret', ts, body)}", ts)


def test_soroban_event_payload_parsed():
    body = json.dumps(
        {
            "eventId": "evt_3",
            "eventType": "soroban.contract_event",
            "workspace": {"workspaceId": "ws_2", "workspaceType": "project"},
            "createdAt": "2026-01-01T00:00:00Z",
            "soroban": {"contractId": "CCONTRACTID", "topics": ["transfer"], "data": "AAAA"},
        }
    ).encode("utf-8")
    ts = str(int(time.time()))
    verifier = WebhookVerifier(secret="secret-1")

    event = verifier.verify(body, f"v1={sign('secret-1', ts, body)}", ts)

    assert event.soroban is not None
    assert event.soroban.contract_id == "CCONTRACTID"
    assert event.payment is None
