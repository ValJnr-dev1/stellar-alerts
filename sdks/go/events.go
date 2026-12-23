package webhook

// WorkspaceMetadata identifies the workspace a webhook event was emitted for.
type WorkspaceMetadata struct {
	WorkspaceID   string `json:"workspaceId"`
	WorkspaceType string `json:"workspaceType"`
}

// PaymentEventPayload carries the Stellar payment fields present on
// payment-related webhook events.
type PaymentEventPayload struct {
	TransactionHash string `json:"transactionHash,omitempty"`
	Asset           string `json:"asset,omitempty"`
	Amount          string `json:"amount,omitempty"`
	From            string `json:"from,omitempty"`
	To              string `json:"to,omitempty"`
}

// SorobanContractEventPayload carries Soroban contract event fields present
// on soroban-related webhook events.
type SorobanContractEventPayload struct {
	ContractID string   `json:"contractId,omitempty"`
	Topics     []string `json:"topics,omitempty"`
	Data       string   `json:"data,omitempty"`
}

// WorkspaceWebhookEvent is the typed envelope for a Stellar Alerts
// workspace-scoped webhook delivery.
type WorkspaceWebhookEvent struct {
	EventID   string             `json:"eventId"`
	EventType string             `json:"eventType"`
	Workspace WorkspaceMetadata  `json:"workspace"`
	CreatedAt string             `json:"createdAt"`

	Payment *PaymentEventPayload         `json:"payment,omitempty"`
	Soroban *SorobanContractEventPayload `json:"soroban,omitempty"`
}
