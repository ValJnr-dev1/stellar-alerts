"""Typed dataclasses for Stellar Alerts workspace-scoped webhook events.

These mirror the JSON envelope the API sends on webhook deliveries:
``workspace_id``, ``workspace_type``, ``event_type``, plus optional
``payment`` and ``soroban`` payloads depending on the event type.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Dict, List, Optional


@dataclass
class PaymentEventPayload:
    transaction_hash: Optional[str] = None
    asset: Optional[str] = None
    amount: Optional[str] = None
    from_address: Optional[str] = None
    to_address: Optional[str] = None

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "PaymentEventPayload":
        return cls(
            transaction_hash=data.get("transactionHash"),
            asset=data.get("asset"),
            amount=data.get("amount"),
            from_address=data.get("from"),
            to_address=data.get("to"),
        )


@dataclass
class SorobanContractEventPayload:
    contract_id: Optional[str] = None
    topics: List[str] = None
    data: Optional[str] = None

    def __post_init__(self) -> None:
        if self.topics is None:
            self.topics = []

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "SorobanContractEventPayload":
        return cls(
            contract_id=data.get("contractId"),
            topics=list(data.get("topics") or []),
            data=data.get("data"),
        )


@dataclass
class WorkspaceWebhookEvent:
    event_id: str
    event_type: str
    workspace_id: str
    workspace_type: str
    created_at: Optional[str] = None
    payment: Optional[PaymentEventPayload] = None
    soroban: Optional[SorobanContractEventPayload] = None

    @classmethod
    def from_dict(cls, data: Dict[str, Any]) -> "WorkspaceWebhookEvent":
        workspace = data.get("workspace") or {}
        payment_data = data.get("payment")
        soroban_data = data.get("soroban")
        return cls(
            event_id=data["eventId"],
            event_type=data["eventType"],
            workspace_id=workspace.get("workspaceId", ""),
            workspace_type=workspace.get("workspaceType", ""),
            created_at=data.get("createdAt"),
            payment=PaymentEventPayload.from_dict(payment_data) if payment_data else None,
            soroban=SorobanContractEventPayload.from_dict(soroban_data) if soroban_data else None,
        )
