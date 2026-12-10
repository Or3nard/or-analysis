// OR Analysis — Scouting (Supabase Edge Function « or-scout »)
// Interroge API-Football (https://www.api-football.com) avec la clé rangée dans les secrets Supabase
// (nom du secret : API_FOOTBALL_KEY). La clé n'est jamais envoyée au navigateur.
// Seuls les comptes Master peuvent chercher, associer et mettre à jour un joueur ;
// tout compte connecté lit ensuite les données enregistrées dans public.scout_players.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function adminKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const single = Deno.env.get("SUPABASE_SECRET_KEY");
  if (single) return single;
  const many = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (many) {
    try {
      const obj = JSON.parse(many);
      const k = obj.default ?? Object.values(obj)[0];
      if (k) return String(k);
    } catch { /* ignore */ }
  }
  throw new Error("Clé d'administration introuvable dans l'environnement de la fonction.");
}

const AF = "https://v3.football.api-sports.io";
// Ligue 1 = 61, Ligue 2 = 62 chez API-Football ; saison = année de début (2026 pour 2026/27)
const LEAGUES = [61, 62];
let quota: { left: number | null; limit: number | null; minLeft?: number | null } = { left: null, limit: null, minLeft: null };
// message d'API-Football quand l'abonnement ne couvre pas une saison (offre gratuite)
const PLAN_RE = /plan|subscription|do not have access/i;

async function af(path: string, params: Record<string, string | number>) {
  const key = Deno.env.get("API_FOOTBALL_KEY");
  if (!key) throw new Error("Clé API-Football absente : ajoutez le secret API_FOOTBALL_KEY dans Supabase (Edge Functions > Secrets).");
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const r = await fetch(`${AF}${path}?${qs}`, { headers: { "x-apisports-key": key } });
  const left = r.headers.get("x-ratelimit-requests-remaining"), limit = r.headers.get("x-ratelimit-requests-limit");
  if (left != null) quota = { left: +left, limit: limit != null ? +limit : null, minLeft: quota.minLeft };
  const perMin = r.headers.get("x-ratelimit-remaining");   // limite par minute (10 / min avec l'offre gratuite)
  if (perMin != null) quota.minLeft = +perMin;
  if (r.status === 429) throw new Error("API-Football : trop d'appels en une minute, réessayez dans une minute.");
  if (!r.ok) throw new Error(`API-Football : erreur ${r.status} sur ${path}`);
  const j = await r.json();
  const errs = j.errors && (Array.isArray(j.errors) ? j.errors : Object.values(j.errors));
  if (errs && errs.length) throw new Error("API-Football : " + errs.join(" · "));
  return j;
}
// toutes les pages d'un endpoint paginé
async function afAll(path: string, params: Record<string, string | number>, maxPages = 3) {
  const out: unknown[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const j = await af(path, page > 1 ? { ...params, page } : params);
    out.push(...(j.response || []));
    if (!j.paging || j.paging.current >= j.paging.total) break;
  }
  return out;
}
const norm = (s: string) => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z ]/g, " ").replace(/\s+/g, " ").trim();

