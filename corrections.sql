-- =====================================================================
-- OR Analysis : corrections des noms d'équipes et de joueurs, fusions de doublons
-- (à exécuter dans Supabase > SQL Editor, après setup.sql ; peut être relancé sans risque)
-- =====================================================================
create table if not exists public.name_fixes (
  kind       text not null check (kind in ('team', 'player', 'ignore')),
  id         text not null,               -- identifiant Second Spectrum (ou « a|b » pour un doublon ignoré)
  name       text,                        -- nom à afficher (renommage)
  into_id    text,                        -- fiche dans laquelle fusionner celle-ci
  updated_by uuid references auth.users(id) on delete set null default auth.uid(),
  updated_at timestamptz not null default now(),
  primary key (kind, id)
);
alter table public.name_fixes enable row level security;
drop policy if exists "name_fixes_read" on public.name_fixes;
create policy "name_fixes_read" on public.name_fixes for select to authenticated using (true);
drop policy if exists "name_fixes_master" on public.name_fixes;
create policy "name_fixes_master" on public.name_fixes for all to authenticated
  using ((select public.or_is_master())) with check ((select public.or_is_master()));
grant select, insert, update, delete on public.name_fixes to authenticated;
