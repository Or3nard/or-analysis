-- =====================================================================
-- OR Analysis : notes du staff dans l'onglet « Plan de match »
-- (à exécuter dans Supabase > SQL Editor, après setup.sql ; peut être relancé sans risque)
-- =====================================================================
create table if not exists public.plan_notes (
  opp_id     text primary key,          -- identifiant de l'équipe adverse
  body       text not null default '',
  updated_by uuid references auth.users(id) on delete set null default auth.uid(),
  updated_at timestamptz not null default now()
);
alter table public.plan_notes enable row level security;
drop policy if exists "plan_notes_read" on public.plan_notes;
create policy "plan_notes_read" on public.plan_notes for select to authenticated using (true);
drop policy if exists "plan_notes_master" on public.plan_notes;
create policy "plan_notes_master" on public.plan_notes for all to authenticated
  using ((select public.or_is_master())) with check ((select public.or_is_master()));
grant select, insert, update, delete on public.plan_notes to authenticated;
