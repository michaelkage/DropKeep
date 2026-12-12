-- DropKeep cloud workspace schema for a user's own Supabase project.
-- Apply through the Supabase SQL editor or Supabase CLI migrations.
-- The browser must use only the project's publishable key; never service_role.

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

create table if not exists public.dropkeep_workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(trim(name)) between 1 and 120),
  owner_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.dropkeep_workspace_members (
  workspace_id uuid not null references public.dropkeep_workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'editor', 'viewer')),
  joined_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create table if not exists public.dropkeep_records (
  workspace_id uuid not null references public.dropkeep_workspaces(id) on delete cascade,
  record_kind text not null check (record_kind in ('note', 'folder', 'note-version', 'tombstone')),
  record_id text not null check (char_length(record_id) between 1 and 512),
  payload jsonb not null default '{}'::jsonb,
  version bigint not null default 1 check (version > 0),
  updated_at timestamptz not null default date_trunc('milliseconds', now()),
  deleted_at timestamptz,
  created_by uuid not null default auth.uid() references auth.users(id),
  updated_by uuid not null default auth.uid() references auth.users(id),
  primary key (workspace_id, record_kind, record_id)
);

create index if not exists dropkeep_records_sync_cursor_idx
  on public.dropkeep_records (workspace_id, updated_at, record_kind, record_id);

create table if not exists public.dropkeep_mutations (
  workspace_id uuid not null references public.dropkeep_workspaces(id) on delete cascade,
  operation_id uuid not null,
  device_id text not null check (char_length(device_id) between 1 and 160),
  entity_kind text not null check (entity_kind in ('note', 'folder', 'note-version', 'tombstone')),
  entity_id text not null check (char_length(entity_id) between 1 and 256),
  operation text not null check (operation in ('upsert', 'delete')),
  accepted_at timestamptz not null default now(),
  primary key (workspace_id, operation_id)
);

create table if not exists public.dropkeep_attachments (
  workspace_id uuid not null references public.dropkeep_workspaces(id) on delete cascade,
  attachment_id text not null check (char_length(attachment_id) between 1 and 256),
  object_key text not null,
  content_type text not null check (char_length(content_type) between 1 and 255),
  size_bytes bigint not null check (size_bytes >= 0),
  etag text,
  uploaded_by uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (workspace_id, attachment_id),
  unique (workspace_id, object_key),
  check (object_key = workspace_id::text || '/' || attachment_id)
);

create index if not exists dropkeep_mutations_workspace_accepted_idx
  on public.dropkeep_mutations (workspace_id, accepted_at);