// Récupère tout ce qu'il faut pour la fiche d'un joueur (environ 9 appels à l'API)
async function fetchPlayer(id: number, nSeasons = 4) {
  const profile = (await af("/players/profiles", { player: id })).response?.[0]?.player ?? null;
  const transfers = (await af("/transfers", { player: id })).response?.[0]?.transfers ?? [];
  const sidelined = (await af("/sidelined", { player: id })).response ?? [];
  const trophies = (await af("/trophies", { player: id })).response ?? [];
  const seasonsAll: number[] = ((await af("/players/seasons", { player: id })).response ?? []).map(Number).sort((a: number, b: number) => b - a);
  const seasons: Record<string, unknown[]> = {}, locked: number[] = [];
  for (const s of seasonsAll.slice(0, nSeasons + 3)) {
    if (Object.keys(seasons).length >= nSeasons) break;
    // l'offre gratuite d'API-Football ne donne pas accès à toutes les saisons : on passe à la suivante
    let r: any;
    try { r = (await af("/players", { id, season: s })).response?.[0]; }
    catch (e) { if (PLAN_RE.test((e as Error).message)) { locked.push(s); continue; } throw e; }
    seasons[s] = (r?.statistics ?? []).map((st: any) => ({
      team: st.team?.name, teamId: st.team?.id, league: st.league?.name, country: st.league?.country, leagueId: st.league?.id,
      apps: st.games?.appearences ?? 0, starts: st.games?.lineups ?? 0, min: st.games?.minutes ?? 0, pos: st.games?.position ?? null,
      rating: st.games?.rating ? +st.games.rating : null, goals: st.goals?.total ?? 0, assists: st.goals?.assists ?? 0,
      yc: st.cards?.yellow ?? 0, rc: st.cards?.red ?? 0,
    }));
  }
  // absences en cours ou à venir (dernières déclarations de la saison en cours)
  let injuries: unknown[] = [];
  if (seasonsAll.length) {
    const cur = seasonsAll[0];
    try {
      injuries = ((await af("/injuries", { player: id, season: cur })).response ?? []).slice(-10).map((x: any) => ({
        type: x.player?.type, reason: x.player?.reason, date: x.fixture?.date, team: x.team?.name, league: x.league?.name,
      }));
    } catch (e) { if (!PLAN_RE.test((e as Error).message)) throw e; }
  }
  return { profile, transfers, sidelined, trophies, seasons, seasonsAll, locked, injuries, fetched_at: new Date().toISOString() };
}

