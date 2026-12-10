-- =====================================================================
-- OR Analysis : onglet Scouting (à exécuter dans Supabase > SQL Editor,
-- après setup.sql ; peut être relancé sans risque)
-- =====================================================================

-- 1) Joueurs suivis : lien entre le joueur du dashboard (identifiant Second Spectrum)
--    et sa fiche API-Football, avec les données récupérées (transferts, absences, saisons…)
create table if not exists public.scout_players (
  ssi_id     text primary key,
  af_id      integer,
  name       text,
  data       jsonb,
  linked_by  uuid references auth.users(id) on delete set null,
  linked_at  timestamptz default now(),
  updated_at timestamptz
);
alter table public.scout_players enable row level security;
drop policy if exists "scout_players_read" on public.scout_players;
create policy "scout_players_read" on public.scout_players for select to authenticated using (true);
drop policy if exists "scout_players_master" on public.scout_players;
create policy "scout_players_master" on public.scout_players for all to authenticated
  using ((select public.or_is_master())) with check ((select public.or_is_master()));
grant select, insert, update, delete on public.scout_players to authenticated;
grant select, insert, update, delete on public.scout_players to service_role;

-- 2) Valeurs marchandes saisies à la main (une ligne par estimation datée)
create table if not exists public.scout_values (
  id         bigserial primary key,
  ssi_id     text not null,
  date       date not null,
  value_eur  numeric not null check (value_eur >= 0),
  source     text,
  created_by uuid references auth.users(id) on delete set null default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists scout_values_ssi on public.scout_values (ssi_id, date);
alter table public.scout_values enable row level security;
drop policy if exists "scout_values_read" on public.scout_values;
create policy "scout_values_read" on public.scout_values for select to authenticated using (true);
drop policy if exists "scout_values_master" on public.scout_values;
create policy "scout_values_master" on public.scout_values for all to authenticated
  using ((select public.or_is_master())) with check ((select public.or_is_master()));
grant select, insert, update, delete on public.scout_values to authenticated;
grant usage, select on sequence public.scout_values_id_seq to authenticated;
grant select, insert, update, delete on public.scout_values to service_role;

-- 3) Base de joueurs API-Football (championnats entiers synchronisés) : une ligne par joueur API-Football
create table if not exists public.scout_af (
  af_id       integer primary key,
  name        text,
  firstname   text,
  lastname    text,
  birth       date,
  nationality text,
  position    text,
  height      text,
  team        text,
  team_id     integer,
  league      text,
  league_id   integer,
  season      integer,
  seasons     jsonb not null default '{}'::jsonb,   -- { "2024": [ {team, league, apps, starts, min, goals, assists, rating, …} ] }
  transfers   jsonb,
  sidelined   jsonb,
  injuries    jsonb,
  updated_at  timestamptz default now()
);
create index if not exists scout_af_name on public.scout_af (lower(name));
create index if not exists scout_af_league on public.scout_af (league_id, season);
alter table public.scout_af enable row level security;
drop policy if exists "scout_af_read" on public.scout_af;
create policy "scout_af_read" on public.scout_af for select to authenticated using (true);
grant select on public.scout_af to authenticated;
grant select, insert, update, delete on public.scout_af to service_role;

-- 4) Avancement de la synchronisation de chaque championnat / saison (reprise automatique là où le quota s'est arrêté)
create table if not exists public.scout_sync (
  key        text primary key,          -- "61-2024"
  league_id  integer not null,
  season     integer not null,
  name       text,
  country    text,
  state      jsonb not null default '{}'::jsonb,
  done       boolean not null default false,
  players    integer not null default 0,
  calls      integer not null default 0,
  updated_at timestamptz default now()
);
alter table public.scout_sync enable row level security;
drop policy if exists "scout_sync_read" on public.scout_sync;
create policy "scout_sync_read" on public.scout_sync for select to authenticated using (true);
grant select on public.scout_sync to authenticated;
grant select, insert, update, delete on public.scout_sync to service_role;