-- These SECURITY DEFINER helpers read membership without exposing the membership
-- table or creating recursive RLS policies. search_path is pinned deliberately.
create or replace function private.dropkeep_is_workspace_member(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
  select auth.uid() is not null and exists (
    select 1
    from public.dropkeep_workspace_members m
    where m.workspace_id = target_workspace_id
      and m.user_id = auth.uid()
  );
$dropkeep$;

create or replace function private.dropkeep_can_edit_workspace(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
  select auth.uid() is not null and exists (
    select 1
    from public.dropkeep_workspace_members m
    where m.workspace_id = target_workspace_id
      and m.user_id = auth.uid()
      and m.role in ('owner', 'editor')
  );
$dropkeep$;

create or replace function private.dropkeep_is_workspace_owner(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
  select auth.uid() is not null and exists (
    select 1
    from public.dropkeep_workspace_members m
    where m.workspace_id = target_workspace_id
      and m.user_id = auth.uid()
      and m.role = 'owner'
  );
$dropkeep$;

create or replace function private.dropkeep_add_workspace_owner()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
begin
  if auth.uid() is null or auth.uid() <> new.owner_id then
    raise exception 'workspace owner must match the authenticated user' using errcode = '42501';
  end if;
  insert into public.dropkeep_workspace_members (workspace_id, user_id, role)
  values (new.id, new.owner_id, 'owner')
  on conflict (workspace_id, user_id) do nothing;
  return new;
end;
$dropkeep$;

drop trigger if exists dropkeep_workspace_owner_membership on public.dropkeep_workspaces;
create trigger dropkeep_workspace_owner_membership
after insert on public.dropkeep_workspaces
for each row execute function private.dropkeep_add_workspace_owner();

create or replace function private.dropkeep_prevent_workspace_identity_change()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $dropkeep$
begin
  if new.id <> old.id or new.owner_id <> old.owner_id then
    raise exception 'workspace identity and owner are immutable' using errcode = '22023';
  end if;
  return new;
end;
$dropkeep$;

drop trigger if exists dropkeep_workspace_identity_immutable on public.dropkeep_workspaces;
create trigger dropkeep_workspace_identity_immutable
before update on public.dropkeep_workspaces
for each row execute function private.dropkeep_prevent_workspace_identity_change();

-- Record identity is immutable; a row cannot be moved between workspaces by UPDATE.
create or replace function private.dropkeep_prevent_record_identity_change()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $dropkeep$
begin
  if new.workspace_id <> old.workspace_id
    or new.record_kind <> old.record_kind
    or new.record_id <> old.record_id
  then
    raise exception 'cloud record identity is immutable' using errcode = '22023';
  end if;
  return new;
end;
$dropkeep$;

drop trigger if exists dropkeep_record_identity_immutable on public.dropkeep_records;
create trigger dropkeep_record_identity_immutable
before update on public.dropkeep_records
for each row execute function private.dropkeep_prevent_record_identity_change();

create or replace function private.dropkeep_normalize_record_timestamps()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $dropkeep$
begin
  new.updated_at := date_trunc('milliseconds', new.updated_at);
  if new.deleted_at is not null then
    new.deleted_at := date_trunc('milliseconds', new.deleted_at);
  end if;
  return new;
end;
$dropkeep$;

drop trigger if exists dropkeep_record_timestamps_normalized on public.dropkeep_records;
create trigger dropkeep_record_timestamps_normalized
before insert or update on public.dropkeep_records
for each row execute function private.dropkeep_normalize_record_timestamps();

create or replace function private.dropkeep_prevent_attachment_identity_change()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $dropkeep$
begin
  if new.workspace_id <> old.workspace_id
    or new.attachment_id <> old.attachment_id
    or new.object_key <> old.object_key
  then
    raise exception 'attachment identity is immutable' using errcode = '22023';
  end if;
  return new;
end;
$dropkeep$;

drop trigger if exists dropkeep_attachment_identity_immutable on public.dropkeep_attachments;
create trigger dropkeep_attachment_identity_immutable
before update on public.dropkeep_attachments
for each row execute function private.dropkeep_prevent_attachment_identity_change();

-- A storage object path is <workspace UUID>/<attachment ID>.
create or replace function private.dropkeep_storage_can_read(object_name text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
  select auth.uid() is not null and exists (
    select 1
    from public.dropkeep_workspace_members m
    where m.workspace_id::text = split_part(object_name, '/', 1)
      and m.user_id = auth.uid()
  );
$dropkeep$;

create or replace function private.dropkeep_storage_can_write(object_name text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
  select auth.uid() is not null and exists (
    select 1
    from public.dropkeep_workspace_members m
    where m.workspace_id::text = split_part(object_name, '/', 1)
      and m.user_id = auth.uid()
      and m.role in ('owner', 'editor')
  );
$dropkeep$;

create or replace function private.dropkeep_uploaded_attachment_exists(
  target_workspace_id uuid,
  target_object_key text
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
  select auth.uid() is not null
    and private.dropkeep_can_edit_workspace(target_workspace_id)
    and exists (
      select 1
      from storage.objects o
      where o.bucket_id = 'dropkeep-attachments'
        and o.name = target_object_key
        and split_part(o.name, '/', 1) = target_workspace_id::text
    );
$dropkeep$;

alter table public.dropkeep_workspaces enable row level security;
alter table public.dropkeep_workspace_members enable row level security;
alter table public.dropkeep_records enable row level security;
alter table public.dropkeep_mutations enable row level security;
alter table public.dropkeep_attachments enable row level security;

drop policy if exists dropkeep_workspaces_select on public.dropkeep_workspaces;
create policy dropkeep_workspaces_select
  on public.dropkeep_workspaces for select to authenticated
  using (private.dropkeep_is_workspace_member(id));

drop policy if exists dropkeep_workspaces_insert on public.dropkeep_workspaces;
create policy dropkeep_workspaces_insert
  on public.dropkeep_workspaces for insert to authenticated
  with check (owner_id = auth.uid());

drop policy if exists dropkeep_workspaces_update on public.dropkeep_workspaces;
create policy dropkeep_workspaces_update
  on public.dropkeep_workspaces for update to authenticated
  using (private.dropkeep_is_workspace_owner(id))
  with check (owner_id = auth.uid());

drop policy if exists dropkeep_members_select on public.dropkeep_workspace_members;
create policy dropkeep_members_select
  on public.dropkeep_workspace_members for select to authenticated
  using (
    user_id = auth.uid()
    or private.dropkeep_is_workspace_member(workspace_id)
  );

drop policy if exists dropkeep_records_select on public.dropkeep_records;
create policy dropkeep_records_select
  on public.dropkeep_records for select to authenticated
  using (private.dropkeep_is_workspace_member(workspace_id));

drop policy if exists dropkeep_records_insert on public.dropkeep_records;
create policy dropkeep_records_insert
  on public.dropkeep_records for insert to authenticated
  with check (private.dropkeep_can_edit_workspace(workspace_id));

drop policy if exists dropkeep_records_update on public.dropkeep_records;
create policy dropkeep_records_update
  on public.dropkeep_records for update to authenticated
  using (private.dropkeep_can_edit_workspace(workspace_id))
  with check (private.dropkeep_can_edit_workspace(workspace_id));

drop policy if exists dropkeep_mutations_insert on public.dropkeep_mutations;
create policy dropkeep_mutations_insert
  on public.dropkeep_mutations for insert to authenticated
  with check (private.dropkeep_can_edit_workspace(workspace_id));

drop policy if exists dropkeep_attachments_select on public.dropkeep_attachments;
create policy dropkeep_attachments_select
  on public.dropkeep_attachments for select to authenticated
  using (private.dropkeep_is_workspace_member(workspace_id));

drop policy if exists dropkeep_attachments_insert on public.dropkeep_attachments;
create policy dropkeep_attachments_insert
  on public.dropkeep_attachments for insert to authenticated
  with check (private.dropkeep_uploaded_attachment_exists(workspace_id, object_key));

drop policy if exists dropkeep_attachments_update on public.dropkeep_attachments;
create policy dropkeep_attachments_update
  on public.dropkeep_attachments for update to authenticated
  using (private.dropkeep_can_edit_workspace(workspace_id))
  with check (
    private.dropkeep_can_edit_workspace(workspace_id)
    and exists (
      select 1
      from storage.objects o
      where o.bucket_id = 'dropkeep-attachments'
        and o.name = object_key
    )
  );

drop policy if exists dropkeep_attachments_delete on public.dropkeep_attachments;
create policy dropkeep_attachments_delete
  on public.dropkeep_attachments for delete to authenticated
  using (private.dropkeep_can_edit_workspace(workspace_id));

-- Apply each outbox batch in one transaction. The operation ID makes retries safe.
create or replace function private.dropkeep_apply_mutations_internal(
  target_workspace_id uuid,
  mutations jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
set row_security = off
as $dropkeep$
declare
  item jsonb;
  item_workspace_id uuid;
  operation_id_value uuid;
  device_id_value text;
  entity_kind_value text;
  entity_id_value text;
  operation_value text;
  inserted_rows integer;
  accepted_ids jsonb := '[]'::jsonb;
  mutation_time timestamptz;
  record_deleted_at timestamptz;
begin
  if jsonb_typeof(mutations) <> 'array' then
    raise exception 'mutations must be a JSON array' using errcode = '22023';
  end if;
  if jsonb_array_length(mutations) > 100 then
    raise exception 'mutation batch exceeds 100 items' using errcode = '22023';
  end if;
  if auth.uid() is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if not private.dropkeep_can_edit_workspace(target_workspace_id) then
    raise exception 'workspace write access denied' using errcode = '42501';
  end if;

  for item in select value from jsonb_array_elements(mutations)
  loop
    item_workspace_id := (item->>'workspaceId')::uuid;
    if item_workspace_id is null or item_workspace_id <> target_workspace_id then
      raise exception 'mutation workspace does not match request workspace' using errcode = '22023';
    end if;

    operation_id_value := (item->>'operationId')::uuid;
    if operation_id_value is null then
      raise exception 'invalid operation ID' using errcode = '22023';
    end if;
    device_id_value := item->>'deviceId';
    entity_kind_value := item->>'entityKind';
    entity_id_value := item->>'entityId';
    operation_value := item->>'operation';

    if device_id_value is null or char_length(device_id_value) not between 1 and 160 then
      raise exception 'invalid device ID' using errcode = '22023';
    end if;
    if entity_kind_value is null or entity_kind_value not in ('note', 'folder', 'note-version', 'tombstone') then
      raise exception 'invalid entity kind' using errcode = '22023';
    end if;
    if entity_id_value is null or char_length(entity_id_value) not between 1 and 256 then
      raise exception 'invalid entity ID' using errcode = '22023';
    end if;
    if operation_value is null or operation_value not in ('upsert', 'delete') then
      raise exception 'invalid mutation operation' using errcode = '22023';
    end if;
    if operation_value = 'upsert' and (not (item ? 'payload') or item->'payload' = 'null'::jsonb) then
      raise exception 'upsert mutation requires a JSON payload' using errcode = '22023';
    end if;
    if operation_value = 'upsert' and jsonb_typeof(item->'payload') <> 'object' then
      raise exception 'upsert payload must be a JSON object' using errcode = '22023';
    end if;
    if operation_value = 'upsert' and entity_kind_value = 'note' then
      if item->'payload'->'isLocalOnly' = 'true'::jsonb then
        raise exception 'Local-only notes cannot be written to cloud storage' using errcode = '42501';
      end if;
      if item->'payload' ? 'attachments' and jsonb_typeof(item->'payload'->'attachments') <> 'array' then
        raise exception 'note attachments must be a JSON array' using errcode = '22023';
      end if;
      if jsonb_typeof(item->'payload'->'attachments') = 'array' and exists (
        select 1
        from jsonb_array_elements(item->'payload'->'attachments') attachment
        where attachment ? 'localBlobKey'
          or attachment ? 'driveFileId'
          or nullif(attachment->>'objectKey', '') is null
          or not exists (
            select 1
            from public.dropkeep_attachments a
            where a.workspace_id = target_workspace_id
              and a.object_key = attachment->>'objectKey'
          )
      ) then
        raise exception 'note attachments must reference uploaded objects in this workspace' using errcode = '22023';
      end if;
    end if;

    inserted_rows := 0;
    insert into public.dropkeep_mutations (
      workspace_id, operation_id, device_id, entity_kind, entity_id, operation
    )
    values (
      target_workspace_id, operation_id_value, device_id_value,
      entity_kind_value, entity_id_value, operation_value
    )
    on conflict (workspace_id, operation_id) do nothing;

    get diagnostics inserted_rows = row_count;
    if inserted_rows = 0 then
      accepted_ids := accepted_ids || jsonb_build_array(operation_id_value::text);
      continue;
    end if;

    mutation_time := date_trunc('milliseconds', clock_timestamp());
    record_deleted_at := null;
    if jsonb_typeof(item->'payload'->'deletedAt') = 'number' then
      record_deleted_at := to_timestamp((item->'payload'->>'deletedAt')::double precision / 1000.0);
    end if;

    if operation_value = 'delete' then
      insert into public.dropkeep_records (
        workspace_id, record_kind, record_id, payload, version,
        updated_at, deleted_at, created_by, updated_by
      )
      values (
        target_workspace_id,
        'tombstone',
        entity_kind_value || ':' || entity_id_value,
        jsonb_build_object(
          'entityKind', entity_kind_value,
          'entityId', entity_id_value,
          'operationId', operation_id_value,
          'deletedAt', floor(extract(epoch from mutation_time) * 1000)::bigint
        ),
        1, mutation_time, mutation_time, auth.uid(), auth.uid()
      )
      on conflict (workspace_id, record_kind, record_id)
      do update set
        payload = excluded.payload,
        version = dropkeep_records.version + 1,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at,
        updated_by = auth.uid();
    elsif entity_kind_value = 'note-version' then
      insert into public.dropkeep_records (
        workspace_id, record_kind, record_id, payload, version,
        updated_at, created_by, updated_by
      )
      values (
        target_workspace_id, entity_kind_value, entity_id_value,
        item->'payload', 1, mutation_time, auth.uid(), auth.uid()
      )
      on conflict (workspace_id, record_kind, record_id) do nothing;
    else
      insert into public.dropkeep_records (
        workspace_id, record_kind, record_id, payload, version,
        updated_at, deleted_at, created_by, updated_by
      )
      values (
        target_workspace_id, entity_kind_value, entity_id_value,
        item->'payload', 1, mutation_time, record_deleted_at, auth.uid(), auth.uid()
      )
      on conflict (workspace_id, record_kind, record_id)
      do update set
        payload = excluded.payload,
        version = dropkeep_records.version + 1,
        updated_at = excluded.updated_at,
        deleted_at = excluded.deleted_at,
        updated_by = auth.uid();
    end if;

    accepted_ids := accepted_ids || jsonb_build_array(operation_id_value::text);
  end loop;

  return jsonb_build_object(
    'acceptedOperationIds', accepted_ids,
    'rejected', '[]'::jsonb,
    'serverTime', floor(extract(epoch from clock_timestamp()) * 1000)::bigint
  );
end;
$dropkeep$;

create or replace function public.dropkeep_apply_mutations(
  target_workspace_id uuid,
  mutations jsonb
)
returns jsonb
language sql
security invoker
set search_path = public, pg_temp
as $dropkeep$
  select private.dropkeep_apply_mutations_internal(target_workspace_id, mutations);
$dropkeep$;

-- Stable cursor pagination for workspace sync. The composite record key avoids
-- skipping rows when timestamps are equal and note/folder IDs overlap.
create or replace function public.dropkeep_pull_changes(
  target_workspace_id uuid,
  cursor_updated_at timestamptz default null,
  cursor_record_key text default null,
  page_size integer default 250
)
returns table (
  record_kind text,
  record_id text,
  payload jsonb,
  version bigint,
  updated_at timestamptz,
  deleted_at timestamptz
)
language sql
stable
security invoker
set search_path = public, pg_temp
as $dropkeep$
  select
    r.record_kind,
    r.record_id,
    r.payload,
    r.version,
    r.updated_at,
    r.deleted_at
  from public.dropkeep_records r
  where r.workspace_id = target_workspace_id
    and private.dropkeep_is_workspace_member(target_workspace_id)
    and (
      cursor_updated_at is null
      or r.updated_at > cursor_updated_at
      or (
        r.updated_at = cursor_updated_at
        and (r.record_kind, r.record_id) > (
          split_part(coalesce(cursor_record_key, ''), ':', 1),
          substring(coalesce(cursor_record_key, '') from position(':' in coalesce(cursor_record_key, '')) + 1)
        )
      )
    )
  order by r.updated_at, r.record_kind, r.record_id
  limit least(greatest(coalesce(page_size, 250), 1), 501);
$dropkeep$;

-- Explicit grants are required for the PostgREST Data API. No anonymous access.
revoke all on public.dropkeep_workspaces from anon, public;
revoke all on public.dropkeep_workspace_members from anon, public;
revoke all on public.dropkeep_records from anon, public;
revoke all on public.dropkeep_mutations from anon, public;
revoke all on public.dropkeep_attachments from anon, public;

-- Clear any project-wide default grants before applying this schema's least-privilege set.
revoke all on public.dropkeep_workspaces from authenticated;
revoke all on public.dropkeep_workspace_members from authenticated;
revoke all on public.dropkeep_records from authenticated;
revoke all on public.dropkeep_mutations from authenticated;
revoke all on public.dropkeep_attachments from authenticated;

grant select, insert, update on public.dropkeep_workspaces to authenticated;
grant select on public.dropkeep_workspace_members to authenticated;
grant select on public.dropkeep_records to authenticated;
grant select, insert, update, delete on public.dropkeep_attachments to authenticated;

revoke all on function private.dropkeep_is_workspace_member(uuid) from public, anon;
revoke all on function private.dropkeep_can_edit_workspace(uuid) from public, anon;
revoke all on function private.dropkeep_is_workspace_owner(uuid) from public, anon;
revoke all on function private.dropkeep_storage_can_read(text) from public, anon;
revoke all on function private.dropkeep_storage_can_write(text) from public, anon;
revoke all on function private.dropkeep_uploaded_attachment_exists(uuid, text) from public, anon;
revoke all on function private.dropkeep_add_workspace_owner() from public, anon;
revoke all on function private.dropkeep_prevent_record_identity_change() from public, anon;
revoke all on function private.dropkeep_prevent_workspace_identity_change() from public, anon;
revoke all on function private.dropkeep_prevent_attachment_identity_change() from public, anon;
revoke all on function private.dropkeep_normalize_record_timestamps() from public, anon;
revoke all on function public.dropkeep_apply_mutations(uuid, jsonb) from public, anon;
revoke all on function private.dropkeep_apply_mutations_internal(uuid, jsonb) from public, anon;
revoke all on function public.dropkeep_pull_changes(uuid, timestamptz, text, integer) from public, anon;
grant execute on function private.dropkeep_is_workspace_member(uuid) to authenticated;
grant execute on function private.dropkeep_can_edit_workspace(uuid) to authenticated;
grant execute on function private.dropkeep_is_workspace_owner(uuid) to authenticated;
grant execute on function private.dropkeep_storage_can_read(text) to authenticated;
grant execute on function private.dropkeep_storage_can_write(text) to authenticated;
grant execute on function private.dropkeep_uploaded_attachment_exists(uuid, text) to authenticated;
grant execute on function public.dropkeep_apply_mutations(uuid, jsonb) to authenticated;
grant execute on function private.dropkeep_apply_mutations_internal(uuid, jsonb) to authenticated;
grant execute on function public.dropkeep_pull_changes(uuid, timestamptz, text, integer) to authenticated;

-- Private object storage; every object key starts with its workspace UUID.
insert into storage.buckets (id, name, public)
values ('dropkeep-attachments', 'dropkeep-attachments', false)
on conflict (id) do update set public = false;

drop policy if exists dropkeep_attachment_objects_read on storage.objects;
create policy dropkeep_attachment_objects_read
  on storage.objects for select to authenticated
  using (
    bucket_id = 'dropkeep-attachments'
    and private.dropkeep_storage_can_read(name)
  );

drop policy if exists dropkeep_attachment_objects_insert on storage.objects;
create policy dropkeep_attachment_objects_insert
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'dropkeep-attachments'
    and private.dropkeep_storage_can_write(name)
  );

drop policy if exists dropkeep_attachment_objects_update on storage.objects;
create policy dropkeep_attachment_objects_update
  on storage.objects for update to authenticated
  using (
    bucket_id = 'dropkeep-attachments'
    and private.dropkeep_storage_can_write(name)
  )
  with check (
    bucket_id = 'dropkeep-attachments'
    and private.dropkeep_storage_can_write(name)
  );

drop policy if exists dropkeep_attachment_objects_delete on storage.objects;
create policy dropkeep_attachment_objects_delete
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'dropkeep-attachments'
    and private.dropkeep_storage_can_write(name)
  );

-- Realtime is only a change notification. Clients still re-fetch through RLS.
alter table public.dropkeep_records replica identity full;

do $dropkeep$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = 'dropkeep_records'
    )
  then
    alter publication supabase_realtime add table public.dropkeep_records;
  end if;
end;
$dropkeep$;
