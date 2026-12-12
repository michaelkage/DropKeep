import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const schema = readFileSync(
  new URL('../supabase/schema/dropkeep_cloud_schema.sql', import.meta.url),
  'utf8'
);

describe('Supabase BYO-project schema safeguards', () => {
  it('enables RLS on every workspace data table', () => {
    for (const table of [
      'dropkeep_workspaces',
      'dropkeep_workspace_members',
      'dropkeep_records',
      'dropkeep_mutations',
      'dropkeep_attachments',
    ]) {
      expect(schema).toContain(`alter table public.${table} enable row level security;`);
      expect(schema).toContain(`revoke all on public.${table} from anon, public;`);
    }
  });

  it('keeps SECURITY DEFINER helpers in the non-exposed private schema', () => {
    const functionHeaders = [
      ...schema.matchAll(
        /create or replace function ([\w.]+)\([\s\S]*?\nsecurity (definer|invoker)\n[\s\S]*?as \$dropkeep\$/gi
      ),
    ];

    const privilegedFunctions = functionHeaders
      .filter((match) => match[2].toLowerCase() === 'definer')
      .map((match) => match[1]);

    expect(privilegedFunctions.length).toBeGreaterThan(0);
    expect(privilegedFunctions.every((name) => name.startsWith('private.'))).toBe(true);
    expect(schema).toContain('revoke all on function private.dropkeep_add_workspace_owner() from public, anon;');
    expect(schema).toContain('revoke all on schema private from public, anon;');
  });

  it('exposes only an invoker-secured mutation RPC to authenticated users', () => {
    expect(schema).toMatch(
      /create or replace function public\.dropkeep_apply_mutations\([\s\S]*?\nsecurity invoker\n/i
    );
    expect(schema).toContain(
      'grant execute on function public.dropkeep_apply_mutations(uuid, jsonb) to authenticated;'
    );
    expect(schema).toContain('create or replace function private.dropkeep_apply_mutations_internal(');
    expect(schema).toContain('grant select on public.dropkeep_records to authenticated;');
    expect(schema).not.toContain('grant select, insert, update on public.dropkeep_records to authenticated;');
    expect(schema).not.toContain('grant insert on public.dropkeep_mutations to authenticated;');
    expect(schema).toContain("raise exception 'authentication required'");
    expect(schema).toContain('private.dropkeep_uploaded_attachment_exists(uuid, text) to authenticated;');
    expect(schema).toContain('create or replace function public.dropkeep_pull_changes(');
    expect(schema).toContain(
      'grant execute on function public.dropkeep_pull_changes(uuid, timestamptz, text, integer) to authenticated;'
    );
    expect(schema).toContain('primary key (workspace_id, operation_id)');
    expect(schema).toContain('on conflict (workspace_id, operation_id) do nothing');
    expect(schema).toContain('get diagnostics inserted_rows = row_count;');
    expect(schema).toContain("(r.record_kind, r.record_id) > (");
    expect(schema).toContain("date_trunc('milliseconds', clock_timestamp())");
    expect(schema).toContain('Local-only notes cannot be written to cloud storage');
    expect(schema).toContain('note attachments must reference uploaded objects in this workspace');
    expect(schema).toContain("or attachment ? 'driveFileId'");
  });

  it('scopes private attachment objects and supports upsert policies', () => {
    expect(schema).toContain("values ('dropkeep-attachments', 'dropkeep-attachments', false)");
    expect(schema).toContain('private.dropkeep_storage_can_read(name)');
    expect(schema).toContain('private.dropkeep_storage_can_write(name)');
    expect(schema).toContain('for select to authenticated');
    expect(schema).toContain('for insert to authenticated');
    expect(schema).toContain('for update to authenticated');
    expect(schema).toContain('for delete to authenticated');
    expect(schema).toContain('dropkeep_attachments_update');
    expect(schema).toContain('dropkeep_prevent_attachment_identity_change');
    expect(schema).toContain('private.dropkeep_uploaded_attachment_exists(workspace_id, object_key)');
  });

  it('prevents clients from moving records between workspaces', () => {
    expect(schema).toContain('dropkeep_record_identity_immutable');
    expect(schema).toContain('dropkeep_workspace_identity_immutable');
    expect(schema).toContain('workspace identity and owner are immutable');
    expect(schema).toContain('cloud record identity is immutable');
  });
});
