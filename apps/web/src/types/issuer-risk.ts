/**
 * Shared type definitions for issuer-risk classification.
 * Mirrors the IssuerRiskLevel type exported from the API's
 * issuer-flag-sentinel.service.ts so the frontend badge component
 * does not depend on the API bundle at runtime.
 */
export type IssuerRiskLevel = 'IMMUTABLE' | 'REVOCABLE' | 'CLAWBACK' | 'STANDARD';