// ---------------------------------------------------------------------
// Synchronisation d'un championnat entier (une saison) dans public.scout_af, par étapes :
// équipes → joueurs et statistiques (20 par appel) → transferts (1 appel par club) → blessures de la saison (1 appel)
// → historique des absences (20 joueurs par appel). L'avancement est gardé dans public.scout_sync : quand le quota du jour
// ou le temps est épuisé, on s'arrête et la prochaine synchronisation reprend au même endroit.
// ---------------------------------------------------------------------
type Sync = { key: string; league_id: number; season: number; name?: string; country?: string; state: any; done: boolean; players: number; calls: number };
async function runSync(admin: any, row: Sync, maxCalls: number, t0: number) {
  const st = row.state = row.state || {}; st.step = st.step || "teams"; st.ids = st.ids || [];
  let calls = 0, failed: Error | null = null;
  const canGo = () => calls < maxCalls && (quota.left == null || quota.left > 2) && Date.now() - t0 < 110000;
  const call = async (path: string, params: Record<string, string | number>) => {
    // limite par minute atteinte : on attend la minute suivante si le temps le permet
    if (quota.minLeft != null && quota.minLeft <= 1) {
      if (Date.now() - t0 > 45000) throw new Error("__pause__");
      await new Promise((r) => setTimeout(r, 61000)); quota.minLeft = null;
    }
    calls++; return await af(path, params);
  };
  const L = row.league_id, Y = row.season;
  try {
  while (!row.done && canGo()) {
    if (st.step === "teams") {
      const j = await call("/teams", { league: L, season: Y });
      st.teams = (j.response || []).map((t: any) => ({ id: t.team?.id, name: t.team?.name })).filter((t: any) => t.id);
      if (!st.teams.length) throw new Error("Aucune équipe pour ce championnat et cette saison.");
      st.step = "players"; st.page = 1;
    } else if (st.step === "players") {
      const j = await call("/players", { league: L, season: Y, page: st.page });
      const rows = j.response || [];
      const ids = rows.map((r: any) => r.player?.id).filter(Boolean);
      const { data: ex } = ids.length ? await admin.from("scout_af").select("af_id,seasons,season").in("af_id", ids) : { data: [] };
      const exM = new Map((ex || []).map((r: any) => [r.af_id, r]));
      const up = rows.map((r: any) => {
        const p = r.player, old: any = exM.get(p.id) || {}, seasons = { ...(old.seasons || {}) };
        const stats = (r.statistics || []).map((st2: any) => ({
          team: st2.team?.name, teamId: st2.team?.id, league: st2.league?.name, country: st2.league?.country, leagueId: st2.league?.id,
          apps: st2.games?.appearences ?? 0, starts: st2.games?.lineups ?? 0, min: st2.games?.minutes ?? 0, pos: st2.games?.position ?? null,
          rating: st2.games?.rating ? +st2.games.rating : null, goals: st2.goals?.total ?? 0, assists: st2.goals?.assists ?? 0, yc: st2.cards?.yellow ?? 0, rc: st2.cards?.red ?? 0,
        }));
        const keep = (seasons[Y] || []).filter((x: any) => !stats.some((n: any) => n.teamId === x.teamId && n.leagueId === x.leagueId));
        seasons[Y] = [...keep, ...stats];
        const main = stats.filter((x: any) => x.leagueId === L).sort((a: any, b: any) => b.min - a.min)[0] || stats[0] || {};
        const o: any = { af_id: p.id, name: p.name, firstname: p.firstname, lastname: p.lastname, birth: p.birth?.date || null, nationality: p.nationality, height: p.height, seasons, updated_at: new Date().toISOString() };
        if (!old.season || Y >= old.season) Object.assign(o, { position: main.pos ?? null, team: main.team ?? null, team_id: main.teamId ?? null, league: main.league ?? null, league_id: main.leagueId ?? null, season: Y });
        return o;
      });
      if (up.length) { const { error } = await admin.from("scout_af").upsert(up); if (error) throw error; }
      for (const id of ids) if (!st.ids.includes(id)) st.ids.push(id);
      row.players = st.ids.length;
      const total = j.paging?.total || 1;
      if (st.page >= total) { st.step = "transfers"; st.ti = 0; } else st.page++;
    } else if (st.step === "transfers") {
      const team = st.teams[st.ti];
      if (!team) { st.step = "injuries"; continue; }
      const j = await call("/transfers", { team: team.id });
      const byP = new Map<number, any[]>();
      for (const r of j.response || []) if (r.player?.id) byP.set(r.player.id, r.transfers || []);
      const ids = [...byP.keys()];
      if (ids.length) {
        const { data: ex } = await admin.from("scout_af").select("af_id").in("af_id", ids);
        const up = (ex || []).map((r: any) => ({ af_id: r.af_id, transfers: byP.get(r.af_id) }));
        for (const u of up) { const { error } = await admin.from("scout_af").update({ transfers: u.transfers }).eq("af_id", u.af_id); if (error) throw error; }
      }
      st.ti++;
    } else if (st.step === "injuries") {
      try {
        const j = await call("/injuries", { league: L, season: Y });
        const byP = new Map<number, any[]>();
        for (const x of j.response || []) { const id = x.player?.id; if (!id) continue; (byP.get(id) || byP.set(id, []).get(id))!.push({ type: x.player?.type, reason: x.player?.reason, date: x.fixture?.date, team: x.team?.name, league: x.league?.name, leagueId: L, season: Y }); }
        const ids = [...byP.keys()];
        for (let i = 0; i < ids.length; i += 100) {
          const { data: ex } = await admin.from("scout_af").select("af_id,injuries").in("af_id", ids.slice(i, i + 100));
          for (const r of ex || []) {
            const keep = (r.injuries || []).filter((x: any) => !(x.leagueId === L && x.season === Y));
            const { error } = await admin.from("scout_af").update({ injuries: [...keep, ...byP.get(r.af_id)!] }).eq("af_id", r.af_id); if (error) throw error;
          }
        }
      } catch (e) { if (!PLAN_RE.test((e as Error).message)) throw e; st.noInjuries = true; }
      st.step = "sidelined"; st.si = 0;
    } else if (st.step === "sidelined") {
      const batch = st.ids.slice(st.si, st.si + 20);
      if (!batch.length) { st.step = "done"; row.done = true; break; }
      let j: any;
      try { j = await call("/sidelined", { players: batch.join("-") }); }
      catch (e) { st.noSidelined = (e as Error).message; st.step = "done"; row.done = true; break; }
      for (const r of j.response || []) {
        const id = r.id ?? r.player?.id; const list = r.sidelined ?? r.data ?? null;
        if (!id || !Array.isArray(list)) continue;
        const { error } = await admin.from("scout_af").update({ sidelined: list }).eq("af_id", id); if (error) throw error;
      }
      st.si += 20;
    } else { row.done = true; }
  }
  } catch (e) { if ((e as Error).message !== "__pause__") failed = e as Error; }
  row.calls = (row.calls || 0) + calls;
  const { error } = await admin.from("scout_sync").upsert({ key: row.key, league_id: L, season: Y, name: row.name ?? null, country: row.country ?? null, state: st, done: row.done, players: row.players || 0, calls: row.calls, updated_at: new Date().toISOString() });
  if (error) throw error;
  if (failed) throw failed;   // l'avancement est enregistré avant de signaler l'erreur
  return { key: row.key, step: st.step, done: row.done, players: row.players || 0, callsRun: calls, page: st.page, pages: st.pages, ti: st.ti, teams: (st.teams || []).length, si: st.si };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, adminKey(), { auth: { persistSession: false, autoRefreshToken: false } });
    const body = await req.json().catch(() => ({}));
    // Appel planifié (synchronisation quotidienne) : secret partagé SCOUT_CRON_SECRET, action « cron » uniquement
    const cronSecret = Deno.env.get("SCOUT_CRON_SECRET");
    if (body.action === "cron") {
      if (!cronSecret || req.headers.get("x-cron-secret") !== cronSecret) return json({ error: "Non autorisé." }, 401);
      const t0 = Date.now(), out: unknown[] = [];
      const { data: rows, error } = await admin.from("scout_sync").select("*").eq("done", false).order("updated_at");
      if (error) throw error;
      for (const r of rows || []) { if (Date.now() - t0 > 100000 || (quota.left != null && quota.left <= 2)) break; out.push(await runSync(admin, r, 1000, t0)); }
      return json({ ok: true, runs: out, quota });
    }
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: who, error: whoErr } = await admin.auth.getUser(token);
    if (whoErr || !who?.user) return json({ error: "Session expirée, reconnectez-vous." }, 401);
    const { data: isM } = await admin.from("masters").select("user_id").eq("user_id", who.user.id).maybeSingle();
    if (!isM) return json({ error: "Accès réservé aux comptes Master." }, 403);

    switch (body.action) {
      // Quota restant (n'entame pas le quota du jour)
      case "status": {
        const j = await af("/status", {});
        const r = j.response || {};
        return json({ plan: r.subscription?.plan ?? null, current: r.requests?.current ?? null, limit: r.requests?.limit_day ?? null });
      }
      // Candidats API-Football pour un joueur du dashboard : recherche par nom dans L1 / L2, saison en cours puis précédente
      case "search": {
        const name = String(body.name || ""), season = Number(body.season) || new Date().getFullYear();
        const parts = norm(name).split(" ").filter((p) => p.length >= 3);
        if (!parts.length) return json({ error: "Nom trop court pour la recherche." }, 400);
        const q = parts[parts.length - 1];
        const found = new Map<number, any>();
        let planLimited = false;
        // 1) joueurs de Ligue 1 / Ligue 2 de la saison (et de la précédente) portant ce nom
        try {
          for (const s of [season, season - 1]) {
            for (const lg of LEAGUES) {
              const rows = await afAll("/players", { league: lg, season: s, search: q }, 1);
              for (const r of rows as any[]) {
                const p = r.player, st = (r.statistics || [])[0] || {};
                if (!found.has(p.id)) found.set(p.id, { id: p.id, name: p.name, firstname: p.firstname, lastname: p.lastname, birth: p.birth?.date ?? null, nationality: p.nationality, age: p.age, team: st.team?.name ?? null, league: st.league?.name ?? null, season: s });
              }
            }
            if (found.size) break;
          }
        } catch (e) { if (!PLAN_RE.test((e as Error).message)) throw e; planLimited = true; }
        // 2) offre gratuite (saisons récentes inaccessibles) : recherche dans tous les profils, puis clubs des meilleurs candidats
        if (!found.size) {
          const rows = await afAll("/players/profiles", { search: q }, 1);
          const cand = (rows as any[]).map((r) => r.player).filter(Boolean)
            .map((p: any) => ({ p, sc: parts.reduce((t, x) => t + (norm(`${p.firstname} ${p.lastname} ${p.name}`).includes(x) ? 1 : 0), 0) }))
            .sort((a, b) => b.sc - a.sc).slice(0, 4);
          for (const { p } of cand) {
            let team = null, last = null;
            try { const tm = (await af("/players/teams", { player: p.id })).response ?? [];
              const best = tm.map((t: any) => ({ name: t.team?.name, y: Math.max(...(t.seasons || [0])) })).sort((a: any, b: any) => b.y - a.y)[0];
              if (best) { team = best.name; last = best.y; } } catch { /* ignore */ }
            found.set(p.id, { id: p.id, name: p.name, firstname: p.firstname, lastname: p.lastname, birth: p.birth?.date ?? null, nationality: p.nationality, age: p.age, team, league: null, season: last });
          }
        }
        // tri : nom le plus proche, puis club du dashboard
        const want = norm(name), club = norm(String(body.team || ""));
        const score = (c: any) => { const full = norm(`${c.firstname} ${c.lastname}`), nm = norm(c.name);
          let sc = 0; for (const p of parts) if (full.includes(p) || nm.includes(p)) sc += 2; if (full === want || nm === want) sc += 3;
          if (club && c.team && (norm(c.team).includes(club) || club.includes(norm(c.team)))) sc += 2; return sc; };
        const list = [...found.values()].map((c) => ({ ...c, score: score(c) })).sort((a, b) => b.score - a.score).slice(0, 8);
        return json({ candidates: list, quota, planLimited });
      }
      // Associer un joueur du dashboard à une fiche API-Football, puis récupérer ses données
      case "link": {
        const ssi = String(body.ssi_id || ""), id = Number(body.af_id);
        if (!ssi || !id) return json({ error: "Paramètres manquants." }, 400);
        // noFetch : le joueur est déjà dans la base synchronisée (scout_af), on ne dépense aucun appel
        const data = body.noFetch ? null : await fetchPlayer(id);
        const { error } = await admin.from("scout_players").upsert({ ssi_id: ssi, af_id: id, name: body.name ?? null, data, linked_by: who.user.id, linked_at: new Date().toISOString(), updated_at: body.noFetch ? null : new Date().toISOString() });
        if (error) throw error;
        return json({ ok: true, data, quota });
      }
      // Mettre à jour un joueur déjà associé
      case "refresh": {
        const ssi = String(body.ssi_id || "");
        const { data: row, error: e1 } = await admin.from("scout_players").select("af_id").eq("ssi_id", ssi).maybeSingle();
        if (e1) throw e1;
        if (!row?.af_id) return json({ error: "Joueur non associé." }, 400);
        const data = await fetchPlayer(row.af_id);
        const { error } = await admin.from("scout_players").update({ data, updated_at: new Date().toISOString() }).eq("ssi_id", ssi);
        if (error) throw error;
        return json({ ok: true, data, quota });
      }
      // Liste des championnats (1 appel) : id, nom, pays, saisons disponibles
      case "leagues": {
        const j = await af("/leagues", {});
        const list = (j.response || []).map((r: any) => ({ id: r.league?.id, name: r.league?.name, type: r.league?.type, country: r.country?.name,
          seasons: (r.seasons || []).map((x: any) => x.year) })).filter((x: any) => x.id);
        return json({ leagues: list, quota });
      }
      // Lancer ou poursuivre la synchronisation d'un championnat / d'une saison
      case "sync": {
        const L = Number(body.league), Y = Number(body.season);
        if (!L || !Y) return json({ error: "Championnat ou saison manquant." }, 400);
        const key = `${L}-${Y}`;
        const { data: ex } = await admin.from("scout_sync").select("*").eq("key", key).maybeSingle();
        const row: Sync = ex || { key, league_id: L, season: Y, name: body.name ?? null, country: body.country ?? null, state: {}, done: false, players: 0, calls: 0 };
        if (body.restart) { row.state = {}; row.done = false; }
        const res = await runSync(admin, row, Math.max(1, Math.min(500, Number(body.maxCalls) || 60)), Date.now());
        return json({ ...res, quota });
      }
      // Retirer l'association
      case "unlink": {
        const { error } = await admin.from("scout_players").delete().eq("ssi_id", String(body.ssi_id || ""));
        if (error) throw error;
        return json({ ok: true });
      }
      default:
        return json({ error: "Action inconnue." }, 400);
    }
  } catch (e) {
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});
