package webhook

import (
	"encoding/json"
	"testing"
)

func TestWorkspaceWebhookEvent_UnmarshalPaymentEvent(t *testing.T) {
	raw := []byte(`{
		"eventId": "evt_1",
		"eventType": "payment.received",
		"workspace": {"workspaceId": "ws_1", "workspaceType": "business"},
		"createdAt": "2026-01-01T00:00:00Z",
		"payment": {
			"transactionHash": "abc123",
			"asset": "USDC",
			"amount": "10.00",
			"from": "GFROM",
			"to": "GTO"
		}
	}`)

	var event WorkspaceWebhookEvent
	if err := json.Unmarshal(raw, &event); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if event.Workspace.WorkspaceID != "ws_1" || event.Workspace.WorkspaceType != "business" {
		t.Fatalf("unexpected workspace metadata: %+v", event.Workspace)
	}
	if event.Payment == nil || event.Payment.Amount != "10.00" {
		t.Fatalf("expected payment payload to be parsed, got: %+v", event.Payment)
	}
	if event.Soroban != nil {
		t.Fatalf("expected no soroban payload, got: %+v", event.Soroban)
	}
}

func TestWorkspaceWebhookEvent_UnmarshalSorobanEvent(t *testing.T) {
	raw := []byte(`{
		"eventId": "evt_2",
		"eventType": "soroban.contract_event",
		"workspace": {"workspaceId": "ws_2", "workspaceType": "project"},
		"createdAt": "2026-01-01T00:00:00Z",
		"soroban": {
			"contractId": "CCONTRACTID",
			"topics": ["transfer"],
			"data": "AAAA"
		}
	}`)

	var event WorkspaceWebhookEvent
	if err := json.Unmarshal(raw, &event); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if event.Soroban == nil || event.Soroban.ContractID != "CCONTRACTID" {
		t.Fatalf("expected soroban payload to be parsed, got: %+v", event.Soroban)
	}
	if event.Payment != nil {
		t.Fatalf("expected no payment payload, got: %+v", event.Payment)
	}
}
