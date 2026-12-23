"""Constant-time HMAC-SHA256 verification for Stellar Alerts v2 webhooks.

Deliveries carry two headers:

* ``X-Stellar-Alerts-Signature``: one or more comma-separated ``v1=<hex>``
  HMAC-SHA256 signatures over ``"<timestamp>.<raw_body>"``. During a webhook
  signing-secret rotation the API sends both the primary and the rotation
  secret's signature so either one verifying is accepted.
* ``X-Stellar-Alerts-Timestamp``: the Unix timestamp (seconds) the request
  was signed at.

``WebhookVerifier.verify`` raises ``WebhookReplayError`` when the timestamp
is missing, non-numeric, or older than ``tolerance_seconds``, and returns the
parsed, typed ``WorkspaceWebhookEvent`` on success.
"""

from __future__ import annotations

import hmac
import hashlib
import json
import time
from typing import List, Optional

from .models import WorkspaceWebhookEvent

DEFAULT_TOLERANCE_SECONDS = 300

SIGNATURE_HEADER = "X-Stellar-Alerts-Signature"
TIMESTAMP_HEADER = "X-Stellar-Alerts-Timestamp"


class WebhookVerificationError(Exception):
    """Raised when a webhook signature fails to verify."""


class WebhookReplayError(WebhookVerificationError):
    """Raised when a webhook's timestamp is missing, malformed, or stale."""


class WebhookSignatureError(WebhookVerificationError):
    """Raised when no configured secret produces a matching signature."""


def _parse_signatures(header_value: Optional[str]) -> List[str]:
    if not header_value:
        return []
    signatures = []
    for part in header_value.split(","):
        part = part.strip()
        if part.startswith("v1="):
            sig = part[3:].strip()
            if sig:
                signatures.append(sig)
    return signatures


class WebhookVerifier:
    """Verifies Stellar Alerts v2 workspace webhook deliveries.

    Accepts an optional ``rotation_secret`` so a signing secret can be
    rotated with zero downtime: during the grace period either the primary
    or the rotation secret's signature is accepted.
    """

    def __init__(
        self,
        secret: str,
        rotation_secret: Optional[str] = None,
        tolerance_seconds: int = DEFAULT_TOLERANCE_SECONDS,
    ) -> None:
        self.secret = secret
        self.rotation_secret = rotation_secret
        self.tolerance_seconds = tolerance_seconds

    def _sign(self, secret: str, timestamp: str, raw_body: bytes) -> str:
        signing_payload = f"{timestamp}.{raw_body.decode('utf-8')}"
        return hmac.new(
            secret.encode("utf-8"), signing_payload.encode("utf-8"), hashlib.sha256
        ).hexdigest()

    def verify(
        self,
        raw_body: bytes,
        signature_header: Optional[str],
        timestamp_header: Optional[str],
        current_timestamp: Optional[int] = None,
    ) -> WorkspaceWebhookEvent:
        if not timestamp_header or not timestamp_header.strip():
            raise WebhookReplayError("Missing webhook timestamp header.")

        try:
            timestamp = int(timestamp_header.strip())
        except ValueError as exc:
            raise WebhookReplayError("Webhook timestamp header is not numeric.") from exc

        now = current_timestamp if current_timestamp is not None else int(time.time())
        if abs(now - timestamp) > self.tolerance_seconds:
            raise WebhookReplayError(
                f"Timestamp age {abs(now - timestamp)}s exceeds tolerance of "
                f"{self.tolerance_seconds}s."
            )

        signatures = _parse_signatures(signature_header)
        if not signatures:
            raise WebhookSignatureError("Missing or malformed webhook signature header.")

        secrets = [self.secret]
        if self.rotation_secret:
            secrets.append(self.rotation_secret)

        expected_signatures = [
            self._sign(secret, timestamp_header.strip(), raw_body) for secret in secrets
        ]

        matched = any(
            hmac.compare_digest(signature, expected)
            for signature in signatures
            for expected in expected_signatures
        )
        if not matched:
            raise WebhookSignatureError("Webhook signature does not match any configured secret.")

        return WorkspaceWebhookEvent.from_dict(json.loads(raw_body.decode("utf-8")))
