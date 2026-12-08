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
