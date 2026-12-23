# Multi-Workspace & Role-Based Experience Architecture

This document defines the canonical product, authorization, and workspace architecture for **Stellar Alerts**.

---

## 1. Core Architectural Principle

**One Identity. Multiple Workspaces. Granted Experiences.**

Stellar Alerts separates four distinct concerns that must never be conflated:

1. **Identity & Authentication (AuthN):** *Who is this user?*
   - Email Magic Link, Freighter Wallet DID (`did:pkh:stellar`), Telegram Mini App (`initData`), Scoped API Keys (`x-api-key`), Macaroons (`MCR1.*`), and TOTP MFA / WebAuthn step-up.
2. **Workspace & Membership:** *Which organizational context are they operating in?*
   - **Personal** (Freelancers / Individuals)
   - **Business** (Merchants / Finance & Treasury Teams)
   - **Project** (Developers / Soroban & Protocol Teams)
   - A single user identity can belong to multiple workspaces with different roles in each.
3. **Authorization (AuthZ):** *What are they allowed to do?*
   - Enforced server-side on **both** session JWTs and API keys via two separate domains:
     - **Customer Workspace Domain:** `WorkspaceMember.membershipRole` × `MemberExperience[]`
     - **Internal Platform Domain:** `User.platformRole` (`user` | `secops` | `platform_admin`)
4. **Product Experience (UX):** *Which interface should they see?*
   - `freelancer`, `merchant`, `developer`, `soroban` — derived strictly from experiences granted in the active workspace. Switching experiences changes presentation, never security privileges.

---

## 2. Role × Experience Composition Rule

- **Experience Grant** (`freelancer`, `merchant`, `developer`, `soroban`) defines the **domain scope** (granted exclusively by the Workspace **Owner**).
- **Membership Role** defines the **access level** inside those granted domains:
  - `viewer`: Read-only access within granted experiences.
  - `member`: Read + operational write within granted experiences.
  - `administrator`: Member permissions + invite/manage members & routine workspace settings (cannot grant experiences or transfer ownership).
  - `owner`: Full authority + grant experiences (`experiences:grant`) + ownership transfer.

### Customer Alert Rules vs. Internal SecOps
- **Customer Alert Rules** (`VisualRuleBuilder`, thresholds, multisig watches) remain customer-facing in Business and Project workspaces.
- **Internal SecOps** (`/internal/incidents`, `/admin/*`, `POST /audit/commit`, `PlatformAuditLog`) is strictly restricted to internal `PlatformRole` personnel (`secops` | `platform_admin`) and never appears in public signup or customer navigation.

---

## 3. Non-Custodial Product Boundary

Stellar Alerts operates strictly as a **non-custodial, watch-only monitoring, correlation, reconciliation, notification, and reporting platform**.
- Secret keys are never requested or stored.
- Business workspaces do **not** require KYB unless future regulated custody/execution features are explicitly introduced.

---

## 4. Key Implementation Files

- **Database Schema:** `apps/api/prisma/schema.prisma` (`Workspace`, `WorkspaceMember`, `MemberExperience`, `WorkspaceInvitation`, `WorkspaceAuditLog`, `PlatformAuditLog`)
- **Permission Matrix:** `apps/api/src/modules/workspaces/workspace-permissions.ts`
- **Workspace Service:** `apps/api/src/modules/workspaces/workspace.service.ts`
- **Fastify Guards:** `apps/api/src/middleware/workspace-auth.middleware.ts` (`resolveWorkspaceContext`, `requireWorkspacePermission`, `requirePlatformRole`)
- **Workspace API Routes:** `apps/api/src/modules/workspaces/workspace.routes.ts`
- **Web Workspace Provider:** `apps/web/src/lib/workspace-mode.tsx`
- **Permission-Aware Shell:** `apps/web/src/components/AppShell.tsx`

---

## 5. Delivery Milestones

| Milestone | Focus | Status |
|---|---|---|
| **M1 — Foundation & Security Containment** | Multi-workspace Prisma models, `Role × Experience` middleware, lock `POST /audit/commit` & `/admin/*` behind `PlatformRole`, `GET /auth/me` workspace hydration. | ✅ Completed |
| **M2 — Personal / Freelancer End-to-End** | 3-workspace public landing & sign-in (zero public SecOps), clean Freelancer sidebar & above-the-fold Day-1 dashboard, 2-step onboarding, 1-click Telegram connect (`TelegramSyncCode`), tabbed Settings with MFA/2FA. | ✅ Completed |
| **M3 — Business / Merchant & Teams** | Business profile & receipt branding, multi-wallet tags & analytics, Anchor (SEP-24/31) visibility, Owner/Admin team invitations & experience grants (`/settings/team`). | ⏳ Queued |
| **M4 — Project / Developer & Soroban** | Scoped API Keys CRUD UI (`/developers/api-keys`), Webhooks & DLQ console, Testnet/Mainnet toggle, consolidated API Explorer, `/soroban` inside `AppShell`. | ⏳ Queued |
| **M5 — Internal SecOps & External Integrations** | Persisted `Incident` model + `/internal/incidents` gated by `PlatformRole`, `PlatformAuditLog` viewer, normalized external payment-provider integrations & reconciliation. | ⏳ Queued |
