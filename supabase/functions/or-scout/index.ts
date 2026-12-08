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
let quota: { left: number | null; limit: number | null } = { left: null, limit: null };
// message d'API-Football quand l'abonnement ne couvre pas une saison (offre gratuite)
const PLAN_RE = /plan|subscription|do not have access/i;

async function af(path: string, params: Record<string, string | number>) {
  const key = Deno.env.get("API_FOOTBALL_KEY");
  if (!key) throw new Error("Clé API-Football absente : ajoutez le secret API_FOOTBALL_KEY dans Supabase (Edge Functions > Secrets).");
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const r = await fetch(`${AF}${path}?${qs}`, { headers: { "x-apisports-key": key } });
  const left = r.headers.get("x-ratelimit-requests-remaining"), limit = r.headers.get("x-ratelimit-requests-limit");
  if (left != null) quota = { left: +left, limit: limit != null ? +limit : null };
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Méthode non autorisée" }, 405);
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, adminKey(), { auth: { persistSession: false, autoRefreshToken: false } });
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: who, error: whoErr } = await admin.auth.getUser(token);
    if (whoErr || !who?.user) return json({ error: "Session expirée, reconnectez-vous." }, 401);
    const { data: isM } = await admin.from("masters").select("user_id").eq("user_id", who.user.id).maybeSingle();
    if (!isM) return json({ error: "Accès réservé aux comptes Master." }, 403);

    const body = await req.json().catch(() => ({}));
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
        const data = await fetchPlayer(id);
        const { error } = await admin.from("scout_players").upsert({ ssi_id: ssi, af_id: id, name: body.name ?? null, data, linked_by: who.user.id, linked_at: new Date().toISOString(), updated_at: new Date().toISOString() });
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
