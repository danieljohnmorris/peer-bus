-- peer-bus: cross-machine session registry + message log (Postgres / Neon backend).
-- Apply with:
--   psql "$OMP_PEER_BUS_URL" -f schema.sql
--   (or)  omp-bus migrate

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

alter table if exists bus.sessions
  add column if not exists agent text;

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
  meta       jsonb not null default '{}'::jsonb
);

create index if not exists messages_to_idx on bus.messages (to_id, id);
create index if not exists messages_ts_idx on bus.messages (ts desc);

create table if not exists bus.cursors (
  reader     text not null,
  session_id text not null,
  last_id    bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (reader, session_id)
);
