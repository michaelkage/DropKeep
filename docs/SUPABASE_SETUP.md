# Supabase BYO-project setup

DropKeep includes a browser-side Supabase adapter and a database schema bootstrap. The SQL is **not applied to any Supabase project**, and provider sync is not yet exposed through the app's account/workspace UI.

## What the schema creates

- `dropkeep_workspaces` and `dropkeep_workspace_members` for workspace ownership and membership.
- `dropkeep_records` for normalized note, folder, immutable history and tombstone records.
- `dropkeep_mutations` for idempotent outbox operation IDs.
- `dropkeep_attachments` for workspace-scoped attachment metadata.
- A private `dropkeep-attachments` Storage bucket. Object paths are `<workspace UUID>/<attachment ID>`.
- `dropkeep_apply_mutations(workspace_id, mutations)`, an authenticated, transaction-scoped RPC that applies up to 100 mutations and returns accepted operation IDs.
- `dropkeep_pull_changes(workspace_id, cursor_updated_at, cursor_record_key, page_size)`, an RLS-scoped, stable cursor pagination RPC.
- Realtime publication for `dropkeep_records` so clients can react to changes and then re-fetch through RLS.

All exposed tables have RLS enabled. Project-wide default table grants are cleared for these tables before applying the explicit least-privilege grants. Workspace membership is checked in policy helpers. The mutation RPC rejects Local-only notes and refuses note attachment references unless the corresponding object metadata exists in the same workspace. Viewers can read; owners and editors can write. The schema deliberately does not grant direct membership mutation or workspace deletion.

Privileged authorization helpers live in the non-exposed `private` schema, have pinned search paths, check `auth.uid()`, and are not callable through the public Data API. The public mutation RPC is SECURITY INVOKER; it delegates writes to a private SECURITY DEFINER routine that verifies the authenticated user and editor membership. Direct record and mutation-log writes are not granted to browser clients. Attachment metadata writes are allowed only after the matching object exists in the private bucket.

## Apply it to your own Supabase project

1. Create or select a Supabase project.
2. Enable Supabase Auth and configure email/password sign-in.
3. Open **SQL Editor** in that project.
4. Copy and run the complete contents of [the bootstrap SQL](../supabase/schema/dropkeep_cloud_schema.sql).
5. Confirm the tables exist and RLS is enabled. Review the project's Security Advisor before connecting an app.
6. Copy the project URL and publishable key. Use only the publishable key in the browser. Never paste a `service_role` or `sb_secret_` key into DropKeep.

If you manage the project with Supabase CLI, create a timestamped migration with `supabase migration new dropkeep_cloud_schema` and place the bootstrap SQL into the generated migration file. The repository keeps the SQL as a schema bootstrap until the CLI-generated migration is added.

## Implemented adapter foundation

`src/lib/supabaseCloudAdapter.ts` implements the provider contract using Supabase's Auth, PostgREST, Storage and Realtime protocols without adding a Supabase SDK dependency. It currently supports:

- Email/password sign-in and refresh-token session restoration.
- Refresh-token persistence in IndexedDB under the immutable Supabase subject profile.
- Workspace listing based on the authenticated user's membership.
- Stable cursor-paged record pulls and idempotent mutation RPC pushes.
- Private attachment upload/download with workspace-scoped object keys.
- Realtime change notifications; clients must still pull authorized records through RLS.
- Provider health checks and explicit disconnect.

The adapter rejects secret/service-role keys. Refresh-token rotation is serialized, and a transient restoration failure does not erase the stored refresh token. Protocol-level tests use mocked HTTP responses and do not replace a live-project integration test.

## Current limits

- The adapter and sync engine are implemented and tested independently, but the app does not yet expose provider sign-in, account switching, workspace selection or a user-facing sync lifecycle.
- The Supabase schema has not been applied to or verified against a real project.
- OAuth, magic-link/OTP flows, workspace creation/invites and membership management are not implemented.
- The app-level attachment transfer pipeline is not yet wired to the adapter.
- No remote schema has been integration-tested against a real Supabase project.
- Disconnecting a provider clears the local provider session; it does not delete remote workspace data.

Do not add Supabase credentials to `VITE_*` variables other than the project URL and publishable key. A publishable key is public by design; authorization depends on Auth, grants and RLS.
