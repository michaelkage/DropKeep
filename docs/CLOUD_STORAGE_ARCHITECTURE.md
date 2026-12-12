# Cloud storage, accounts and collaboration architecture

Status: provider-neutral contract, configuration safeguards, local account namespaces, a provider-neutral sync engine and a Supabase browser adapter are implemented. The Supabase RLS schema bootstrap has not been applied to a project. The adapter is not yet wired into the workspace UI, and no live remote synchronization has been enabled.

## Product decision

DropKeep remains local-first. IndexedDB is always the working copy and the app must remain usable without a cloud account. Cloud providers are optional sync targets, not replacements for local persistence.

The app will expose one cloud-storage interface with two first-party adapters:

1. **Supabase project** — bring your own Supabase project URL and publishable key. Supabase Auth identifies the user, Postgres stores workspace records, Storage stores attachment blobs, and Realtime delivers change notifications.
2. **Neon database** — bring your own Neon project through a DropKeep API deployment configured with the user's Neon connection string. The connection string stays on the server and is never sent to the browser. The API authenticates requests with a verified user JWT and scopes every query to the authenticated user/workspace. Neon Object Storage can be added for attachments where the project region supports it.

Google Drive remains supported as a separate provider. The app must not silently sync to multiple providers or merge two accounts just because the same email address is used.

## Why the Neon connection is server-side

A Neon Postgres connection string is a database credential. GitHub Pages is a public static host, so putting a connection string, password, Neon API key or privileged database token in a Vite environment variable would publish it to every visitor.

The Neon setup therefore requires a server endpoint (the existing Express API can be deployed separately, or the user can deploy the equivalent Neon Function). The user sets `DATABASE_URL` on that backend. The browser receives only the API origin and a short-lived authenticated session token.

Supabase is different: a publishable/anon key is designed to be used in a browser, provided every exposed table and Storage bucket has correct Row Level Security policies. The service-role/secret key must never be used in the frontend.

## Shared provider contract

`src/lib/cloudStorage.ts` now defines the shared TypeScript contract, normalized workspace/membership and mutation records, sync cursors, attachment operations, health checks, and provider configuration types. It intentionally has no SDK dependency so the workspace store cannot accidentally become coupled to one vendor.

`src/lib/cloudSyncEngine.ts` implements the provider-neutral sync cycle and IndexedDB-backed outbox. Mutations retain stable UUID operation IDs across retries; acknowledged writes are removed, transient failures receive bounded exponential backoff, and permanent rejections remain blocked until explicitly retried. Pull pagination validates workspace identity, record ordering and cursor continuity. A cursor is committed only after the page has been applied locally, so a failed local apply causes a safe replay rather than skipped remote records. Sync state is scoped to the active account profile, and an account switch aborts an in-flight cycle instead of redirecting its writes into another profile.

This engine is a tested foundation, not an enabled product feature yet. No provider adapter or workspace UI calls it, and no remote data is synchronized until those pieces are implemented.

The same module validates Supabase project origins and browser-safe publishable keys, rejects Supabase secret/service-role keys, validates Neon API origins, and strips Local-only notes plus device-specific attachment and embedding references from cloud note payloads. A note with attachments is withheld until the adapter supplies a remote object key for every attachment, preventing a metadata-only sync that would create broken downloads. Immutable history is serialized as separate records. This is a foundation only: it does not connect to a provider or perform remote writes.

The Supabase adapter in `src/lib/supabaseCloudAdapter.ts` currently implements password-based Supabase Auth, refresh-token persistence in the active subject's IndexedDB profile, workspace listing, cursor-paged PostgREST pulls, mutation RPC pushes, private Storage upload/download and Realtime change notifications. It uses the provider's HTTP/WebSocket protocols directly and does not add an SDK dependency. Its adapter tests use mocked protocol responses; they are not a substitute for testing against a real Supabase project.

Supabase sign-in currently supports email/password only. OAuth, magic-link/OTP flows, workspace creation/invites and workspace UI integration remain outstanding. A temporary network failure during session restoration preserves the refresh token rather than silently erasing the user's session.

The Neon adapter must implement the same operations:

- connect / restore session / disconnect
- identify the current provider user
- list and select workspaces available to that user
- pull changed notes, folders, note history and deletion tombstones
- push idempotent note/folder mutations
- upload and download attachment objects
- subscribe to workspace changes
- report provider health and last successful sync

The local workspace remains authoritative while offline. Mutations are persisted locally first, then written to a durable provider outbox. Failed writes remain queued with bounded exponential backoff. A successful provider response must not be shown until the server confirms the write.

## Account and workspace isolation

