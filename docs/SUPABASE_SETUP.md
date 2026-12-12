# Supabase BYO-project setup

This is the first database bootstrap for DropKeep's optional Supabase provider. It is **not applied to any Supabase project** and does not enable cloud sync by itself.

## What the schema creates

- dropkeep_workspaces and dropkeep_workspace_members for workspace ownership and membership.
- dropkeep_records for normalized note, folder, immutable history and tombstone records.
- dropkeep_mutations for idempotent outbox operation IDs.
- dropkeep_attachments for workspace-scoped attachment metadata.
- A private dropkeep-attachments Storage bucket. Object paths are <workspace UUID>/<attachment ID>.
- dropkeep_apply_mutations(workspace_id, mutations), an authenticated, transaction-scoped RPC that applies up to 100 mutations and returns accepted operation IDs.
- dropkeep_pull_changes(workspace_id, cursor_updated_at, cursor_record_key, page_size), an RLS-scoped, stable cursor pagination RPC.
- Realtime publication for dropkeep_records so clients can react to changes and then re-fetch through RLS.

All exposed tables have RLS enabled. Project-wide default table grants are cleared for these tables before applying the explicit least-privilege grants. Workspace membership is checked in policy helpers. The mutation RPC also rejects Local-only notes and refuses note attachment references unless the corresponding object metadata exists in the same workspace. Viewers can read; owners and editors can write. The schema deliberately does not grant direct membership mutation or workspace deletion yet.

Privileged authorization helpers live in the non-exposed private schema, have pinned search paths, check auth.uid(), and are not callable through the public Data API. The public mutation RPC is SECURITY INVOKER; it delegates writes to a private SECURITY DEFINER routine that verifies the authenticated user and editor membership. Direct record and mutation-log writes are not granted to browser clients. Attachment metadata writes are allowed only after the matching object exists in the private bucket.

## Apply it to your own Supabase project

1. Create or select a Supabase project.
2. Enable Supabase Auth and configure at least one sign-in method.
3. Open **SQL Editor** in that project.
4. Copy and run the complete contents of [the bootstrap SQL](../supabase/schema/dropkeep_cloud_schema.sql).
5. Confirm the tables exist and RLS is enabled. Review the project's Security Advisor before connecting an app.
6. Copy the project URL and publishable key. Use only the publishable key in the browser. Never paste a service_role or sb_secret_ key into DropKeep.

If you manage the project with Supabase CLI, create a timestamped migration with the command supabase migration new dropkeep_cloud_schema and place the bootstrap SQL into the generated migration file. The repository keeps the SQL as a schema bootstrap until the CLI-generated migration is added.

## Current limits

This schema is a backend foundation, not a working provider integration:

- DropKeep does not yet connect to Supabase Auth or restore a Supabase session.
- No client adapter calls the tables or mutation RPC yet.
- No invite flow or membership-management RPC exists.
- Attachment upload/download is not wired into the app.
- Workspace deletion and direct membership changes are intentionally not granted.
- No remote schema was applied or tested against a real project in this change.

Do not add Supabase credentials to VITE_* variables other than the project URL and publishable key. A publishable key is public by design; authorization depends on Auth, grants and RLS.
