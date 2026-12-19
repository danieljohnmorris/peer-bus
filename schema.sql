-- peer-bus: cross-machine session registry + message log (Postgres / Neon backend).
-- Apply with:
--   psql "$PEER_BUS_URL" -f schema.sql
--   (or)  peer-bus migrate

create schema if not exists bus;

create table if not exists bus.sessions (
  id          text primary key,
  name        text not null,
  host        text not null,
  agent       text,
  cwd         text,
  model       text,
  label       text,
  activity    text,
  status      text not null default 'idle',
  pid         integer,
  version     text,
  started_at  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  meta        jsonb not null default '{}'::jsonb
);

do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'bus' and table_name = 'sessions' and column_name = 'agent'
  ) then
    alter table bus.sessions add column agent text;
  end if;
end $$;

create index if not exists sessions_seen_idx on bus.sessions (last_seen desc);
create index if not exists sessions_name_idx on bus.sessions (lower(name));

create table if not exists bus.messages (
  id         bigserial primary key,
  ts         timestamptz not null default now(),
  from_id    text not null,
  from_name  text not null,
  to_id      text,
  kind       text not null,
  text       text not null,
  reply_to   bigint references bus.messages (id) on delete set null,
  channel    text,
  thread_id  bigint,
  labels     jsonb not null default '{}'::jsonb,
  meta       jsonb not null default '{}'::jsonb
);

do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'bus' and table_name = 'messages' and column_name = 'channel'
  ) then
    alter table bus.messages add column channel text;
  end if;
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'bus' and table_name = 'messages' and column_name = 'thread_id'
  ) then
    alter table bus.messages add column thread_id bigint;
  end if;
  if not exists (
    select 1 from information_schema.columns
     where table_schema = 'bus' and table_name = 'messages' and column_name = 'labels'
  ) then
    alter table bus.messages add column labels jsonb not null default '{}'::jsonb;
  end if;
end $$;

create index if not exists messages_to_idx on bus.messages (to_id, id);
create index if not exists messages_ts_idx on bus.messages (ts desc);
create index if not exists messages_channel_idx on bus.messages (channel, id);
create index if not exists messages_thread_idx on bus.messages (thread_id, id);

create table if not exists bus.cursors (
  reader     text not null,
  session_id text not null,
  last_id    bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (reader, session_id)
);

create table if not exists bus.tasks (
  id              bigserial primary key,
  ts              timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  title           text not null,
  body            text not null default '',
  channel         text,
  labels          jsonb not null default '{}'::jsonb,
  status          text not null default 'open',
  created_by_id   text not null,
  created_by_name text not null,
  claimed_by_id   text,
  claimed_by_name text,
  lease_expires_at timestamptz,
  epoch           integer not null default 0,
  needs           jsonb not null default '[]'::jsonb,
  result          text,
  meta            jsonb not null default '{}'::jsonb
);

create index if not exists tasks_status_lease_idx on bus.tasks (status, lease_expires_at);
create index if not exists tasks_channel_idx on bus.tasks (channel, id);

create table if not exists bus.scheduled_messages (
  id                   bigserial primary key,
  created_at           timestamptz not null default now(),
  deliver_at           timestamptz not null,
  from_id              text not null,
  from_name            text not null,
  to_ref               text not null,
  kind                 text not null,
  text                 text not null,
  reply_to             bigint,
  channel              text,
  labels               jsonb not null default '{}'::jsonb,
  meta                 jsonb not null default '{}'::jsonb,
  status               text not null default 'pending',
  delivered_message_id bigint,
  error                text
);

create index if not exists scheduled_status_deliver_idx on bus.scheduled_messages (status, deliver_at);

create table if not exists bus.reactions (
  message_id   bigint not null references bus.messages (id) on delete cascade,
  session_id   text not null,
  session_name text not null,
  reaction     text not null,
  ts           timestamptz not null default now(),
  primary key (message_id, session_id, reaction)
);

create index if not exists reactions_message_idx on bus.reactions (message_id);

create table if not exists bus.events (
  seq         bigserial primary key,
  ts          timestamptz not null default now(),
  type        text not null,
  entity_id   text not null,
  channel     text,
  actor_id    text,
  actor_name  text,
  vis_from_id text,
  vis_to_id   text,
  payload     jsonb not null default '{}'::jsonb
);

create index if not exists events_ts_idx on bus.events (ts desc);
create index if not exists events_type_seq_idx on bus.events (type, seq);