The local storage layer now supports a local profile that preserves the existing IndexedDB keys and separate provider-subject namespaces (supabase:<subject> / neon:<subject>) for account data. useWorkspaceStore exposes a profile switch that flushes the current workspace, clears in-memory collections, hydrates the destination namespace and coordinates profile changes across open tabs. The current app does not yet expose an account-switching UI or connect a provider session to this API.

The storage model must distinguish:

- **Provider identity** — Supabase Auth user ID or the verified identity used by the Neon API.
- **Workspace identity** — an independent ID, not an email address.
- **Membership** — user ID, workspace ID and role (owner, editor, viewer).
- **Device identity** — a generated ID used for mutation provenance and conflict diagnostics.

Every remote query and storage path must be scoped by workspace membership. RLS or server-side authorization must enforce this; hiding another workspace in the UI is not authorization.

When switching accounts, DropKeep must stop old subscriptions, flush or retain the old account's outbox, clear decrypted/in-memory state, and hydrate the selected account's local partition. It must never show the previous account's notes while the new account is loading. Local-only notes stay in the device partition and are never uploaded.

## Collaboration-ready data model

Do not build collaboration on a single JSON snapshot row. That creates whole-workspace write races and makes presence, note-level conflict resolution and history awkward.

Use normalized records:

- `workspaces`: workspace metadata and owner.
- `workspace_members`: user membership and role.
- `notes`: one row per note, keyed by workspace and note ID, with a JSON payload and server update/version metadata.
- `folders`: one row per folder.
- `note_versions`: immutable history records.
- `workspace_state`: settings and purged-note tombstones.
- attachment objects stored separately under a workspace-scoped object path.

Every mutation carries a stable operation ID and device ID. Upserts are idempotent. Deletes create tombstones rather than immediately erasing rows. Conflict handling remains note-scoped and uses the existing conflict resolver as the starting point; last-write-wins alone is not sufficient for simultaneous edits.

Realtime is a notification/refresh channel, not the source of truth. Clients re-fetch authorized rows after receiving a change event. Presence and typing indicators are separate ephemeral channels and must not be persisted as note content.

## Security requirements

- Never ship Supabase service-role keys, Neon connection strings, Neon API keys or backend secrets in browser code or `VITE_*` variables.
- Supabase: enable RLS on every exposed table; scope policies to workspace membership; grant only the operations the client requires; create a private attachment bucket and enforce workspace path authorization.
- Neon: verify JWT signature, issuer, audience and expiry on every API request; derive user identity from verified claims, never request-body user IDs; use parameterized SQL; scope every query to membership; use a least-privilege database role.
- Keep provider credentials and refresh tokens out of exported workspace backups.
- Encrypt Sacred Vault data before upload. Do not imply that ordinary notes are end-to-end encrypted until a general-purpose E2EE design covers note bodies, metadata, history, attachments, search and key recovery.
- Disconnecting a provider must not delete the remote account's data. Offer a separate, explicit remote-data deletion action with confirmation.

## Implementation order

1. [x] Define the provider-neutral contract and validate browser-safe provider configuration.
2. [x] Add provider-subject local storage namespaces while preserving the existing local profile and its keys; flush and hydrate profile changes safely.
3. [x] Add a Supabase workspace/RLS schema bootstrap, private attachment bucket policies, a validated idempotent mutation RPC and stable cursor pull RPC. Direct browser writes to record/mutation tables are withheld; the server rejects Local-only notes and note attachments without workspace-owned uploaded objects. The SQL has not been applied to a real project.
4. [x] Add the Supabase browser adapter for password Auth, IndexedDB-backed sessions, workspace listing, RPC sync, private Storage and Realtime; add protocol-level unit tests. Real-project integration tests and OAuth/OTP flows remain outstanding.
5. Add the Neon API adapter using the same contract and server-side database credentials. Add JWT verification and server integration tests.
6. Add workspace membership, invites, roles, note-level realtime refresh and presence.
7. Add conflict hardening, provider session lifecycle, recovery and migration between providers.

See [Supabase BYO-project setup](SUPABASE_SETUP.md) for the schema bootstrap and its current limitations. Its public write RPC is SECURITY INVOKER and delegates to a private, auth-checked SECURITY DEFINER routine; private helpers are not intended to be added to the project's exposed Data API schemas.

## GitHub Pages compatibility

The static frontend can connect directly to Supabase using its public project URL and publishable key. Neon requires the separately hosted DropKeep API (or a Neon Function) because the browser must never receive the database connection string. Both providers remain optional; no provider secrets belong in the Pages build.

## Explicit non-goals for the first cloud-sync release

- No automatic account linking by email.
- No cloud sync of Local-only notes.
- No claim that sync itself provides E2EE.
- No destructive account switching or silent remote wipe.
- No attachment metadata without a corresponding remote blob; attachment sync must be atomic with metadata or remain clearly pending.
