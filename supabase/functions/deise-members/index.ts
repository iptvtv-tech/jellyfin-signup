// Supabase Edge Function: Déise members' area (deisemedia.com/members).
//
// Members sign in with their Picture House (Jellyfin) username and password. The password is checked
// by Jellyfin and never stored; the browser gets a random session token (only its hash is kept here).
//
// POST JSON with an "action":
//   { action: "login", username, password }          -> { token, name, admin }
//   { action: "logout", token }
//   { action: "home", token }                         -> featured film, recently added, notices, requests, house picks, games, music
//   { action: "search", token, q }                    -> TMDb matches for the requests board
//   { action: "request", token, tmdb_id, media_type }  -> emails the owner an approve / decline link (media_type movie, tv or collection)
//   { action: "pick", token, item_id }                 -> toggles the member's house pick on a film or show
//   { action: "invite", token, friend_name, note }     -> emails the owner an invite request
//   { action: "notice", token, body, until? } / { action: "notice", token, remove: id }  -> admin only: noticeboard
//   { action: "game-night", token, date, time?, game, url?, note? } / { ..., remove: id }  -> admin only: games nights
//   { action: "game-going", token, night_id }          -> toggles the member's "I'm in" for a games night
//   { action: "game-score", token, night_id, score }   -> the member's best score (on the night and 2 days after);
//                                                         admins can pass remove_user instead to take a score off
//   { action: "tmdb-connect", token }                  -> admin only: start linking the jellyfish TMDb list
//   { action: "tmdb-finish", token, list_id }          -> admin only: finish linking after approving on TMDb
//   { action: "music-search", token, q }              -> MusicBrainz artists for the Sounds room's "add music" form
//   { action: "request", token, media_type: "artist", mbid }  -> asks for an artist (approve puts them on the Lidarr list)
//   { action: "radio-now", token, url, show? }      -> what a Déise Radio station is playing (song, cover, show)
//   { action: "party-days", token, days: [{ date: "MM-DD", name? }] }  -> admin only: the days the DJ corner
//                                                      throws a balloon party (home returns them as partyDays)
//   { action: "decide-info", id, key } / { action: "decide", id, key, choice }  -> the owner's emailed approve / decline
// GET ?lidarr=<list key>  -> the approved artists as a Lidarr "Custom List" ([{ MusicBrainzId }]). The key is made
// here the first time an admin opens the members' area and shown only on the Projectionist card.
// The emailed link opens deisemedia.com/members/decide/ (Approve / Decline buttons), so email link scanners
// can't approve anything just by opening it. Old GET ?decide= links redirect there.
//
// Secrets (Supabase → Edge Functions → Secrets). Already set for jellyfin-account and reused:
//   JELLYFIN_URL, JELLYFIN_API_KEY, BREVO_API_KEY, MAIL_FROM, MAIL_FROM_NAME
// New:
//   TMDB_READ_TOKEN   TMDb → Settings → API → "API Read Access Token" (read only)
//   ADMIN_EMAIL       where requests and invite requests go, e.g. admin@deisemedia.com
//   MEMBERS_ORIGINS   comma-separated, e.g. https://deisemedia.com,https://www.deisemedia.com
// The TMDb list write token is not a secret you type: an admin links the list once from the members'
// page and the token is kept in the deise_settings table (no browser can read it).

import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const JELLYFIN_URL = env("JELLYFIN_URL").replace(/\/+$/, "");
const JELLYFIN_API_KEY = env("JELLYFIN_API_KEY");
const BREVO_API_KEY = env("BREVO_API_KEY");
const MAIL_FROM = env("MAIL_FROM");
const MAIL_FROM_NAME = env("MAIL_FROM_NAME", "Déise Picture House");
const TMDB_READ_TOKEN = env("TMDB_READ_TOKEN");
const ADMIN_EMAIL = env("ADMIN_EMAIL");
const ORIGINS = env("MEMBERS_ORIGINS", "https://deisemedia.com,https://www.deisemedia.com")
  .split(",").map((s) => s.trim().replace(/\/+$/, "")).filter(Boolean);

const SESSION_DAYS = 30;
const FEATURED_COLLECTION = "Film of the week";
const RECORD_COLLECTION = "Record of the week";
// MusicBrainz asks every client to name itself with a way to reach it
const MB_AGENT = "DeiseMembers/1.0 ( https://deisemedia.com )";
const MBID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function serverKey() {
  try {
    const keys = JSON.parse(env("SUPABASE_SECRET_KEYS", "{}")) as Record<string, string>;
    const k = keys["default"] ?? Object.values(keys)[0];
    if (k) return k;
  } catch { /* fall through */ }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}
const db = createClient(env("SUPABASE_URL"), serverKey(), { auth: { persistSession: false } });
// Supabase serves HTML from functions as plain text, so the owner's approve / decline page lives on the site
const DECIDE_PAGE = `${ORIGINS[0] ?? "https://deisemedia.com"}/members/decide/`;

// ─── helpers ────────────────────────────────────────────────────────
function corsFor(req: Request) {
  const origin = (req.headers.get("origin") ?? "").replace(/\/+$/, "");
  // Cloudflare preview copies of the site (<branch>.deisemedia-site.pages.dev) may call it too
  const ok = ORIGINS.includes(origin) || /^https:\/\/([a-z0-9-]+\.)?deisemedia-site\.pages\.dev$/.test(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : ORIGINS[0] ?? "https://deisemedia.com",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
    "Vary": "Origin",
  };
}
let cors: Record<string, string> = {};
const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const jf = (path: string, init: RequestInit = {}) =>
  fetch(`${JELLYFIN_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `MediaBrowser Token="${JELLYFIN_API_KEY}"`,
      ...(init.headers ?? {}),
    },
  });

const tmdb = (path: string, init: RequestInit = {}, token = TMDB_READ_TOKEN) =>
  fetch(`https://api.themoviedb.org${path}`, {
    ...init,
    headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json;charset=utf-8", ...(init.headers ?? {}) },
  });

const logError = (action: string, username: string | null, detail: string) =>
  db.from("jellyfin_errors").insert({ action: `members:${action}`, username, detail: detail.slice(0, 2000) });

async function sha256(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const randomToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const clean = (s: unknown, max: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max);

function clientIp(req: Request) {
  const h = req.headers;
  return h.get("cf-connecting-ip") || h.get("x-real-ip") || (h.get("x-forwarded-for") ?? "").split(",")[0].trim() || "unknown";
}

// Wrong passwords: at most 5 per address and 40 overall in 15 minutes (Jellyfin also locks an account after 3)
async function loginLimited(ipHash: string) {
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const [mine, all] = await Promise.all([
    db.from("jellyfin_attempts").select("id", { count: "exact", head: true }).eq("action", "bad-login").eq("ip_hash", ipHash).gte("created_at", since),
    db.from("jellyfin_attempts").select("id", { count: "exact", head: true }).eq("action", "bad-login").gte("created_at", since),
  ]);
  return (mine.count ?? 0) >= 5 || (all.count ?? 0) >= 40;
}

async function sendEmail(to: string, subject: string, html: string) {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({ sender: { email: MAIL_FROM, name: MAIL_FROM_NAME }, to: [{ email: to }], subject, htmlContent: html }),
  });
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${await res.text()}`);
}

const emailShell = (inner: string) => `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;background:#1c0609;color:#f6ead2;padding:24px;border-radius:12px">
<h2 style="color:#d6aa52;margin:0 0 12px">Déise Picture House</h2>${inner}</div>`;

async function getSetting<T>(key: string): Promise<T | null> {
  const { data } = await db.from("deise_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as T) ?? null;
}
const setSetting = (key: string, value: unknown) =>
  db.from("deise_settings").upsert({ key, value, updated_at: new Date().toISOString() });

// Keeps a finished answer that takes several slow Picture House calls to work out (film of the
// week, record of the week) for a few minutes: in this copy of the function, and in deise_settings
// for the next copy. After that time the old answer is still used, and a new one is worked out once the
// page has gone out, so a change in Jellyfin (e.g. a new "Film of the week") shows on the next visit.
// An empty answer (Jellyfin too busy to say) never replaces a good one.
const remembered = new Map<string, { at: number; v: unknown }>();
async function remember<T>(key: string, ms: number, make: () => Promise<T>): Promise<T> {
  const mem = remembered.get(key);
  if (mem && Date.now() - mem.at < ms) return mem.v as T;
  const fresh = async () => {
    const v = await make();
    if (v == null) return v;
    const entry = { at: Date.now(), v };
    remembered.set(key, entry);
    await setSetting(key, entry);
    return v;
  };
  const saved = await getSetting<{ at: number; v: T }>(key).catch(() => null);
  if (!saved || typeof saved.at !== "number" || saved.v == null) return await fresh();
  if (Date.now() - saved.at < ms) remembered.set(key, saved);
  else afterwards(key, fresh);
  return saved.v;
}

// Does a slow job after the answer has gone out. "<key>_busy" keeps two copies of the function
// from asking Jellyfin for the same thing at the same time.
const JOB_CLAIM = 5 * 60e3;
const underWay = new Set<string>();
function afterwards(key: string, make: () => Promise<unknown>) {
  if (underWay.has(key)) return;
  underWay.add(key);
  const job = (async () => {
    const busy = await getSetting<{ at: number }>(`${key}_busy`);
    if (busy && Date.now() - busy.at < JOB_CLAIM) return;
    await setSetting(`${key}_busy`, { at: Date.now() });
    await make();
  })().catch((e) => logError(key, null, String(e))).catch(() => {}).finally(() => underWay.delete(key));
  (globalThis as { EdgeRuntime?: { waitUntil(p: Promise<unknown>): void } }).EdgeRuntime?.waitUntil(job);
}

// The big lists (library index, artists on the shelves) are read from deise_settings on many
// calls; keep a copy in this copy of the function for a minute so each call doesn't download them again.
const bigCache = new Map<string, { at: number; v: unknown }>();
async function getBigSetting<T>(key: string): Promise<T | null> {
  const hit = bigCache.get(key);
  if (hit && Date.now() - hit.at < 60e3) return hit.v as T;
  const v = await getSetting<T>(key);
  if (v != null) bigCache.set(key, { at: Date.now(), v });
  return v;
}

// The two slow lists (films and series; album artists) can take a minute to read when the server is
// busy: an old copy is used straight away and a new one is fetched afterwards, so no page waits for it.
const LIST_FRESH = 6 * 3600000;
async function keptList<T extends { at: number }>(key: string, make: () => Promise<T>): Promise<T> {
  const cached = await getBigSetting<T>(key);
  if (!cached) return await make();
  if (Date.now() - cached.at >= LIST_FRESH) afterwards(key, make);
  return cached;
}

// Waits at most ms for a piece of a page, then carries on with `instead`.
function within<T, U>(ms: number, p: Promise<T>, instead: U): Promise<T | U> {
  let t = 0;
  return Promise.race([p, new Promise<U>((ok) => { t = setTimeout(() => ok(instead), ms) as unknown as number; })])
    .finally(() => clearTimeout(t));
}
const PIECE_WAIT = 8000;

// ─── sessions ───────────────────────────────────────────────────────
type Member = { user_id: string; user_name: string; is_admin: boolean; is_kid: boolean };

async function member(token: unknown): Promise<Member | null> {
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/.test(token)) return null;
  const { data } = await db.from("deise_sessions").select("user_id, user_name, is_admin, is_kid, expires_at")
    .eq("token_hash", await sha256(token)).maybeSingle();
  if (!data || new Date(data.expires_at) < new Date()) return null;
  return data as Member;
}
const signedOut = () => reply(401, { error: "Please sign in again." });

async function login(body: Record<string, unknown>, ipHash: string) {
  const username = clean(body.username, 64), password = String(body.password ?? "");
  if (!username || !password || password.length > 256) return reply(400, { error: "Enter your username and password." });
  if (await loginLimited(ipHash)) return reply(429, { error: "Too many tries. Please wait 15 minutes." });

  const deviceId = `deise-members-${randomToken().slice(0, 16)}`;
  const res = await fetch(`${JELLYFIN_URL}/Users/AuthenticateByName`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `MediaBrowser Client="Deise Members", Device="Members page", DeviceId="${deviceId}", Version="1.0"`,
    },
    body: JSON.stringify({ Username: username, Pw: password }),
  });
  if (!res.ok) {
    const why = await res.text().catch(() => "");
    // Jellyfin answers 401 for a wrong password. Anything else (e.g. "maximum number of sessions") is not a wrong try.
    if (/maximum number of sessions/i.test(why)) {
      return reply(409, { error: "Your password is right, but your account is already signed in on as many devices as it's allowed. Sign out of Picture House on a device you're not using (or ask William to free one), then try again." });
    }
    if (res.status !== 401) {
      return reply(502, { error: "The Picture House server didn't answer properly. Please try again in a minute." });
    }
    await db.from("jellyfin_attempts").insert({ action: "bad-login", ip_hash: ipHash });
    return reply(401, { error: "That username or password isn't right. Careful: 3 wrong tries locks your Picture House account." });
  }
  const auth = await res.json() as { AccessToken: string; User: { Id: string; Name: string; Policy?: { IsAdministrator?: boolean; IsDisabled?: boolean; MaxParentalRating?: number | null } } };
  // We only needed Jellyfin to check the password: end that Jellyfin session straight away.
  fetch(`${JELLYFIN_URL}/Sessions/Logout`, { method: "POST", headers: { "Authorization": `MediaBrowser Token="${auth.AccessToken}"` } }).catch(() => {});
  if (auth.User.Policy?.IsDisabled) return reply(403, { error: "This account is switched off." });

  const token = randomToken();
  await db.from("deise_sessions").delete().lt("expires_at", new Date().toISOString());
  await db.from("deise_sessions").insert({
    token_hash: await sha256(token),
    user_id: auth.User.Id,
    user_name: auth.User.Name,
    is_admin: !!auth.User.Policy?.IsAdministrator,
    // An age-limited (kids) account only sees titles its rating allows, and only its own requests
    is_kid: auth.User.Policy?.MaxParentalRating != null,
    expires_at: new Date(Date.now() + SESSION_DAYS * 86400000).toISOString(),
  });
  return reply(200, { token, name: auth.User.Name, admin: !!auth.User.Policy?.IsAdministrator });
}

async function logout(body: Record<string, unknown>) {
  if (typeof body.token === "string") await db.from("deise_sessions").delete().eq("token_hash", await sha256(body.token));
  return reply(200, { ok: true });
}

// ─── library ────────────────────────────────────────────────────────
type JfItem = {
  Id: string; Name: string; Type: string; ProductionYear?: number; Genres?: string[]; RunTimeTicks?: number;
  Overview?: string; OfficialRating?: string; ProviderIds?: Record<string, string>; BackdropImageTags?: string[];
  ImageTags?: Record<string, string>; SeriesId?: string; SeriesName?: string;
  AlbumArtist?: string; ChildCount?: number;
};
const card = (i: JfItem) => ({
  id: i.Type === "Episode" && i.SeriesId ? i.SeriesId : i.Id,
  name: i.Type === "Episode" && i.SeriesName ? i.SeriesName : i.Name,
  year: i.ProductionYear ?? null,
  type: i.Type,
});

// tmdb id -> Jellyfin item, for films and series in the library (cached for 6 hours)
type LibraryIndex = { at: number; map: Record<string, { id: string; name: string }> };
const libraryIndex = async () => (await keptList<LibraryIndex>("library_index", readLibraryIndex)).map;
async function readLibraryIndex(): Promise<LibraryIndex> {
  const res = await jf("/Items?Recursive=true&IncludeItemTypes=Movie,Series&Fields=ProviderIds&EnableImages=false&EnableUserData=false");
  if (!res.ok) throw new Error(`library ${res.status}`);
  const { Items } = await res.json() as { Items: JfItem[] };
  const map: Record<string, { id: string; name: string }> = {};
  for (const i of Items) {
    const t = i.ProviderIds?.Tmdb;
    if (t) map[`${i.Type === "Series" ? "tv" : "movie"}:${t}`] = { id: i.Id, name: i.Name };
  }
  const out = { at: Date.now(), map };
  await setSetting("library_index", out);
  bigCache.delete("library_index");
  return out;
}

function isoWeek(d = new Date()) {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const y = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${Math.ceil(((t.getTime() - y.getTime()) / 86400000 + 1) / 7)}`;
}

async function itemDetails(id: string): Promise<JfItem | null> {
  const res = await jf(`/Items?Ids=${encodeURIComponent(id)}&Fields=Overview,Genres,ProviderIds,OfficialRating&EnableImages=true`);
  if (!res.ok) return null;
  const { Items } = await res.json() as { Items: JfItem[] };
  return Items[0] ?? null;
}

// True only when Jellyfin answers and doesn't have it (deleted, or replaced by a better copy with a new id)
async function itemGone(id: string): Promise<boolean> {
  const res = await jf(`/Items?Ids=${encodeURIComponent(id)}&EnableImages=false&EnableUserData=false`);
  return res.ok && !((await res.json()) as { Items: JfItem[] }).Items.length;
}

// 1) anything in the "Film of the week" collection, 2) this week's most popular film on TMDb that's in
// the library, 3) the newest film added. Worked out once a week, except the collection, checked each time.
const featured = () => remember("featured_now", 10 * 60e3, featuredNow);
async function featuredNow() {
  let pick: string | null = null, why = "";
  const box = await jf(`/Items?Recursive=true&IncludeItemTypes=BoxSet&SearchTerm=${encodeURIComponent(FEATURED_COLLECTION)}`);
  if (box.ok) {
    const { Items } = await box.json() as { Items: JfItem[] };
    const set = Items.find((i) => i.Name.toLowerCase() === FEATURED_COLLECTION.toLowerCase());
    if (set) {
      const inside = await jf(`/Items?ParentId=${set.Id}&IncludeItemTypes=Movie&Limit=1`);
      if (inside.ok) { const f = (await inside.json() as { Items: JfItem[] }).Items[0]; if (f) { pick = f.Id; why = "Chosen by the projectionist"; } }
    }
  }
  if (!pick) {
    const week = isoWeek();
    const cached = await getSetting<{ week: string; id: string; why: string }>("featured");
    if (cached?.week === week && !(await itemGone(cached.id))) { pick = cached.id; why = cached.why; }
    else {
      const lib = await libraryIndex();
      if (TMDB_READ_TOKEN) {
        for (const page of [1, 2, 3]) {
          const tr = await tmdb(`/3/trending/movie/week?language=en-GB&page=${page}`);
          if (!tr.ok) break;
          const { results } = await tr.json() as { results: Array<{ id: number }> };
          for (const r of results) {
            const hit = lib[`movie:${r.id}`];
            if (hit && !(await itemGone(hit.id))) { pick = hit.id; why = "Trending this week"; break; }
          }
          if (pick) break;
        }
      }
      if (!pick) {
        const latest = await jf("/Items?Recursive=true&IncludeItemTypes=Movie&SortBy=DateCreated&SortOrder=Descending&Limit=1");
        if (latest.ok) { const f = (await latest.json() as { Items: JfItem[] }).Items[0]; if (f) { pick = f.Id; why = "Newest arrival"; } }
      }
      if (pick) await setSetting("featured", { week, id: pick, why });
    }
  }
  if (!pick) return null;
  const i = await itemDetails(pick);
  if (!i) return null;
  return {
    id: i.Id, name: i.Name, year: i.ProductionYear ?? null, genres: (i.Genres ?? []).slice(0, 3),
    minutes: i.RunTimeTicks ? Math.round(i.RunTimeTicks / 600000000) : null,
    rating: i.OfficialRating ?? null, overview: clean(i.Overview, 600), why,
    backdrop: (i.BackdropImageTags ?? []).length > 0,
  };
}

async function home(m: Member) {
  const started = Date.now();
  // Everything that doesn't need the film data starts straight away, side by side with it,
  // so the page waits for the slowest piece instead of the sum of all of them.
  const extras = Promise.all([
    games(m).catch(async (e) => { await logError("games", m.user_name, String(e)); return null; }),
    m.is_admin ? getSetting("tmdb_list_token").then((t) => !!t) : Promise.resolve(undefined),
    kidsOpen().catch(() => false),
    getSetting<PartyDay[]>("party_days").catch(() => null),
    music(m).catch(async (e) => { await logError("music", m.user_name, String(e)); return null; }),
  ]);
  const [feat, latestRes, notices, reqs, picks] = await Promise.all([
    within(PIECE_WAIT, featured().catch(async (e) => { await logError("featured", m.user_name, String(e)); return null; }), null),
    within(PIECE_WAIT, jf(`/Users/${m.user_id}/Items/Latest?Limit=30&IncludeItemTypes=Movie,Series,Episode&GroupItems=true&EnableImages=true`), null),
    db.from("deise_notices").select("id, body, created_at, show_until").order("created_at", { ascending: false }).limit(10),
    db.from("deise_requests").select("id, user_id, user_name, tmdb_id, mbid, media_type, title, year, poster_path, status, created_at, parts")
      .order("created_at", { ascending: false }).limit(60),
    db.from("deise_picks").select("item_id, item_name, user_id").limit(2000),
  ]);

  let recent: ReturnType<typeof card>[] = [];
  if (latestRes?.ok) {
    const seen = new Set<string>();
    for (const i of await latestRes.json() as JfItem[]) {
      const c = card(i);
      if (!seen.has(c.id)) { seen.add(c.id); recent.push(c); }
    }
    if (recent.length) await setSetting(`latest:${m.user_id}`, recent);
  } else {
    // Jellyfin is too busy to say: show what this member saw last time
    recent = await getSetting<typeof recent>(`latest:${m.user_id}`).catch(() => null) ?? [];
  }

  // Approved requests that have since arrived in the library become "ready"
  const requests = reqs.data ?? [];
  if (requests.some((r) => r.status === "approved")) {
    try {
      const lib = await libraryIndex();
      const mus = requests.some((r) => r.status === "approved" && r.media_type === "artist") ? await musicIndex().catch(() => null) : null;
      for (const r of requests) {
        const arrived = r.media_type === "artist" ? !!mus && (mus.mbids.includes(r.mbid) || mus.names.includes(r.title.toLowerCase()))
          : r.media_type === "collection"
          ? (r.parts ?? []).length > 0 && (r.parts as number[]).every((id) => lib[`movie:${id}`])
          : !!lib[`${r.media_type}:${r.tmdb_id}`];
        if (r.status === "approved" && arrived) {
          r.status = "ready";
          await db.from("deise_requests").update({ status: "ready" }).eq("id", r.id);
        }
      }
    } catch { /* show them as approved for now */ }
  }

  const tally: Record<string, { id: string; name: string; votes: number; mine: boolean }> = {};
  for (const p of picks.data ?? []) {
    const t = tally[p.item_id] ??= { id: p.item_id, name: p.item_name, votes: 0, mine: false };
    t.votes++;
    if (p.user_id === m.user_id) t.mine = true;
  }
  const today = new Date().toISOString().slice(0, 10);

  // Only show the film of the week and house picks this member is allowed to see (kids' accounts)
  let shownFeat = feat;
  let shownPicks = Object.values(tally).sort((a, b) => b.votes - a.votes);
  const ids = [...new Set([...(feat ? [feat.id] : []), ...shownPicks.slice(0, 40).map((p) => p.id)])];
  if (ids.length) {
    const vis = await within(PIECE_WAIT, jf(`/Users/${m.user_id}/Items?Ids=${ids.join(",")}&EnableImages=false&EnableUserData=false`), null);
    const allowed = vis?.ok ? new Set(((await vis.json()) as { Items: JfItem[] }).Items.map((i) => i.Id)) : new Set<string>();
    if (feat && !allowed.has(feat.id)) shownFeat = null;
    shownPicks = shownPicks.filter((p) => allowed.has(p.id));
  }

  const [gamesData, tmdbLinked, kidsIsOpen, partyDays, mus] = await extras;
  console.log(`home ${m.user_name}: ${Date.now() - started} ms`);
  return reply(200, {
    name: m.user_name,
    admin: m.is_admin,
    server: JELLYFIN_URL,
    featured: shownFeat,
    recent,
    notices: (notices.data ?? []).filter((n) => !n.show_until || n.show_until >= today).map((n) => ({ id: n.id, body: n.body, date: n.created_at, until: n.show_until })),
    requests: requests.filter((r) => r.media_type !== "artist" && (!m.is_kid || r.user_id === m.user_id)).slice(0, 40).map(boardRow(m)),
    picks: shownPicks.slice(0, 12),
    games: gamesData,
    tmdbLinked,
    kids: { open: kidsIsOpen, kid: m.is_kid },
    partyDays: partyDays ?? [],
    music: mus && {
      ...mus,
      requests: requests.filter((r) => r.media_type === "artist" && (!m.is_kid || r.user_id === m.user_id)).slice(0, 30).map(boardRow(m)),
    },
  });
}

type ReqRow = { user_id: string; user_name: string; title: string; year: string | null; poster_path: string | null; status: string; media_type: string; created_at: string };
const boardRow = (m: Member) => (r: ReqRow) => ({
  title: r.title, year: r.year, poster: r.poster_path, status: r.status, mine: r.user_id === m.user_id, type: r.media_type,
  by: r.user_id === m.user_id ? "You" : r.user_name, date: r.created_at,
});

// ─── requests board ─────────────────────────────────────────────────
async function search(_m: Member, body: Record<string, unknown>) {
  const q = clean(body.q, 80);
  if (q.length < 2) return reply(200, { results: [] });
  if (!TMDB_READ_TOKEN) return reply(500, { error: "Requests aren't set up yet." });
  const res = await tmdb(`/3/search/multi?query=${encodeURIComponent(q)}&include_adult=false&language=en-GB&page=1`);
  if (!res.ok) return reply(502, { error: "Search isn't working right now." });
  const { results } = await res.json() as { results: Array<Record<string, unknown>> };
  const lib = await libraryIndex().catch(() => ({} as Record<string, { id: string; name: string }>));
  const picked = results.filter((r) => r.media_type === "movie" || r.media_type === "tv").slice(0, 8);
  // Films that belong to a series (e.g. Lethal Weapon) offer "ask for the whole collection"
  const collections = await Promise.all(picked.map(async (r) => {
    if (r.media_type !== "movie") return null;
    const d = await tmdb(`/3/movie/${r.id}?language=en-GB`).then((x) => x.ok ? x.json() : null).catch(() => null) as
      { belongs_to_collection?: { id: number; name: string } | null } | null;
    return d?.belongs_to_collection ? { id: d.belongs_to_collection.id, name: clean(d.belongs_to_collection.name, 120) } : null;
  }));
  return reply(200, {
    results: picked.map((r, i) => {
      const type = r.media_type as "movie" | "tv";
      return {
        tmdb_id: r.id, media_type: type, title: String(r.title ?? r.name ?? ""),
        year: String(r.release_date ?? r.first_air_date ?? "").slice(0, 4) || null,
        poster: r.poster_path ?? null, have: !!lib[`${type}:${r.id}`], collection: collections[i],
      };
    }),
  });
}

async function request(m: Member, body: Record<string, unknown>) {
  if (body.media_type === "artist") return await requestArtist(m, body);
  const tmdbId = Number(body.tmdb_id);
  const type = body.media_type === "tv" ? "tv" : body.media_type === "movie" ? "movie" : body.media_type === "collection" ? "collection" : null;
  if (!Number.isInteger(tmdbId) || tmdbId <= 0 || !type) return reply(400, { error: "Pick a film or show from the search." });
  if (!TMDB_READ_TOKEN || !ADMIN_EMAIL) return reply(500, { error: "Requests aren't set up yet." });

  const since = new Date(Date.now() - 86400000).toISOString();
  const { count } = await db.from("deise_requests").select("id", { count: "exact", head: true }).eq("user_id", m.user_id).gte("created_at", since);
  if ((count ?? 0) >= 5) return reply(429, { error: "That's 5 requests today. Try again tomorrow." });

  const lib = await libraryIndex().catch(() => ({} as Record<string, { id: string; name: string }>));
  if (type !== "collection" && lib[`${type}:${tmdbId}`]) return reply(409, { error: "Good news: that's already in the Picture House." });

  const det = await tmdb(`/3/${type}/${tmdbId}?language=en-GB`);
  if (!det.ok) return reply(404, { error: "Couldn't find that title." });
  const d = await det.json() as Record<string, unknown>;
  let title = clean(d.title ?? d.name, 200), year = String(d.release_date ?? d.first_air_date ?? "").slice(0, 4) || null;
  let parts: number[] | null = null, missing = 0;
  if (type === "collection") {
    // Only films already released; unreleased ones get fetched when Radarr sees them on the list later
    const today = new Date().toISOString().slice(0, 10);
    const films = ((d.parts ?? []) as Array<{ id: number; release_date?: string }>)
      .filter((f) => f.release_date && f.release_date <= today)
      .sort((a, b) => String(a.release_date).localeCompare(String(b.release_date)));
    if (!films.length) return reply(404, { error: "That collection has no released films yet." });
    parts = films.map((f) => f.id);
    missing = parts.filter((id) => !lib[`movie:${id}`]).length;
    if (!missing) return reply(409, { error: "Good news: every film in that collection is already in the Picture House." });
    const y1 = String(films[0].release_date).slice(0, 4), y2 = String(films[films.length - 1].release_date).slice(0, 4);
    year = y1 === y2 ? y1 : `${y1}–${y2}`;
    title = clean(`${title} (${films.length} films)`, 200);
  }

  const key = randomToken();
  const { data: row, error } = await db.from("deise_requests").insert({
    user_id: m.user_id, user_name: m.user_name, tmdb_id: tmdbId, media_type: type, title, year,
    poster_path: typeof d.poster_path === "string" ? d.poster_path : null, decide_hash: await sha256(key), parts,
  }).select("id").single();
  if (error) {
    if (error.code === "23505") return reply(409, { error: "Someone has already asked for that one." });
    throw new Error(error.message);
  }

  const link = `${DECIDE_PAGE}?id=${row.id}&key=${key}`;
  await sendEmail(ADMIN_EMAIL, `Request: ${title}${year ? ` (${year})` : ""} from ${m.user_name}`, emailShell(`
<p><b>${escapeHtml(m.user_name)}</b> asked for <b>${escapeHtml(title)}</b>${year ? ` (${escapeHtml(year)})` : ""}, ${type === "collection" ? `a film collection: ${missing} of its films aren't in the Picture House yet` : type === "tv" ? "a TV show" : "a film"}.</p>
<p><a href="https://www.themoviedb.org/${type}/${tmdbId}" style="color:#f0d48a">See it on TMDb</a></p>
<p><a href="${link}" style="display:inline-block;background:#d6aa52;color:#2a0a0e;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold">Approve or decline</a></p>
<p style="font-size:13px;color:#d9c3a0">Approving adds it to the jellyfish list, and Radarr or Sonarr fetch it as usual.</p>`));
  return reply(200, { ok: true });
}

// A film or show goes on the list as itself; a collection adds each of its films not yet in the library
async function addToList(tmdbId: number, type: string, parts: number[] | null = null) {
  const token = await getSetting<string>("tmdb_list_token"), listId = await getSetting<string>("tmdb_list_id");
  if (!token || !listId) throw new Error("The jellyfish list isn't linked yet");
  let items = [{ media_type: type, media_id: tmdbId }];
  if (type === "collection") {
    const lib = await libraryIndex().catch(() => ({} as Record<string, { id: string; name: string }>));
    items = (parts ?? []).filter((id) => !lib[`movie:${id}`]).map((id) => ({ media_type: "movie", media_id: id }));
    if (!items.length) return;
  }
  const res = await tmdb(`/4/list/${encodeURIComponent(listId)}/items`, { method: "POST", body: JSON.stringify({ items }) }, token);
  const out = await res.json().catch(() => ({})) as { success?: boolean; results?: Array<{ success?: boolean; error?: string[] }> };
  const failed = (out.results ?? []).filter((r) => r.success === false && !(r.error ?? []).some((e) => /already/i.test(e)));
  if (!res.ok || failed.length) throw new Error(`TMDb list ${res.status}: ${JSON.stringify(out).slice(0, 300)}`);
}

// The owner's emailed link opens deisemedia.com/members/decide/, which calls these two (the key is the gate)
async function decideRow(body: Record<string, unknown>) {
  const id = Number(body.id), key = String(body.key ?? "");
  if (!Number.isInteger(id) || !/^[a-f0-9]{64}$/.test(key)) return null;
  const { data: r } = await db.from("deise_requests").select("*").eq("id", id).maybeSingle();
  if (!r || r.decide_hash !== await sha256(key)) return null;
  return r;
}

async function decideInfo(body: Record<string, unknown>) {
  const r = await decideRow(body);
  if (!r) return reply(404, { error: "This link doesn't match a request, or it has already been decided." });
  return reply(200, { title: r.title, year: r.year, poster: r.poster_path, by: r.user_name, type: r.media_type, tmdb_id: r.tmdb_id, mbid: r.mbid, status: r.status });
}

async function decideAct(body: Record<string, unknown>) {
  const r = await decideRow(body);
  if (!r) return reply(404, { error: "This link doesn't match a request, or it has already been decided." });
  if (r.status !== "asked") return reply(409, { error: `Already marked ${r.status}.` });
  if (body.choice === "approve") {
    // Artists need no call out: Lidarr reads the approved artists from this function's list
    if (r.media_type !== "artist") {
      try { await addToList(r.tmdb_id, r.media_type, r.parts); }
      catch (e) {
        await logError("approve", r.user_name, String(e));
        return reply(502, { error: "It wasn't added to the jellyfish list, so nothing was changed. Link the list from the Projectionist card on the members' page, then open this link again." });
      }
    }
    await db.from("deise_requests").update({ status: "approved", decided_at: new Date().toISOString(), decide_hash: null }).eq("id", r.id);
    return reply(200, { ok: true, status: "approved" });
  }
  if (body.choice === "decline") {
    await db.from("deise_requests").update({ status: "declined", decided_at: new Date().toISOString(), decide_hash: null }).eq("id", r.id);
    return reply(200, { ok: true, status: "declined" });
  }
  return reply(400, { error: "Unknown choice." });
}

// ─── Déise Sounds: the Music library, record of the week, artist requests ─
async function musicLibraryId(): Promise<string | null> {
  const cached = await getSetting<{ at: number; id: string | null }>("music_library");
  if (cached && Date.now() - cached.at < 24 * 3600000) return cached.id;
  const res = await jf("/Library/VirtualFolders");
  if (!res.ok) throw new Error(`virtual folders ${res.status}`);
  const folders = await res.json() as Array<{ ItemId: string; Name: string; CollectionType?: string }>;
  const id = folders.find((f) => f.CollectionType === "music")?.ItemId ?? null;
  await setSetting("music_library", { at: Date.now(), id });
  return id;
}

// MusicBrainz ids and lower-case names of the album artists on the shelves (cached for 6 hours)
type MusicIndex = { at: number; mbids: string[]; names: string[] };
const musicIndex = () => keptList<MusicIndex>("music_index", readMusicIndex);
async function readMusicIndex(): Promise<MusicIndex> {
  const lib = await musicLibraryId();
  const res = await jf(`/Artists/AlbumArtists?Fields=ProviderIds&EnableImages=false&EnableUserData=false${lib ? `&ParentId=${lib}` : ""}`);
  if (!res.ok) throw new Error(`album artists ${res.status}`);
  const { Items } = await res.json() as { Items: JfItem[] };
  const out = { at: Date.now(), mbids: [] as string[], names: [] as string[] };
  for (const i of Items) {
    const id = i.ProviderIds?.MusicBrainzArtist;
    if (id) out.mbids.push(id.toLowerCase());
    out.names.push(i.Name.toLowerCase());
  }
  await setSetting("music_index", out);
  bigCache.delete("music_index");
  return out;
}
const onShelves = (idx: { mbids: string[]; names: string[] } | null, mbid: string, name: string) =>
  !!idx && (idx.mbids.includes(mbid) || idx.names.includes(name.toLowerCase()));

const album = (i: JfItem) => ({ id: i.Id, name: i.Name, artist: i.AlbumArtist ?? null, year: i.ProductionYear ?? null });

// 1) an album in the "Record of the week" collection, 2) otherwise one album from the shelves, the same all week
const recordOfWeek = (lib: string) => remember(`record_now:${lib}`, 10 * 60e3, () => recordNow(lib));
async function recordNow(lib: string) {
  let pick: string | null = null, why = "This week's pick from the shelves";
  const box = await jf(`/Items?Recursive=true&IncludeItemTypes=BoxSet&SearchTerm=${encodeURIComponent(RECORD_COLLECTION)}`);
  if (box.ok) {
    const set = (await box.json() as { Items: JfItem[] }).Items.find((i) => i.Name.toLowerCase() === RECORD_COLLECTION.toLowerCase());
    if (set) {
      const inside = await jf(`/Items?ParentId=${set.Id}&IncludeItemTypes=MusicAlbum&Limit=1`);
      if (inside.ok) { const a = (await inside.json() as { Items: JfItem[] }).Items[0]; if (a) { pick = a.Id; why = "Chosen by the projectionist"; } }
    }
  }
  if (!pick) {
    const week = isoWeek();
    const cached = await getSetting<{ week: string; id: string }>("record");
    if (cached?.week === week) pick = cached.id;
    else {
      const base = `/Items?ParentId=${lib}&Recursive=true&IncludeItemTypes=MusicAlbum&SortBy=SortName&EnableImages=false&EnableUserData=false`;
      const head = await jf(`${base}&Limit=0`);
      const total = head.ok ? ((await head.json()) as { TotalRecordCount?: number }).TotalRecordCount ?? 0 : 0;
      if (total) {
        const at = parseInt((await sha256(`record:${week}`)).slice(0, 8), 16) % total;
        const one = await jf(`${base}&StartIndex=${at}&Limit=1`);
        const a = one.ok ? (await one.json() as { Items: JfItem[] }).Items[0] : null;
        if (a) { pick = a.Id; await setSetting("record", { week, id: pick }); }
      }
    }
  }
  if (!pick) return null;
  const res = await jf(`/Items?Ids=${encodeURIComponent(pick)}&Fields=ChildCount&EnableUserData=false`);
  const i = res.ok ? (await res.json() as { Items: JfItem[] }).Items[0] : null;
  if (!i) return null;
  return { ...album(i), tracks: i.ChildCount ?? null, minutes: i.RunTimeTicks ? Math.round(i.RunTimeTicks / 600000000) : null, why };
}

async function lidarrListKey() {
  let k = await getSetting<string>("lidarr_list_key");
  if (!k) { k = randomToken(); await setSetting("lidarr_list_key", k); }
  return k;
}

// The key the server's music scan (music_facts.py --set-key) uses to send its measurements
async function factsKey() {
  let k = await getSetting<string>("music_facts_key");
  if (!k) { k = randomToken(); await setSetting("music_facts_key", k); }
  return k;
}

async function music(m: Member) {
  const lib = await musicLibraryId();
  if (!lib) return null;
  const [recentRes, record, open, listKey, scanKey, list] = await Promise.all([
    within(PIECE_WAIT, jf(`/Users/${m.user_id}/Items?ParentId=${lib}&Recursive=true&IncludeItemTypes=MusicAlbum&SortBy=DateCreated&SortOrder=Descending&Limit=16&EnableUserData=false`), null),
    within(PIECE_WAIT, recordOfWeek(lib).catch(async (e) => { await logError("record", m.user_name, String(e)); return null; }), null),
    getSetting<boolean>("music_requests_open"),
    m.is_admin ? lidarrListKey() : Promise.resolve(null),
    m.is_admin ? factsKey() : Promise.resolve(null),
    // the version of the night's song list, so the page knows whether its copy is current
    db.from("deise_music_list").select("ver").eq("id", 1).maybeSingle().then((r) => r.data?.ver ?? null, () => null),
  ]);
  const recent = recentRes?.ok ? (await recentRes.json() as { Items: JfItem[] }).Items.map(album) : [];
  return {
    library: lib, record, recent,
    requestsOpen: open !== false,
    listVer: list,
    // Admins only: the address to paste into Lidarr → Settings → Import Lists → Custom List
    lidarrList: listKey ? `${env("SUPABASE_URL")}/functions/v1/deise-members?lidarr=${listKey}` : undefined,
    // Admins only: pasted into `music_facts.py --set-key` on the server
    factsKey: scanKey ?? undefined,
  };
}

// MusicBrainz often answers 503 to the shared Supabase servers (it limits each address
// to about one request a second), so try twice, and let the member's own browser do the
// search when it can (it sends the artists it found as `artists`).
async function mb(path: string) {
  const go = () => fetch(`https://musicbrainz.org/ws/2${path}`, { headers: { "User-Agent": MB_AGENT, "Accept": "application/json" }, signal: AbortSignal.timeout(8000) });
  let res = await go().catch(() => null);
  if (!res?.ok) { await new Promise((r) => setTimeout(r, 1200)); res = await go().catch(() => null); }
  return res ?? new Response(null, { status: 503 });
}

type MbArtist = { id: string; name: string; score?: number; disambiguation?: string; country?: string; type?: string };
const fromBrowser = (v: unknown): MbArtist[] | null => Array.isArray(v)
  ? v.slice(0, 10).map((a) => a as Record<string, unknown>).filter((a) => MBID.test(String(a?.id ?? "").toLowerCase()) && clean(a?.name, 120))
    .map((a) => ({ id: String(a.id).toLowerCase(), name: clean(a.name, 120), score: Number(a.score ?? 100), disambiguation: clean(a.disambiguation, 80), country: clean(a.country, 4) || undefined, type: clean(a.type, 20) || undefined }))
  : null;

async function musicSearch(_m: Member, body: Record<string, unknown>) {
  const q = clean(body.q, 80);
  if (q.length < 2) return reply(200, { results: [] });
  let artists = fromBrowser(body.artists);
  if (!artists) {
    const res = await mb(`/artist?query=${encodeURIComponent(q)}&limit=10&fmt=json`);
    if (!res.ok) { console.log("music-search: MusicBrainz", res.status); return reply(502, { error: "Search isn't working right now. Try again in a minute." }); }
    artists = ((await res.json()) as { artists?: MbArtist[] }).artists ?? [];
  }
  const [idx, open] = await Promise.all([
    musicIndex().catch(() => null),
    db.from("deise_requests").select("mbid").eq("media_type", "artist").in("status", ["asked", "approved"]),
  ]);
  const asked = new Set((open.data ?? []).map((r) => r.mbid));
  return reply(200, {
    results: artists.filter((a) => (a.score ?? 100) >= 50).slice(0, 8).map((a) => ({
      mbid: a.id, name: clean(a.name, 120), disambiguation: clean(a.disambiguation, 80) || null,
      country: a.country ?? null, type: a.type ?? null, have: onShelves(idx, a.id, a.name), asked: asked.has(a.id),
    })),
  });
}

async function requestArtist(m: Member, body: Record<string, unknown>) {
  const mbid = String(body.mbid ?? "").toLowerCase();
  if (!MBID.test(mbid)) return reply(400, { error: "Pick an artist from the search." });
  if (!ADMIN_EMAIL) return reply(500, { error: "Requests aren't set up yet." });
  if ((await getSetting<boolean>("music_requests_open")) === false) return reply(403, { error: "Music requests are closed for now." });

  const since = new Date(Date.now() - 86400000).toISOString();
  const { count } = await db.from("deise_requests").select("id", { count: "exact", head: true }).eq("user_id", m.user_id).gte("created_at", since);
  if ((count ?? 0) >= 5) return reply(429, { error: "That's 5 requests today. Try again tomorrow." });

  // Check the artist with MusicBrainz; if it's too busy, use what the member's search found
  const det = await mb(`/artist/${mbid}?fmt=json`);
  const hint = fromBrowser([{ ...(body.hint as Record<string, unknown> ?? {}), id: mbid }])?.[0];
  if (det.status === 404 || det.status === 400) return reply(404, { error: "Couldn't find that artist." });
  const a = det.ok ? await det.json() as { name?: string; disambiguation?: string; country?: string } : hint;
  if (!a) return reply(502, { error: "Search isn't working right now. Try again in a minute." });
  const name = clean(a.name, 200);
  if (!name) return reply(404, { error: "Couldn't find that artist." });
  if (onShelves(await musicIndex().catch(() => null), mbid, name)) return reply(409, { error: "Good news: they're already on the shelves." });

  const key = randomToken();
  const { data: row, error } = await db.from("deise_requests").insert({
    user_id: m.user_id, user_name: m.user_name, tmdb_id: null, mbid, media_type: "artist", title: name,
    year: null, poster_path: null, decide_hash: await sha256(key),
  }).select("id").single();
  if (error) {
    if (error.code === "23505") return reply(409, { error: "Someone has already asked for them." });
    throw new Error(error.message);
  }

  const about = [clean(a.disambiguation, 80), a.country ?? ""].filter(Boolean).join(", ");
  const link = `${DECIDE_PAGE}?id=${row.id}&key=${key}`;
  await sendEmail(ADMIN_EMAIL, `Music request: ${name} from ${m.user_name}`, emailShell(`
<p><b>${escapeHtml(m.user_name)}</b> asked for the artist <b>${escapeHtml(name)}</b>${about ? ` (${escapeHtml(about)})` : ""} for Déise Sounds.</p>
<p><a href="https://musicbrainz.org/artist/${mbid}" style="color:#f0d48a">See them on MusicBrainz</a></p>
<p><a href="${link}" style="display:inline-block;background:#d6aa52;color:#2a0a0e;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold">Approve or decline</a></p>
<p style="font-size:13px;color:#d9c3a0">Approving puts them on the Lidarr list: Lidarr fetches their studio albums, and new albums as they come out.</p>`));
  return reply(200, { ok: true });
}

// Lidarr's Custom List reads this: the artists approved for Déise Sounds
async function lidarrList(given: string) {
  const key = await getSetting<string>("lidarr_list_key");
  if (!key || !/^[a-f0-9]{64}$/.test(given) || await sha256(given) !== await sha256(key)) return reply(404, { error: "Not found." });
  const { data } = await db.from("deise_requests").select("mbid").eq("media_type", "artist").in("status", ["approved", "ready"]);
  const list = [...new Set((data ?? []).map((r) => r.mbid).filter(Boolean))].map((id) => ({ MusicBrainzId: id }));
  return new Response(JSON.stringify(list), { status: 200, headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

// ─── music facts (BPM, beats, loudness, key) from the server's scan ──
const num = (v: unknown, lo: number, hi: number) => {
  const n = typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n >= lo && n <= hi ? n : null;
};

// v7 scan extras: e = energy 1-10, s = steady beat, w = wander ms, kf = key detector, a/t/g = artist, title
// and genre as tagged, sec = sections in bars from the first downbeat {n, i, o, d[], b[]}
const int = (v: unknown, lo: number, hi: number) => { const n = num(v, lo, hi); return n === null ? null : Math.round(n); };
const txt = (v: unknown, max: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null;
function cleanExtra(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const x = v as Record<string, unknown>, out: Record<string, unknown> = {};
  const e = int(x.e, 1, 10); if (e !== null) out.e = e;
  if (typeof x.s === "boolean") out.s = x.s;
  const w = num(x.w, 0, 5000); if (w !== null) out.w = Math.round(w * 10) / 10;
  if (x.kf === "ess" || x.kf === "np") out.kf = x.kf;
  for (const [f, max] of [["a", 160], ["t", 200], ["g", 120]] as const) { const t = txt(x[f], max); if (t) out[f] = t; }
  const sc = x.sec as Record<string, unknown> | undefined;
  if (sc && typeof sc === "object" && !Array.isArray(sc)) {
    const sec: Record<string, unknown> = {};
    for (const f of ["n", "i", "o"]) { const n = int(sc[f], 0, 4000); if (n !== null) sec[f] = n; }
    for (const f of ["d", "b"]) {
      if (Array.isArray(sc[f])) sec[f] = (sc[f] as unknown[]).map((n) => int(n, 0, 4000)).filter((n) => n !== null).slice(0, 40);
    }
    if (Object.keys(sec).length) out.sec = sec;
  }
  return Object.keys(out).length ? out : null;
}

// music_facts.py --upload --go: rows of [k, len, bpm, bpmc, beat, bar, lufs, in, out, end, key, keyc, energy, wave, extra]
async function factsUpload(body: Record<string, unknown>) {
  const given = String(body.key ?? "");
  const key = await getSetting<string>("music_facts_key");
  if (!key || !/^[a-f0-9]{64}$/.test(given) || await sha256(given) !== await sha256(key)) return reply(403, { error: "Wrong key." });
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 500) : [];
  const out = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 13) continue;
    const k = String(r[0] ?? "");
    const len = num(r[1], 1, 7200), bpm = num(r[2], 40, 250);
    if (!/^[a-z0-9]{0,120}\|[a-z0-9]{1,160}$/.test(k) || len === null || bpm === null) continue;
    const mkey = typeof r[10] === "string" && /^(1[0-2]|[1-9])[AB]$/.test(r[10]) ? r[10] : null;
    const en = num(r[12], 0, 100);
    const row = {
      k, len: Math.round(len), bpm, bpm_conf: num(r[3], 0, 1), beat: num(r[4], 0, 7200), bar: num(r[5], 0, 7200),
      lufs: num(r[6], -70, 5), lead_in: num(r[7], 0, 7200), outro: num(r[8], 0, 7200), ends: num(r[9], 0, 7200),
      mkey, key_conf: num(r[11], 0, 1), energy: en === null ? null : Math.round(en),
      wave: typeof r[13] === "string" && /^[0-9a-z]{20,800}$/.test(r[13]) ? r[13] : null,
      extra: cleanExtra(r[14]),
      updated_at: new Date().toISOString(),
    };
    out.set(`${k}|${row.len}`, row);
  }
  if (out.size) {
    const { error } = await db.from("deise_music_facts").upsert([...out.values()], { onConflict: "k,len" });
    if (error) throw new Error(error.message);
  }
  return reply(200, { ok: true, saved: out.size, waves: [...out.values()].filter((r) => r.wave).length,
    extras: [...out.values()].filter((r) => r.extra).length });
}

// The detailed 3-band waveforms from music_facts.py --waves (migration 20261221020000): rows of
// [songKey, length, slices], 10 slices a second, 2 base64url characters each (15 minutes at most)
const W3_RE = /^[A-Za-z0-9_-]{20,18000}$/;
async function wavesUpload(body: Record<string, unknown>) {
  const given = String(body.key ?? "");
  const key = await getSetting<string>("music_facts_key");
  if (!key || !/^[a-f0-9]{64}$/.test(given) || await sha256(given) !== await sha256(key)) return reply(403, { error: "Wrong key." });
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 200) : [];
  const out = new Map<string, { k: string; len: number; w: string; updated_at: string }>();
  for (const r of rows) {
    if (!Array.isArray(r) || r.length < 3) continue;
    const k = String(r[0] ?? ""), len = num(r[1], 1, 7200), w = String(r[2] ?? "");
    if (!KEY_RE.test(k) || len === null || !W3_RE.test(w) || w.length % 2) continue;
    out.set(`${k}|${Math.round(len)}`, { k, len: Math.round(len), w, updated_at: new Date().toISOString() });
  }
  if (out.size) {
    const { error } = await db.from("deise_music_waves").upsert([...out.values()], { onConflict: "k,len" });
    if (error) throw new Error(error.message);
  }
  return reply(200, { ok: true, saved: out.size });
}

// The jukebox asks for the songs it is about to play or choose from (by songKey)
// One song's loudness sketch, for the DJ decks' track picture (kept out of music-facts: it's 400 characters a song)
// ─── the whole music library as one list, built at night (migration 20261220220000) ─────────
// Jellyfin on the seedbox answers an unsorted page of 1,000 songs in one or two seconds, but a
// search, a random pick or a sorted page of the same size takes 10-60 s. So once a night the
// database (pg_cron) asks for steps here: pages of songs, albums and artists are read and kept,
// then packed into one compressed list. Members' browsers download it once (about a megabyte)
// and search, shuffle and pick songs themselves; Jellyfin only plays them.
type ListState = { build: string; kind: "songs" | "albums" | "artists" | "pack"; next: number; part: number; started: number; done?: boolean; at?: number };
// (a page of artists once took 54 s; the database waits up to 150 s for a step)
const LIST_PAGE = 1000, LIST_BUDGET = 45e3, LIST_PAGE_WAIT = 90e3, LIST_EVERY = 20 * 3600e3;
const LIST_KINDS = ["songs", "albums", "artists", "pack"] as const;
type JfSong = JfItem & { AlbumId?: string; ArtistItems?: Array<{ Id: string; Name: string }>; AlbumArtists?: Array<{ Id: string; Name: string }>;
  IndexNumber?: number; ParentIndexNumber?: number; PremiereDate?: string };
// (an untagged file can carry year 1, from a PremiereDate of 0001-01-01)
const yearOf = (i: JfSong) => { const y = i.ProductionYear || (i.PremiereDate ? +i.PremiereDate.slice(0, 4) : 0) || 0; return y >= 1900 && y <= 2100 ? y : 0; };

function listPath(kind: string, lib: string, start: number) {
  const page = `StartIndex=${start}&Limit=${LIST_PAGE}&EnableUserData=false&EnableTotalRecordCount=false`;
  if (kind === "songs") return `/Items?ParentId=${lib}&Recursive=true&IncludeItemTypes=Audio&EnableImages=false&Fields=Genres,ProductionYear,PremiereDate&${page}`;
  if (kind === "albums") return `/Items?ParentId=${lib}&Recursive=true&IncludeItemTypes=MusicAlbum&EnableImageTypes=Primary&ImageTypeLimit=1&Fields=ProductionYear,Genres&${page}`;
  return `/Artists?ParentId=${lib}&EnableImages=false&Fields=Genres&${page}`;
}
// one page, made small: only what the Sounds page uses
function listRows(kind: string, items: JfSong[]) {
  if (kind === "songs") return items.map((i) => [i.Id, i.Name ?? "", i.AlbumId ?? "", (i.ArtistItems ?? []).map((a) => [a.Id, a.Name]),
    (i.AlbumArtist ?? "").trim(), Math.round((i.RunTimeTicks ?? 0) / 1e6) / 10, i.IndexNumber ?? 0, i.ParentIndexNumber ?? 0, yearOf(i), i.Genres ?? []]);
  if (kind === "albums") return items.map((i) => [i.Id, i.Name ?? "", (i.AlbumArtist ?? "").trim(), yearOf(i), i.ImageTags?.Primary ? 1 : 0,
    (i.AlbumArtists ?? []).map((a) => [a.Id, a.Name]), i.Genres ?? []]);
  return items.filter((i) => i.Genres?.length).map((i) => [i.Id, i.Name ?? "", i.Genres]);
}

async function musicListStep(body: Record<string, unknown>) {
  const given = String(body.key ?? "");
  const key = await getSetting<string>("music_list_cron");
  if (!key || !/^[a-f0-9]{64}$/.test(given) || await sha256(given) !== await sha256(key)) return reply(403, { error: "Wrong key." });
  const t0 = Date.now();
  const lib = await musicLibraryId();
  if (!lib) return reply(200, { done: true, why: "no music library" });
  let st = await getSetting<ListState>("music_list_build");
  if (!st || st.done) {
    const { data: cur } = await db.from("deise_music_list").select("built_at").eq("id", 1).maybeSingle();
    if (cur && Date.now() - new Date(cur.built_at).getTime() < LIST_EVERY) return reply(200, { done: true, idle: true });
    st = { build: Date.now().toString(36), kind: "songs", next: 0, part: 0, started: Date.now() };
    await db.from("deise_music_list_parts").delete().neq("build", st.build);
    await setSetting("music_list_build", st);
  }
  let pages = 0;
  while (st.kind !== "pack" && Date.now() - t0 < LIST_BUDGET) {
    const res = await jf(listPath(st.kind, lib, st.next), { signal: AbortSignal.timeout(LIST_PAGE_WAIT) });
    if (!res.ok) throw new Error(`music list ${st.kind} ${res.status}`);
    const items = ((await res.json()) as { Items?: JfSong[] }).Items ?? [];
    const { error } = await db.from("deise_music_list_parts").upsert({ build: st.build, kind: st.kind, part: st.part, rows: listRows(st.kind, items) });
    if (error) throw new Error(error.message);
    pages++;
    if (items.length < LIST_PAGE) st = { ...st, kind: LIST_KINDS[LIST_KINDS.indexOf(st.kind) + 1], next: 0, part: 0 };
    else st = { ...st, next: st.next + items.length, part: st.part + 1 };
    await setSetting("music_list_build", st);
  }
  // packing gets a step of its own, with the whole time budget
  if (st.kind !== "pack" || pages) return reply(200, { done: false, kind: st.kind, next: st.next, pages, ms: Date.now() - t0 });
  const packed = await packMusicList(st.build, lib);
  await db.from("deise_music_list_parts").delete().eq("build", st.build);
  await setSetting("music_list_build", { ...st, done: true, at: Date.now() });
  console.log(`music list ${packed.ver}: ${packed.songs} songs, ${packed.albums} albums, ${packed.bytes} bytes, built in ${Math.round((Date.now() - st.started) / 1000)} s`);
  return reply(200, { done: true, ...packed });
}

async function packMusicList(build: string, lib: string) {
  const part = async (kind: string) => {
    const { data, error } = await db.from("deise_music_list_parts").select("rows").eq("build", build).eq("kind", kind).order("part");
    if (error) throw new Error(error.message);
    return (data ?? []).flatMap((r) => r.rows as unknown[][]);
  };
  const [songs, albums, artists] = [await part("songs"), await part("albums"), await part("artists")];
  // genres and artists are written once and pointed at by number
  const gIx = new Map<string, number>(), g: string[] = [];
  const gid = (name: string) => { let i = gIx.get(name); if (i === undefined) { i = g.length; g.push(name); gIx.set(name, i); } return i; };
  const aIx = new Map<string, number>(), ar: unknown[][] = [];
  const aid = (id: string, name: string) => { let i = aIx.get(id); if (i === undefined) { i = ar.length; ar.push([id, name, []]); aIx.set(id, i); } return i; };
  const al: unknown[][] = [], alIx = new Map<string, number>();
  for (const [id, name, aa, year, img, aas, genres] of albums as [string, string, string, number, number, [string, string][], string[]][]) {
    if (alIx.has(id)) continue;
    alIx.set(id, al.length);
    al.push([id, name, aa, year, img, aas.map(([i, n]) => aid(i, n)), genres.map(gid)]);
  }
  const s: unknown[][] = [], seen = new Set<string>();
  for (const [id, name, albumId, arts, aa, secs, n, disc, year, genres] of songs as [string, string, string, [string, string][], string, number, number, number, number, string[]][]) {
    if (seen.has(id)) continue;
    seen.add(id);
    s.push([id, name, alIx.get(albumId) ?? -1, arts.map(([i, nm]) => aid(i, nm)), secs, n, disc, year, genres.map(gid), arts.length ? "" : aa]);
  }
  // artists' own genres (Jellyfin fills them from MusicBrainz/AudioDB), for songs that have none
  for (const [id, , genres] of artists as [string, string, string[]][]) {
    const i = aIx.get(id);
    if (i !== undefined) ar[i][2] = genres.map(gid);
  }
  // the version comes from the contents, so a night with no new music changes nothing for the browsers
  const body = JSON.stringify({ lib, g, ar, al, s });
  const ver = `${(await sha256(body)).slice(0, 12)}-${s.length}`;
  const json = `{"v":1,"ver":"${ver}","at":${Date.now()},${body.slice(1)}`;
  const gz = new Uint8Array(await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer());
  let bin = "";
  for (let i = 0; i < gz.length; i += 0x8000) bin += String.fromCharCode(...gz.subarray(i, i + 0x8000));
  const { error } = await db.from("deise_music_list").upsert({ id: 1, ver, songs: s.length, albums: al.length, built_at: new Date().toISOString(), gz: btoa(bin) });
  if (error) throw new Error(error.message);
  return { ver, songs: s.length, albums: al.length, bytes: gz.length };
}

// The list for a member's browser: a small JSON answer when it already has this version (or there's
// none yet); otherwise the compressed list itself (about 2 MB for 42,000 songs), as plain bytes that
// the page unpacks (DecompressionStream), so nothing on the way re-encodes it.
async function musicList(body: Record<string, unknown>) {
  const { data: head } = await db.from("deise_music_list").select("ver").eq("id", 1).maybeSingle();
  if (!head) return reply(200, { none: true });
  if (typeof body.ver === "string" && body.ver === head.ver) return reply(200, { same: true, ver: head.ver });
  const { data } = await db.from("deise_music_list").select("gz").eq("id", 1).maybeSingle();
  const bin = atob(String(data?.gz ?? ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { status: 200, headers: { ...cors, "Content-Type": "application/octet-stream", "Cache-Control": "no-store" } });
}

// ── the Auto DJ's lessons (21 Dec 2026): what each member's own mixing, votes and skips taught it ──
// dj-learn { lessons: [{ lid, ...lesson }] } adds or replaces (same lid) up to 50 at a time;
// dj-lessons returns the member's newest 3,000. A lesson is a small object of short fields; anything
// else is dropped, so the table only ever holds what the page's learner reads.
const LESSON_NUM = ["at", "out", "in", "bars", "secs", "v", "after"];
const LESSON_STR = ["a", "b", "aa", "ba"];
function cleanLesson(x: Record<string, unknown>): Record<string, unknown> | null {
  const t = x.t;
  if (t !== "mix" && t !== "vote" && t !== "skip") return null;
  const o: Record<string, unknown> = { t };
  for (const k of LESSON_STR) if (typeof x[k] === "string") o[k] = (x[k] as string).slice(0, 200);
  for (const k of LESSON_NUM) if (typeof x[k] === "number" && isFinite(x[k] as number)) o[k] = Math.round((x[k] as number) * 100) / 100;
  if (typeof x.bass === "boolean") o.bass = x.bass;
  if (typeof x.during === "boolean") o.during = x.during;
  if (!o.a || !o.b) return null;
  return o;
}
async function djLearn(m: Member, body: Record<string, unknown>) {
  const list = Array.isArray(body.lessons) ? body.lessons.slice(0, 50) : [];
  const rows = [];
  for (const x of list) {
    if (!x || typeof x !== "object") continue;
    const lid = typeof (x as Record<string, unknown>).lid === "string" ? ((x as Record<string, unknown>).lid as string).slice(0, 60) : "";
    const lesson = cleanLesson(x as Record<string, unknown>);
    if (!lid || !lesson) continue;
    rows.push({ user_id: m.user_id, lid, lesson });
  }
  if (!rows.length) return reply(200, { saved: 0 });
  const { error } = await db.from("deise_dj_lessons").upsert(rows, { onConflict: "user_id,lid" });
  if (error) return reply(500, { error: "Couldn't save the DJ's lessons." });
  return reply(200, { saved: rows.length });
}
async function djForget(m: Member) {
  const { error } = await db.from("deise_dj_lessons").delete().eq("user_id", m.user_id);
  return reply(error ? 500 : 200, error ? { error: "Couldn't forget the lessons." } : { forgotten: true });
}
async function djLessons(m: Member) {
  const { data, error } = await db.from("deise_dj_lessons").select("lid, lesson").eq("user_id", m.user_id).order("id", { ascending: false }).limit(3000);
  if (error) return reply(200, { lessons: [], missing: true });
  return reply(200, { lessons: (data || []).map((r: { lid: string; lesson: Record<string, unknown> }) => ({ lid: r.lid, ...r.lesson })) });
}

async function musicWave(body: Record<string, unknown>) {
  const k = String(body.k ?? ""), len = num(body.len, 1, 7200);
  if (!/^[a-z0-9]{0,120}\|[a-z0-9]{1,160}$/.test(k)) return reply(400, { error: "Which song?" });
  const { data, error } = await db.from("deise_music_facts").select("len,wave").eq("k", k).not("wave", "is", null);
  if (error) throw new Error(error.message);
  const rows = data ?? [];
  const near = <T extends { len: number }>(list: T[]) => list.filter((r) => len === null || Math.abs(r.len - len) <= 3)
    .sort((a, b) => Math.abs(a.len - (len ?? a.len)) - Math.abs(b.len - (len ?? b.len)))[0];
  const best = near(rows);
  // the detailed 3-band waveform, once the scan has made one (an older database without the table: none)
  const w3q = await db.from("deise_music_waves").select("len,w").eq("k", k);
  const w3 = w3q.error ? null : near(w3q.data ?? []);
  return reply(200, { wave: best?.wave ?? null, w3: w3?.w ?? null, w3len: w3?.len ?? null });
}
// The beat through a song, from its track picture (200 slices, 2 base-36 letters each: level, bass):
// bc = the share of the song (first and last 5% left out) where the bass is at least 0.6 of its usual
// level, bg = the longest stretch without it, both in %. Owner, 30 Dec: "the beat is everything"; in his
// votes, pairs where a record loses its bass for over a fifth of its length were 27% good, against 53%.
function beatShape(wave: unknown): { bc: number | null; bg: number | null } {
  if (typeof wave !== "string" || wave.length < 40) return { bc: null, bg: null };
  const bs: number[] = [];
  for (let i = 0; i + 1 < wave.length; i += 2) bs.push(parseInt(wave[i + 1], 36) || 0);
  const n = bs.length, body = bs.slice(Math.floor(n * 0.05), Math.ceil(n * 0.95));
  const m = [...body].sort((x, y) => x - y)[Math.floor(body.length / 2)] || 0;
  if (!m) return { bc: 0, bg: 100 };
  let gap = 0, cur = 0, on = 0;
  for (const x of body) { if (x >= 0.6 * m) { on++; cur = 0; } else gap = Math.max(gap, ++cur); }
  return { bc: Math.round(on / body.length * 100), bg: Math.round(gap / body.length * 100) };
}
async function musicFacts(body: Record<string, unknown>) {
  const keys = [...new Set((Array.isArray(body.keys) ? body.keys : []).map(String).filter((k) => KEY_RE.test(k)))].slice(0, 400);
  const facts: unknown[] = [], fixes: unknown[] = [];
  for (let i = 0; i < keys.length; i += 80) {
    const part = keys.slice(i, i + 80);
    const [f, x] = await Promise.all([
      db.from("deise_music_facts").select("k,len,bpm,bpm_conf,beat,bar,lufs,lead_in,outro,ends,mkey,key_conf,energy,extra,wave").in("k", part),
      db.from("deise_music_fix").select(FIX_COLS).in("k", part),
    ]);
    if (f.error) throw new Error(f.error.message);
    for (const r of f.data ?? []) {
      // the jukebox only needs these from the extras (names and genre stay on the server)
      const e = (r.extra ?? {}) as Record<string, unknown>;
      facts.push({ ...r, extra: undefined, wave: undefined, ...beatShape(r.wave), e10: e.e ?? null, steady: e.s ?? null, sec: e.sec ?? null, kf: e.kf ?? null });
    }
    if (!x.error) for (const r of x.data ?? []) fixes.push(r);
  }
  return reply(200, { facts, fixes });
}

// ─── Auto DJ styles and the Track Check page (hand fixes) ──────────
const KEY_RE = /^[a-z0-9]{0,120}\|[a-z0-9]{1,160}$/;
const FIX_COLS = "k,bpm,bar,mkey,energy,style,style2,cue_in,cue_out,steady,checked,skip";
// Starter styles (the owner edits them on the Track Check page). near = styles it blends into directly,
// half = shares a half/double-time pulse with the other half styles, bpm = usual range, e = typical energy 1-10,
// g = words in a song's genre tag that suggest this style (used until a style is set by hand)
const DEFAULT_STYLES = [
  { id: "house", name: "House", near: ["french-house", "disco", "tech-house", "funk", "garage"], bpm: [118, 128], e: 6, g: "house|deep house|vocal house|acid house|progressive house|garage house|hip house" },
  { id: "french-house", name: "French house", near: ["house", "disco", "funk", "electronica"], bpm: [110, 128], e: 6, g: "french house|filter house|french touch" },
  { id: "disco", name: "Disco", near: ["house", "french-house", "funk", "soul", "pop"], bpm: [110, 130], e: 6, g: "disco|nu-disco|nu disco|hi-nrg|italo" },
  { id: "funk", name: "Funk", near: ["disco", "soul", "house", "hip-hop"], bpm: [95, 120], e: 6, g: "funk|boogie|p-funk" },
  { id: "soul", name: "Soul and R&B", near: ["funk", "disco", "hip-hop", "pop"], bpm: [70, 110], e: 4, g: "soul|r&b|rnb|rhythm and blues|motown|neo soul|neo-soul" },
  { id: "tech-house", name: "Tech house", near: ["house", "techno"], bpm: [122, 130], e: 7, g: "tech house|tech-house|minimal" },
  { id: "techno", name: "Techno", near: ["tech-house", "trance"], bpm: [125, 140], e: 8, g: "techno|industrial techno|detroit" },
  { id: "trance", name: "Trance", near: ["techno", "dance"], bpm: [128, 140], e: 8, g: "trance|psytrance|goa|hard trance" },
  { id: "garage", name: "UK garage", near: ["house", "dnb", "hip-hop"], bpm: [128, 140], e: 7, g: "uk garage|2-step|2 step|speed garage|grime" },
  { id: "dnb", name: "Drum and bass", near: ["breaks", "garage"], half: true, bpm: [160, 178], e: 8, g: "drum and bass|drum & bass|drum n bass|dnb|jungle|liquid funk" },
  { id: "breaks", name: "Breaks and big beat", near: ["electronica", "dnb", "hip-hop", "dance"], bpm: [120, 140], e: 7, g: "big beat|breakbeat|breaks|nu skool" },
  { id: "dance", name: "Dance", near: ["house", "pop", "trance", "breaks"], bpm: [118, 140], e: 7, g: "dance|eurodance|euro dance|edm|electro house|rave|hardcore" },
  { id: "electronica", name: "Electronica", near: ["breaks", "french-house", "chill", "dance"], bpm: [90, 130], e: 5, g: "electronica|electronic|idm|synthpop|synth-pop|electropop|new wave|electro" },
  { id: "hip-hop", name: "Hip-hop", near: ["funk", "soul", "garage", "breaks"], half: true, bpm: [80, 100], e: 6, g: "hip hop|hip-hop|rap|trap|gangsta|g-funk" },
  { id: "dubstep", name: "Dubstep and bass", near: ["dnb", "garage"], half: true, bpm: [135, 145], e: 8, g: "dubstep|bass music|grime" },
  { id: "pop", name: "Pop", near: ["dance", "disco", "rock", "soul"], bpm: [90, 130], e: 5, g: "pop|dance-pop|teen pop|europop" },
  { id: "rock", name: "Rock", near: ["indie", "pop"], bpm: [90, 160], e: 7, g: "rock|metal|punk|grunge|hard rock|classic rock" },
  { id: "indie", name: "Indie and alternative", near: ["rock", "electronica", "pop"], bpm: [90, 150], e: 6, g: "indie|alternative|britpop|shoegaze|post-punk" },
  { id: "reggae", name: "Reggae and dub", near: ["hip-hop", "chill"], half: true, bpm: [60, 90], e: 4, g: "reggae|dub|ska|dancehall|roots" },
  { id: "chill", name: "Chill", near: ["electronica", "reggae", "soul"], bpm: [70, 110], e: 3, g: "chill|ambient|downtempo|lounge|trip hop|trip-hop|chillout" },
  { id: "folk", name: "Folk, country and trad", near: ["rock", "pop"], bpm: [70, 140], e: 4, g: "folk|country|irish|celtic|traditional|bluegrass|americana|singer-songwriter" },
  { id: "jazz", name: "Jazz and blues", near: ["soul", "funk", "chill"], bpm: [60, 140], e: 4, g: "jazz|blues|swing|bebop" },
  { id: "classical", name: "Classical and film", near: ["chill"], bpm: [50, 140], e: 2, g: "classical|soundtrack|score|orchestral|opera|film" },
];

async function musicStyles() {
  const styles = await getSetting<unknown[]>("music_styles");
  const untagged = await getSetting<string>("music_untagged");
  // styles set per artist / per album on Track Check's "By artist" list (they beat genre guesses)
  const artists = await getSetting<Record<string, [string, string]>>("music_artist_styles");
  const albums = await getSetting<Record<string, string>>("music_album_styles");
  return reply(200, { styles: Array.isArray(styles) && styles.length ? styles : DEFAULT_STYLES, untagged: untagged ?? "guess",
    artists: artists ?? {}, albums: albums ?? {} });
}

// Track Check "By artist": set (or with null, remove) a style for whole artists and albums.
//   { artists: { "<artist key>": ["<style id>", "<Jellyfin artist id>"] | null }, albums: { "<album id>": "<style id>" | null } }
//   { reset: true } removes every artist and album style (songs go back to genre guesses; hand fixes stay)
const ARTIST_KEY_RE = /^[a-z0-9]{1,80}$/, STYLE_ID_RE = /^[a-z0-9-]{1,40}$/, JF_ID_RE = /^[a-f0-9]{32}$/;
async function artistStylesSave(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  if (body.reset === true) {
    await db.from("deise_settings").delete().in("key", ["music_artist_styles", "music_album_styles"]);
    return await musicStyles();
  }
  const artists = (await getSetting<Record<string, [string, string]>>("music_artist_styles")) ?? {};
  const albums = (await getSetting<Record<string, string>>("music_album_styles")) ?? {};
  const ain = (body.artists ?? {}) as Record<string, unknown>, bin = (body.albums ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(ain).slice(0, 5000)) {
    if (!ARTIST_KEY_RE.test(k)) continue;
    if (v === null) { delete artists[k]; continue; }
    if (!Array.isArray(v) || !STYLE_ID_RE.test(String(v[0]))) continue;
    artists[k] = [String(v[0]), JF_ID_RE.test(String(v[1] ?? "")) ? String(v[1]) : ""]
  }
  for (const [k, v] of Object.entries(bin).slice(0, 5000)) {
    if (!JF_ID_RE.test(k)) continue;
    if (v === null) { delete albums[k]; continue; }
    if (!STYLE_ID_RE.test(String(v))) continue;
    albums[k] = String(v)
  }
  if (Object.keys(artists).length > 20000 || Object.keys(albums).length > 20000) return reply(400, { error: "Too many." });
  await setSetting("music_artist_styles", artists);
  await setSetting("music_album_styles", albums);
  return await musicStyles();
}

// Track Check: every measured song in pages of 4000, compact: [k, len, bpm, bpm_conf, bar, mkey, key_conf, e10, steady, wander, artist, title, genre, sections?]
async function trackAll(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  const page = int(body.page, 0, 100) ?? 0, size = 4000;
  const rows: unknown[] = [];
  // PostgREST hands out at most 1000 rows a call
  for (let off = page * size; off < (page + 1) * size; off += 1000) {
    const { data, error } = await db.from("deise_music_facts").select("k,len,bpm,bpm_conf,bar,mkey,key_conf,extra")
      .order("k").order("len").range(off, off + 999);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) {
      const e = (r.extra ?? {}) as Record<string, unknown>;
      rows.push([r.k, r.len, r.bpm, r.bpm_conf, r.bar, r.mkey, r.key_conf, e.e ?? null, e.s ?? null, e.w ?? null, e.a ?? null, e.t ?? null, e.g ?? null, e.sec ? 1 : 0, e.kf ?? null]);
    }
    if ((data ?? []).length < 1000) {
      const fixes = page === 0 ? await allFixes() : undefined;
      return reply(200, { rows, more: false, fixes });
    }
  }
  return reply(200, { rows, more: true, fixes: page === 0 ? await allFixes() : undefined });
}
// Every measured song's tempo, for the Auto DJ to look across the whole library (owner, 30 Dec: picks
// came from too small a pool, so it jumped tempo). Any member: only [song key, length, BPM, beat
// confidence], 4,000 a page, plus the BPMs fixed by hand on page 0.
async function factsAll(body: Record<string, unknown>) {
  const page = int(body.page, 0, 100) ?? 0, size = 4000;
  const rows: unknown[] = [];
  let more = true;
  for (let off = page * size; off < (page + 1) * size; off += 1000) {
    const { data, error } = await db.from("deise_music_facts").select("k,len,bpm,bpm_conf").order("k").order("len").range(off, off + 999);
    if (error) throw new Error(error.message);
    for (const r of data ?? []) rows.push([r.k, r.len, r.bpm, r.bpm_conf]);
    if ((data ?? []).length < 1000) { more = false; break; }
  }
  let fixes: unknown[] | undefined;
  if (page === 0) {
    fixes = [];
    for (let off = 0; ; off += 1000) {
      const { data, error } = await db.from("deise_music_fix").select("k,bpm,skip").or("bpm.not.is.null,skip.eq.true").order("k").range(off, off + 999);
      if (error) break;
      for (const r of data ?? []) fixes.push([r.k, r.bpm, r.skip ? 1 : 0]);
      if ((data ?? []).length < 1000) break;
    }
  }
  return reply(200, { rows, more, fixes });
}
async function allFixes() {
  const out: unknown[] = [];
  for (let off = 0; ; off += 1000) {
    const { data, error } = await db.from("deise_music_fix").select(FIX_COLS + ",note,updated_at").order("k").range(off, off + 999);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if ((data ?? []).length < 1000) return out;
  }
}

function cleanFix(f: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  if ("bpm" in f) out.bpm = num(f.bpm, 40, 250);
  if ("bar" in f) out.bar = num(f.bar, 0, 7200);
  if ("mkey" in f) out.mkey = typeof f.mkey === "string" && /^((1[0-2]|[1-9])[AB]|\?)$/.test(f.mkey) ? f.mkey : null;
  if ("energy" in f) out.energy = int(f.energy, 1, 10);
  for (const c of ["style", "style2"]) if (c in f) out[c] = typeof f[c] === "string" && /^[a-z0-9-]{1,40}$/.test(f[c] as string) ? f[c] : null;
  for (const c of ["cue_in", "cue_out"]) if (c in f) out[c] = int(f[c], 0, 4000);
  if ("steady" in f) out.steady = typeof f.steady === "boolean" ? f.steady : null;
  for (const c of ["checked", "skip"]) if (c in f) out[c] = f[c] === true;
  if ("note" in f) out.note = txt(f.note, 300);
  return out;
}
async function trackFix(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  const keys = (Array.isArray(body.keys) ? body.keys : [body.k]).map(String).filter((k) => KEY_RE.test(k)).slice(0, 3000);
  if (!keys.length) return reply(400, { error: "Which song?" });
  if (body.clear === true) {
    const { error } = await db.from("deise_music_fix").delete().in("k", keys);
    if (error) throw new Error(error.message);
    return reply(200, { ok: true, cleared: keys.length });
  }
  const fix = cleanFix((body.fix ?? {}) as Record<string, unknown>);
  if (!Object.keys(fix).length) return reply(400, { error: "Nothing to save." });
  const stamp = { updated_by: m.user_name, updated_at: new Date().toISOString() };
  // only the fields given change: read the songs' current fixes and merge
  const { data: cur, error: e1 } = await db.from("deise_music_fix").select("*").in("k", keys);
  if (e1) throw new Error(e1.message);
  const have = new Map((cur ?? []).map((r) => [r.k, r]));
  const rows = keys.map((k) => ({ ...(have.get(k) ?? { k, checked: false, skip: false }), ...fix, ...stamp }));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await db.from("deise_music_fix").upsert(rows.slice(i, i + 500), { onConflict: "k" });
    if (error) throw new Error(error.message);
  }
  return reply(200, { ok: true, saved: rows.length, fix: keys.length === 1 ? rows[0] : undefined });
}

async function stylesSave(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  if (body.reset === true) {
    await db.from("deise_settings").delete().eq("key", "music_styles");
    return await musicStyles();
  }
  const list = Array.isArray(body.styles) ? body.styles.slice(0, 60) : [];
  const ids = new Set<string>();
  const styles = [];
  for (const raw of list) {
    const s = (raw ?? {}) as Record<string, unknown>;
    const id = typeof s.id === "string" && /^[a-z0-9-]{1,40}$/.test(s.id) ? s.id : null;
    const name = txt(s.name, 40);
    if (!id || !name || ids.has(id)) continue;
    ids.add(id);
    const bpm = Array.isArray(s.bpm) ? [num(s.bpm[0], 40, 250) ?? 60, num(s.bpm[1], 40, 250) ?? 180] : [60, 180];
    styles.push({ id, name, near: (Array.isArray(s.near) ? s.near : []).map(String).filter((n) => /^[a-z0-9-]{1,40}$/.test(n)).slice(0, 12),
      half: s.half === true, bpm, e: int(s.e, 1, 10) ?? 5, g: txt(s.g, 400) ?? "" });
  }
  for (const s of styles) s.near = s.near.filter((n: string) => ids.has(n) && n !== s.id);
  if (!styles.length) return reply(400, { error: "Keep at least one style." });
  const { error } = await setSetting("music_styles", styles);
  if (error) throw new Error(error.message);
  if (body.untagged === "guess" || body.untagged === "play" || body.untagged === "skip") await setSetting("music_untagged", body.untagged);
  return await musicStyles();
}

// ─── house picks and invites ────────────────────────────────────────
async function pick(m: Member, body: Record<string, unknown>) {
  const itemId = clean(body.item_id, 64);
  if (!/^[a-f0-9-]{32,36}$/i.test(itemId)) return reply(400, { error: "Invalid title." });
  const { data: existing } = await db.from("deise_picks").select("item_id").eq("item_id", itemId).eq("user_id", m.user_id).maybeSingle();
  if (existing) {
    await db.from("deise_picks").delete().eq("item_id", itemId).eq("user_id", m.user_id);
    return reply(200, { ok: true, picked: false });
  }
  // Only titles this member can actually see on the server
  const res = await jf(`/Users/${m.user_id}/Items/${encodeURIComponent(itemId)}`);
  if (!res.ok) return reply(404, { error: "Couldn't find that title." });
  const item = await res.json() as JfItem;
  if (item.Type !== "Movie" && item.Type !== "Series") return reply(400, { error: "Pick a film or a show." });
  const { count } = await db.from("deise_picks").select("item_id", { count: "exact", head: true }).eq("user_id", m.user_id);
  if ((count ?? 0) >= 50) return reply(429, { error: "You've 50 picks already. Remove one first." });
  await db.from("deise_picks").insert({ item_id: item.Id, item_name: clean(item.Name, 200), user_id: m.user_id });
  return reply(200, { ok: true, picked: true });
}

async function invite(m: Member, body: Record<string, unknown>) {
  const friend = clean(body.friend_name, 80), note = clean(body.note, 400);
  if (friend.length < 2) return reply(400, { error: "Tell us your friend's name." });
  if (!ADMIN_EMAIL) return reply(500, { error: "Invite requests aren't set up yet." });
  const since = new Date(Date.now() - 86400000).toISOString();
  const { count } = await db.from("deise_invite_requests").select("id", { count: "exact", head: true }).eq("user_id", m.user_id).gte("created_at", since);
  if ((count ?? 0) >= 3) return reply(429, { error: "That's 3 invite requests today. Try again tomorrow." });
  await db.from("deise_invite_requests").insert({ user_id: m.user_id, user_name: m.user_name, friend_name: friend, note: note || null });
  await sendEmail(ADMIN_EMAIL, `Invite request from ${m.user_name}`, emailShell(`
<p><b>${escapeHtml(m.user_name)}</b> would like an invite for <b>${escapeHtml(friend)}</b>.</p>
${note ? `<p style="border-left:3px solid #d6aa52;padding-left:10px">${escapeHtml(note)}</p>` : ""}
<p style="font-size:13px;color:#d9c3a0">If you agree, give them this month's invite code yourself. Nothing has been sent to anyone else.</p>`));
  return reply(200, { ok: true });
}

// ─── noticeboard (admins post and remove notices) ──────────────────
async function notice(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  if (body.remove !== undefined) {
    const id = Number(body.remove);
    if (!Number.isInteger(id)) return reply(400, { error: "Invalid notice." });
    await db.from("deise_notices").delete().eq("id", id);
    return reply(200, { ok: true });
  }
  const text = clean(body.body, 500);
  if (text.length < 3) return reply(400, { error: "Write the notice first." });
  const until = clean(body.until, 10);
  if (until && !/^\d{4}-\d{2}-\d{2}$/.test(until)) return reply(400, { error: "Pick a date, or leave it empty." });
  await db.from("deise_notices").insert({ body: text, show_until: until || null });
  return reply(200, { ok: true });
}

// ─── Déise Games: games nights, "I'm in" and scores ─────────────────
// Dates are Irish dates. Scores can be entered on the night and for two days after; the best one counts.
const irishDate = (d = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Dublin" }).format(d);
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const SCORE_DAYS = 2;

type Night = { id: number; play_on: string; starts_at: string | null; game: string; game_url: string | null; note: string | null };
type Score = { night_id: number; user_id: string; user_name: string; score: number };

async function games(m: Member) {
  const today = irishDate();
  const [up, past, allScores, ended] = await Promise.all([
    db.from("deise_game_nights").select("id, play_on, starts_at, game, game_url, note").gte("play_on", today).order("play_on").order("starts_at").limit(6),
    db.from("deise_game_nights").select("id, play_on, starts_at, game, game_url, note").lt("play_on", today).order("play_on", { ascending: false }).limit(4),
    db.from("deise_game_scores").select("night_id, user_id, user_name, score").limit(10000),
    db.from("deise_game_nights").select("id").lt("play_on", today).limit(5000),
  ]);
  const nights = [...(up.data ?? []), ...(past.data ?? [])] as Night[];
  const going = nights.length
    ? (await db.from("deise_game_going").select("night_id, user_id, user_name").in("night_id", nights.map((n) => n.id))).data ?? []
    : [];
  const scores = (allScores.data ?? []) as Score[];
  const byNight = (id: number) => scores.filter((s) => s.night_id === id).sort((a, b) => b.score - a.score);

  const show = (n: Night) => {
    const board = byNight(n.id);
    const mine = board.find((s) => s.user_id === m.user_id);
    const who = going.filter((g) => g.night_id === n.id);
    return {
      id: n.id, date: n.play_on, time: n.starts_at, game: n.game, url: n.game_url, note: n.note,
      today: n.play_on === today, over: n.play_on < today,
      scoring: n.play_on <= today && n.play_on >= addDays(today, -SCORE_DAYS),
      going: who.map((g) => (g.user_id === m.user_id ? "You" : g.user_name)), imIn: who.some((g) => g.user_id === m.user_id),
      board: board.slice(0, 10).map((s, i) => ({ place: i + 1, name: s.user_id === m.user_id ? "You" : s.user_name, score: s.score, mine: s.user_id === m.user_id, uid: m.is_admin ? s.user_id : undefined })),
      myScore: mine?.score ?? null,
    };
  };

  // League table: a win is the top score on a night that has ended; ties share the win
  const endedIds = new Set((ended.data ?? []).map((n) => n.id as number));
  const top: Record<number, number> = {};
  for (const s of scores) if (endedIds.has(s.night_id)) top[s.night_id] = Math.max(top[s.night_id] ?? -1, s.score);
  const league: Record<string, { name: string; wins: number; played: number; mine: boolean }> = {};
  for (const s of scores) {
    if (!endedIds.has(s.night_id)) continue;
    const row = league[s.user_id] ??= { name: s.user_name, wins: 0, played: 0, mine: s.user_id === m.user_id };
    row.played++;
    if (s.score === top[s.night_id]) row.wins++;
  }
  return {
    today,
    upcoming: (up.data ?? []).map((n) => show(n as Night)),
    recent: (past.data ?? []).map((n) => show(n as Night)),
    league: Object.values(league).sort((a, b) => b.wins - a.wins || b.played - a.played).slice(0, 15)
      .map((r) => ({ ...r, name: r.mine ? "You" : r.name })),
  };
}

async function gameNight(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  if (body.remove !== undefined) {
    const id = Number(body.remove);
    if (!Number.isInteger(id)) return reply(400, { error: "Invalid games night." });
    await db.from("deise_game_nights").delete().eq("id", id);
    return reply(200, { ok: true, games: await games(m) });
  }
  const today = irishDate();
  const date = clean(body.date, 10), time = clean(body.time, 5), game = clean(body.game, 80);
  const url = clean(body.url, 300), note = clean(body.note, 300);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today || date > addDays(today, 366)) return reply(400, { error: "Pick a date from today on." });
  if (time && !/^[0-2]\d:[0-5]\d$/.test(time)) return reply(400, { error: "Pick a start time, or leave it empty." });
  if (game.length < 2) return reply(400, { error: "Which game?" });
  if (url) {
    let ok = false;
    try { ok = new URL(url).protocol === "https:"; } catch { /* not a link */ }
    if (!ok) return reply(400, { error: "The game link must start with https://" });
  }
  await db.from("deise_game_nights").insert({ play_on: date, starts_at: time || null, game, game_url: url || null, note: note || null });
  return reply(200, { ok: true, games: await games(m) });
}

async function nightById(id: unknown) {
  const n = Number(id);
  if (!Number.isInteger(n)) return null;
  const { data } = await db.from("deise_game_nights").select("id, play_on").eq("id", n).maybeSingle();
  return data as { id: number; play_on: string } | null;
}

async function gameGoing(m: Member, body: Record<string, unknown>) {
  const n = await nightById(body.night_id);
  if (!n) return reply(404, { error: "That games night has gone." });
  if (n.play_on < irishDate()) return reply(400, { error: "That night is over." });
  const { data: had } = await db.from("deise_game_going").select("night_id").eq("night_id", n.id).eq("user_id", m.user_id).maybeSingle();
  if (had) await db.from("deise_game_going").delete().eq("night_id", n.id).eq("user_id", m.user_id);
  else await db.from("deise_game_going").insert({ night_id: n.id, user_id: m.user_id, user_name: m.user_name });
  return reply(200, { ok: true, games: await games(m) });
}

async function gameScore(m: Member, body: Record<string, unknown>) {
  const n = await nightById(body.night_id);
  if (!n) return reply(404, { error: "That games night has gone." });
  if (body.remove_user !== undefined) {           // admins can take a score off the board
    if (!m.is_admin) return reply(403, { error: "Admins only." });
    await db.from("deise_game_scores").delete().eq("night_id", n.id).eq("user_id", clean(body.remove_user, 64));
    return reply(200, { ok: true, games: await games(m) });
  }
  const today = irishDate();
  if (n.play_on > today) return reply(400, { error: "Scores open on the night." });
  if (n.play_on < addDays(today, -SCORE_DAYS)) return reply(400, { error: "Scores for that night are closed." });
  const score = Number(body.score);
  if (!Number.isInteger(score) || score < 0 || score > 999999999) return reply(400, { error: "Enter your score as a whole number." });
  const { data: had } = await db.from("deise_game_scores").select("score").eq("night_id", n.id).eq("user_id", m.user_id).maybeSingle();
  if (had && had.score >= score) return reply(200, { ok: true, kept: had.score, games: await games(m) });
  await db.from("deise_game_scores").upsert({ night_id: n.id, user_id: m.user_id, user_name: m.user_name, score, updated_at: new Date().toISOString() });
  return reply(200, { ok: true, games: await games(m) });
}

// ─── TC Arcade, live (same database: tables games, scores, game_sessions belong to tcarcade.com) ──
const ARCADE = "https://tcarcade.com";
type ArcadeGame = { id: string; title: string; color: string; genres: string[]; path?: string };
// Classics (tcarcade.com/classics/<id>/) that can play in the cabinet: they take ?embed=1 and tell the
// cabinet their score and run ticket at game over, as the arcade games do. Listed after the arcade games.
const CABINET_CLASSICS: Array<{ id: string; genres: string[] }> = [{ id: "block-drop", genres: ["puzzle", "classic"] }];

// The games that have a page at tcarcade.com/games/<id>/, read from its games list once a day,
// then the Classics in CABINET_CLASSICS that are on its Classics shelf (path classics/<id>)
const ARCADE_KEY = "arcade_games_v2";   // v2: with the Classics; a new key so the old day's list isn't used
async function arcadeGames(): Promise<ArcadeGame[]> {
  const cached = await getSetting<{ at: number; list: ArcadeGame[] }>(ARCADE_KEY);
  if (cached && Date.now() - cached.at < 86400000 && cached.list.length) return cached.list;
  try {
    const res = await fetch(`${ARCADE}/games/`, { headers: { "User-Agent": "DeiseMembers/1.0" } });
    if (!res.ok) throw new Error(`games page ${res.status}`);
    const html = await res.text();
    const { data: rows } = await db.from("games").select("id, title");
    const titles = new Map((rows ?? []).map((r) => [r.id as string, r.title as string]));
    const seen = new Set<string>(), list: ArcadeGame[] = [];
    for (const a of html.matchAll(/<a class="game-card"[^>]*>/g)) {
      const tag = a[0];
      const id = /data-game="([a-z0-9-]{2,40})"/.exec(tag)?.[1];
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const color = /--c:(#[0-9a-fA-F]{3,8})/.exec(tag)?.[1] ?? "#d6aa52";
      const genres = (/data-genres="([a-z0-9 -]*)"/.exec(tag)?.[1] ?? "").split(" ").filter(Boolean);
      list.push({ id, title: titles.get(id) ?? id.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()), color, genres });
    }
    if (!list.length) throw new Error("no games found on the games page");
    const shelf = await fetch(`${ARCADE}/classics/`, { headers: { "User-Agent": "DeiseMembers/1.0" } })
      .then((r) => r.ok ? r.text() : "").catch(() => "");
    for (const c of CABINET_CLASSICS) {
      const tag = new RegExp(`<a class="game-card classic-card"[^>]*data-classic="${c.id}"[^>]*>`).exec(shelf)?.[0];
      if (!tag || seen.has(c.id)) continue;   // not on the shelf (yet): leave it out
      seen.add(c.id);
      const color = /--c:(#[0-9a-fA-F]{3,8})/.exec(tag)?.[1] ?? "#d6aa52";
      list.push({ id: c.id, title: titles.get(c.id) ?? c.id.replace(/-/g, " ").replace(/\b\w/g, (x) => x.toUpperCase()), color, genres: c.genres, path: `classics/${c.id}` });
    }
    await setSetting(ARCADE_KEY, { at: Date.now(), list });
    return list;
  } catch (e) {
    if (cached?.list.length) return cached.list;
    throw e;
  }
}

// Game of the week: the "arcade_gotw" setting if an admin set one, otherwise picked from the week number
async function gameOfWeek(list: ArcadeGame[]) {
  const pinned = await getSetting<{ week: string; id: string }>("arcade_gotw");
  const week = isoWeek();
  if (pinned?.week === week && list.some((g) => g.id === pinned.id)) return list.find((g) => g.id === pinned.id)!;
  const at = parseInt((await sha256(`arcade:${week}`)).slice(0, 8), 16) % list.length;
  return list[at];
}

type ArcadeRow = { game: string; name: string; score: number; created_at: string };
const bestPerName = (rows: ArcadeRow[], limit = 10) => {
  const best = new Map<string, ArcadeRow>();
  for (const r of rows) {
    const k = r.name.toLowerCase(), had = best.get(k);
    if (!had || r.score > had.score || (r.score === had.score && r.created_at < had.created_at)) best.set(k, r);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || a.created_at.localeCompare(b.created_at)).slice(0, limit)
    .map((r, i) => ({ place: i + 1, name: r.name, score: r.score, at: r.created_at }));
};

// Monday 00:00 UTC of this week
function weekStart() {
  const d = new Date(); const day = d.getUTCDay() || 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day + 1)).toISOString();
}

// Everything the cabinet shows: game list, game of the week (TC board + Déise board), ticker, hot games, Déise board
async function arcade(m: Member) {
  const list = await arcadeGames();
  const ids = new Set(list.map((g) => g.id));
  const title = (id: string) => list.find((g) => g.id === id)?.title ?? id;
  const gotw = await gameOfWeek(list);
  const since7 = new Date(Date.now() - 7 * 86400000).toISOString(), wk = weekStart();
  const [recent, week, gotwAll, deise] = await Promise.all([
    db.from("scores").select("game, name, score, created_at").eq("mode", "normal").order("created_at", { ascending: false }).limit(40),
    db.from("scores").select("game").eq("mode", "normal").gte("created_at", since7).limit(5000),
    db.from("scores").select("game, name, score, created_at").eq("game", gotw.id).eq("mode", "normal").gte("created_at", wk).order("score", { ascending: false }).limit(500),
    db.from("deise_arcade_scores").select("user_id, user_name, game, score, created_at").eq("mode", "normal").order("score", { ascending: false }).limit(5000),
  ]);

  // Ticker: newest scores; a score that's the best this game has ever had is a NEW HIGH SCORE
  const tick = ((recent.data ?? []) as ArcadeRow[]).filter((r) => ids.has(r.game)).slice(0, 12);
  const tops = new Map<string, number>();
  await Promise.all([...new Set(tick.map((r) => r.game))].map(async (g) => {
    const { data } = await db.from("scores").select("score").eq("game", g).eq("mode", "normal").order("score", { ascending: false }).limit(1);
    tops.set(g, (data?.[0]?.score as number) ?? 0);
  }));
  const ticker = tick.map((r) => ({ game: r.game, title: title(r.game), name: r.name, score: r.score, at: r.created_at, top: r.score >= (tops.get(r.game) ?? Infinity) }));

  // Hot right now: most plays saved in the last 7 days
  const count: Record<string, number> = {};
  for (const r of week.data ?? []) if (ids.has(r.game as string)) count[r.game as string] = (count[r.game as string] ?? 0) + 1;
  const hot = Object.entries(count).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([id, n]) => ({ id, title: title(id), plays: n }));

  // Déise boards: best per member, for the game of the week (this week) and overall (all games, total of personal bests)
  type D = { user_id: string; user_name: string; game: string; score: number; created_at: string };
  const drows = (deise.data ?? []) as D[];
  const memberBest = (rows: D[]) => {
    const best = new Map<string, D>();
    for (const r of rows) { const h = best.get(r.user_id); if (!h || r.score > h.score) best.set(r.user_id, r); }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, 10)
      .map((r, i) => ({ place: i + 1, name: r.user_id === m.user_id ? "You" : r.user_name, score: r.score, mine: r.user_id === m.user_id }));
  };
  const champs: Record<string, { name: string; games: number; plays: number; mine: boolean }> = {};
  const bestByGame = new Map<string, D>();
  for (const r of drows) { const h = bestByGame.get(r.game); if (!h || r.score > h.score) bestByGame.set(r.game, r); }
  for (const r of drows) {
    const c = champs[r.user_id] ??= { name: r.user_id === m.user_id ? "You" : r.user_name, games: 0, plays: 0, mine: r.user_id === m.user_id };
    c.plays++;
  }
  for (const r of bestByGame.values()) champs[r.user_id].games++;

  return {
    games: list,
    gotw: {
      ...gotw,
      board: bestPerName((gotwAll.data ?? []) as ArcadeRow[]),
      deise: memberBest(drows.filter((r) => r.game === gotw.id && r.created_at >= wk)),
    },
    ticker, hot,
    deise: {
      records: [...bestByGame.values()].sort((a, b) => title(a.game).localeCompare(title(b.game))).slice(0, 60)
        .map((r) => ({ game: r.game, title: title(r.game), name: r.user_id === m.user_id ? "You" : r.user_name, score: r.score, mine: r.user_id === m.user_id })),
      champs: Object.values(champs).sort((a, b) => b.games - a.games || b.plays - a.plays).slice(0, 10),
    },
  };
}

// One game's TC Arcade board (best per name): today and all time, plus the Déise board for it
async function arcadeBoard(m: Member, body: Record<string, unknown>) {
  const id = clean(body.game, 40);
  const list = await arcadeGames();
  if (!list.some((g) => g.id === id)) return reply(404, { error: "That game isn't in the arcade." });
  const now = new Date(), today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const [all, day, deise] = await Promise.all([
    db.from("scores").select("game, name, score, created_at").eq("game", id).eq("mode", "normal").order("score", { ascending: false }).limit(300),
    db.from("scores").select("game, name, score, created_at").eq("game", id).eq("mode", "normal").gte("created_at", today).order("score", { ascending: false }).limit(300),
    db.from("deise_arcade_scores").select("user_id, user_name, score").eq("game", id).eq("mode", "normal").order("score", { ascending: false }).limit(300),
  ]);
  const seen = new Set<string>(), mine: Array<{ place: number; name: string; score: number; mine: boolean }> = [];
  for (const r of deise.data ?? []) {
    if (seen.has(r.user_id as string)) continue;
    seen.add(r.user_id as string);
    const me = r.user_id === m.user_id;
    mine.push({ place: mine.length + 1, name: me ? "You" : r.user_name as string, score: r.score as number, mine: me });
    if (mine.length === 10) break;
  }
  return reply(200, { game: id, all: bestPerName((all.data ?? []) as ArcadeRow[]), today: bestPerName((day.data ?? []) as ArcadeRow[]), deise: mine });
}

// A game finished inside the cabinet: the game sent its run ticket (TC Arcade's start_game) and score.
// The same checks as TC Arcade's own submit_score_v2, so the Déise board is as fair as its boards.
async function arcadeScore(m: Member, body: Record<string, unknown>) {
  const session = String(body.session ?? "");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)) return reply(400, { error: "That game can't be counted." });
  const score = Number(body.score), level = Number(body.level ?? 1);
  if (!Number.isInteger(score) || score < 0 || !Number.isInteger(level) || level < 1 || level > 1000) return reply(400, { error: "That game can't be counted." });
  const { data: s } = await db.from("game_sessions").select("id, game, mode, started_at").eq("id", session).maybeSingle();
  if (!s) return reply(400, { error: "That game has expired." });
  if (s.game !== clean(body.game, 40)) return reply(400, { error: "That game can't be counted." });
  const ms = Date.now() - new Date(s.started_at as string).getTime();
  if (ms < 3000) return reply(400, { error: "That game was too short to count." });
  if (ms > 3 * 3600 * 1000) return reply(400, { error: "That game has expired." });
  const { data: g } = await db.from("games").select("max_points_per_second").eq("id", s.game).maybeSingle();
  if (!g || score > Number(g.max_points_per_second) * (ms / 1000) + 5000) return reply(400, { error: "Score rejected." });
  const { error } = await db.from("deise_arcade_scores").insert({
    session, user_id: m.user_id, user_name: m.user_name, game: s.game, mode: s.mode ?? "normal", score, level, duration_ms: ms,
  });
  if (error) {
    if (error.code === "23505") return reply(200, { ok: true, already: true });
    throw error;
  }
  const { data: best } = await db.from("deise_arcade_scores").select("score").eq("user_id", m.user_id).eq("game", s.game).eq("mode", s.mode ?? "normal")
    .order("score", { ascending: false }).limit(1);
  const { count } = await db.from("deise_arcade_scores").select("user_id", { count: "exact", head: true }).eq("game", s.game).eq("mode", s.mode ?? "normal").gt("score", score);
  return reply(200, { ok: true, best: (best?.[0]?.score as number) ?? score, personalBest: ((best?.[0]?.score as number) ?? score) <= score, ahead: count ?? 0 });
}

// Admins can pin the game of the week
async function arcadeGotw(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  const id = clean(body.game, 40);
  if (!id) { await db.from("deise_settings").delete().eq("key", "arcade_gotw"); return reply(200, { ok: true, arcade: await arcade(m) }); }
  if (!(await arcadeGames()).some((g) => g.id === id)) return reply(404, { error: "That game isn't in the arcade." });
  await setSetting("arcade_gotw", { week: isoWeek(), id });
  return reply(200, { ok: true, arcade: await arcade(m) });
}

// ─── Déise Kids: the puppet-theatre room ────────────────────────────
// Everything is read AS the member (/Users/{id}/Items), so a kids' account's own age limit in the
// Picture House always applies, and on top of that only titles with a children's rating are shown,
// so a grown-up opening the room sees what the kids see. The room stays shut (admins only) until the
// "kids_open" setting is switched on from the room itself.
const KID_RATINGS = new Set(["G", "U", "PG", "IE-G", "IE-PG", "TV-Y", "TV-Y7", "TV-Y7-FV", "TV-G", "TV-PG"]);
const KIDS_SONGS_COLLECTION = "Kids songs";
const KID_GAMES = ["neon-snake", "feather-dash", "prism-breaker", "crazy-putt", "snake-escape-puzzle", "neon-beat",
  "tower-topple", "bubble-blitz", "pinball-blast", "eggspress", "tc-pixel-craft", "lily-hop", "vine-swing", "orbit-hopper", "block-drop"];
const kidOk = (i: JfItem) => KID_RATINGS.has((i.OfficialRating ?? "").trim().toUpperCase());

// A shuffle that stays the same all day (so the room doesn't jump about between visits) and changes tomorrow
async function dayShuffle<T>(list: T[], salt: string): Promise<T[]> {
  const seed = await sha256(`kids:${salt}:${new Date().toISOString().slice(0, 10)}`);
  let s = parseInt(seed.slice(0, 8), 16) || 1;
  const rnd = () => ((s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0) / 4294967296);
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}

async function kidsOpen() { return !!(await getSetting<boolean>("kids_open")); }

async function kids(m: Member) {
  const open = await kidsOpen();
  if (!open && !m.is_admin) return reply(200, { kids: { open: false } });
  const fields = "Fields=OfficialRating,Genres,Overview&EnableUserData=false&EnableImageTypes=Primary,Backdrop&ImageTypeLimit=1";
  const mine = (q: string) => jf(`/Users/${m.user_id}/Items?Recursive=true&${fields}&${q}`)
    .then(async (r) => r.ok ? ((await r.json()) as { Items: JfItem[] }).Items : []).catch(() => [] as JfItem[]);
  const lib = await musicLibraryId().catch(() => null);
  const [films, cartoons, newest, songBox, arcadeList] = await Promise.all([
    mine(`IncludeItemTypes=Movie&Genres=${encodeURIComponent("Family|Animation")}&Limit=3000`),
    mine(`IncludeItemTypes=Series&Genres=${encodeURIComponent("Animation|Kids|Children|Family")}&Limit=1000`),
    mine(`IncludeItemTypes=Movie,Series&Genres=${encodeURIComponent("Family|Animation|Kids|Children")}&SortBy=DateCreated&SortOrder=Descending&Limit=60`),
    mine(`IncludeItemTypes=BoxSet&SearchTerm=${encodeURIComponent(KIDS_SONGS_COLLECTION)}&Limit=5`),
    arcadeGames().catch(() => [] as ArcadeGame[]),
  ]);

  // Songs: albums in a "Kids songs" collection if there is one, otherwise albums with a children's genre
  let songs: JfItem[] = [];
  const set = songBox.find((b) => b.Name.toLowerCase() === KIDS_SONGS_COLLECTION.toLowerCase());
  if (set) songs = await mine(`ParentId=${set.Id}&IncludeItemTypes=MusicAlbum&SortBy=SortName&Limit=200`);
  else if (lib) {
    const gr = await jf(`/Genres?ParentId=${lib}&EnableImages=false&Limit=2000`).catch(() => null);
    const names = gr?.ok ? ((await gr.json()) as { Items: Array<{ Name: string }> }).Items.map((g) => g.Name)
      .filter((n) => /child|kid|nursery|lullab|disney/i.test(n)) : [];
    if (names.length) songs = await mine(`ParentId=${lib}&IncludeItemTypes=MusicAlbum&Genres=${encodeURIComponent(names.join("|"))}&SortBy=SortName&Limit=200`);
  }

  const tile = (i: JfItem) => ({ id: i.Id, name: i.Name, year: i.ProductionYear ?? null, backdrop: (i.BackdropImageTags ?? []).length > 0 });
  const okFilms = films.filter(kidOk), okCartoons = cartoons.filter(kidOk);
  const shuffled = await dayShuffle(okFilms, "films");
  const star = shuffled.find((f) => (f.BackdropImageTags ?? []).length > 0) ?? shuffled[0] ?? null;
  const byId = new Map(arcadeList.map((g) => [g.id, g]));
  return reply(200, {
    kids: {
      open, kid: m.is_kid, admin: m.is_admin,
      today: star ? { ...tile(star), rating: star.OfficialRating ?? null, minutes: star.RunTimeTicks ? Math.round(star.RunTimeTicks / 600000000) : null, overview: clean(star.Overview, 300) } : null,
      newest: newest.filter(kidOk).slice(0, 12).map(tile),
      films: shuffled.slice(0, 120).map(tile),
      cartoons: (await dayShuffle(okCartoons, "cartoons")).slice(0, 80).map(tile),
      songs: songs.slice(0, 80).map((a) => ({ id: a.Id, name: a.Name, artist: a.AlbumArtist ?? "", year: a.ProductionYear ?? null })),
      games: KID_GAMES.map((id) => byId.get(id)).filter(Boolean).map((g) => ({ id: g!.id, title: g!.title, color: g!.color, path: g!.path })),
      counts: { films: okFilms.length, cartoons: okCartoons.length },
    },
  });
}

// ─── party days: the owner picks the days the Sounds room's DJ corner throws a balloon party ─────
type PartyDay = { date: string; name: string };
async function partyDays(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Only admins can set party days." });
  const raw = Array.isArray(body.days) ? body.days.slice(0, 60) : [];
  const days: PartyDay[] = [];
  for (const d of raw) {
    const date = String((d as Record<string, unknown>)?.date ?? "");
    const mm = Number(date.slice(0, 2)), dd = Number(date.slice(3, 5));
    if (!/^\d\d-\d\d$/.test(date) || mm < 1 || mm > 12 || dd < 1 || dd > 31) continue;
    const name = String((d as Record<string, unknown>)?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
    if (!days.some((x) => x.date === date)) days.push({ date, name });
  }
  days.sort((a, b) => a.date.localeCompare(b.date));
  await setSetting("party_days", days);
  return reply(200, { partyDays: days });
}

async function kidsSwitch(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Only admins can open or close the Kids room." });
  await setSetting("kids_open", body.open === true);
  return reply(200, { open: body.open === true });
}

// ─── linking the jellyfish TMDb list (admins only, once) ─────────────
async function tmdbConnect(m: Member) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  if (!TMDB_READ_TOKEN) return reply(500, { error: "Add the TMDB_READ_TOKEN secret first." });
  const res = await tmdb("/4/auth/request_token", { method: "POST", body: JSON.stringify({}) });
  const out = await res.json() as { success?: boolean; request_token?: string };
  if (!res.ok || !out.request_token) return reply(502, { error: "TMDb didn't answer. Try again." });
  await setSetting("tmdb_request_token", out.request_token);
  return reply(200, { approve_url: `https://www.themoviedb.org/auth/access?request_token=${encodeURIComponent(out.request_token)}` });
}

async function tmdbFinish(m: Member, body: Record<string, unknown>) {
  if (!m.is_admin) return reply(403, { error: "Admins only." });
  const listId = clean(body.list_id, 20);
  if (!/^\d+$/.test(listId)) return reply(400, { error: "Enter the list number from its TMDb address." });
  const requestToken = await getSetting<string>("tmdb_request_token");
  if (!requestToken) return reply(400, { error: "Start with 'Link the jellyfish list' first." });
  const res = await tmdb("/4/auth/access_token", { method: "POST", body: JSON.stringify({ request_token: requestToken }) });
  const out = await res.json() as { success?: boolean; access_token?: string };
  if (!res.ok || !out.access_token) return reply(400, { error: "TMDb says it wasn't approved yet. Approve it on TMDb, then try again." });
  const check = await tmdb(`/4/list/${listId}?page=1`, {}, out.access_token);
  if (!check.ok) return reply(400, { error: "That list number wasn't found on your TMDb account." });
  const list = await check.json() as { name?: string };
  await setSetting("tmdb_list_token", out.access_token);
  await setSetting("tmdb_list_id", listId);
  await db.from("deise_settings").delete().eq("key", "tmdb_request_token");
  return reply(200, { ok: true, list: clean(list.name, 80) });
}

// ─── router ─────────────────────────────────────────────────────────
// ───────────────────────── Déise Radio: what's playing now ─────────────────────────
// The radio on the Sounds page plays each station's own web stream. Most stations send the song
// inside the stream (ICY "StreamTitle"), which browsers aren't allowed to read, so the page asks
// here: we open the stream, read up to the first title block and hang up. Only stream hosts on
// this list are opened (no open proxy). Results are kept for a short while, so many listeners on
// one station cost one stream read. Covers come from the free iTunes search; the show and
// presenter for Onic and talkSPORT stations come from Onic's web player.
const RADIO_HOSTS = [
  /^icecast\.rte\.ie$/, /^playerservices\.streamtheworld\.com$/, /^live-bauerie\.sharp-stream\.com$/,
  /^(stream|edge)\.audioxi\.com$/, /^wg\.cdn\.tibus\.net$/, /^[a-z]+\.(?:[a-z]+\.)?live\.stream\.broadcasting\.news$/,
  /^media-ssl\.musicradio\.com$/, /^icecast\.thisisdax\.com$/, /^listen2?\.centreforceradio\.com$/,
  /^knkx-live-a\.edge\.audiocdn\.com$/, /^radio\.talksport\.com$/,
];
// Onic's player also carries talkSPORT Ireland and the Onic-owned local stations.
const SHOW_PAGES: Record<string, string> = { onic: "https://onicplayer.ie/play/" };
const radioCache = new Map<string, { at: number; v: unknown }>();
const cached = async <T>(key: string, ms: number, make: () => Promise<T>): Promise<T> => {
  const hit = radioCache.get(key);
  if (hit && Date.now() - hit.at < ms) return hit.v as T;
  const v = await make();
  radioCache.set(key, { at: Date.now(), v });
  if (radioCache.size > 400) for (const [k, e] of radioCache) if (Date.now() - e.at > 6 * 3600e3) radioCache.delete(k);
  return v;
};

// Reads the first ICY title from a stream: returns "" when the station sends none.
async function streamTitle(url: string): Promise<string> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(url, { headers: { "Icy-MetaData": "1", "User-Agent": "DeiseRadio/1.0" }, signal: ctl.signal });
    const every = Number(r.headers.get("icy-metaint") ?? 0);
    if (!r.ok || !r.body || !every || every > 256 * 1024) return "";
    const reader = r.body.getReader();
    let buf = new Uint8Array(0);
    while (true) {
      if (buf.length > every) {
        const need = every + 1 + buf[every] * 16;
        if (buf.length >= need) {
          const raw = new TextDecoder("utf-8").decode(buf.slice(every + 1, need)).replace(/\0+$/, "");
          return /StreamTitle='(.*?)';/s.exec(raw)?.[1]?.trim() ?? "";
        }
      }
      const { value, done } = await reader.read();
      if (done) return "";
      const n = new Uint8Array(buf.length + value.length); n.set(buf); n.set(value, buf.length); buf = n;
    }
  } catch { return ""; }
  finally { clearTimeout(timer); ctl.abort(); }
}
// "Artist - Song" → parts; station jingles, ads and bare station names count as no song.
function splitTitle(t: string) {
  const clean = t.replace(/\s+/g, " ").trim();
  if (!clean || /^(advert|advertisement|commercial|ad break|news|jingle|live|station id)/i.test(clean)) return null;
  const m = /^(.+?)\s+[-–—]\s+(.+)$/.exec(clean);
  if (!m) return null;
  const [artist, song] = [m[1].trim(), m[2].trim()];
  if (!artist || !song || artist.length > 120 || song.length > 160) return null;
  return { artist, song };
}
async function coverArt(artist: string, song: string): Promise<string | null> {
  return await cached(`art:${artist}|${song}`.toLowerCase(), 12 * 3600e3, async () => {
    try {
      const u = `https://itunes.apple.com/search?${new URLSearchParams({ term: `${artist} ${song}`, entity: "song", limit: "1", country: "IE" })}`;
      const r = await fetch(u, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) return null;
      const hit = (await r.json())?.results?.[0];
      const art = typeof hit?.artworkUrl100 === "string" ? hit.artworkUrl100.replace(/\/\d+x\d+bb\./, "/600x600bb.") : null;
      return art && /^https:\/\/[a-z0-9.-]+\.mzstatic\.com\//.test(art) ? art : null;
    } catch { return null; }
  });
}
const unescapeJson = (t: string) => { try { return JSON.parse(`"${t}"`) as string; } catch { return t; } };
// The show on air now, from the station's own web player page ("onAirNow" in its page data).
async function onAir(kind: string, slug: string) {
  const base = SHOW_PAGES[kind];
  if (!base || !/^[a-z0-9-]{2,40}$/.test(slug)) return null;
  return await cached(`show:${kind}:${slug}`, 5 * 60e3, async () => {
    try {
      const r = await fetch(base + slug, { signal: AbortSignal.timeout(5000), headers: { "User-Agent": "Mozilla/5.0 DeiseRadio/1.0" } });
      if (!r.ok) return null;
      const html = (await r.text()).replace(/\\"/g, '"');
      const at = html.indexOf('"onAirNow"');
      if (at < 0) return null;
      const seg = html.slice(at, at + 1500);
      const get = (k: string) => new RegExp(`"${k}":"([^"]{1,200})"`).exec(seg)?.[1] ?? null;
      const title = get("title"), photo = get("presenter"), ends = get("endTime");
      if (!title) return null;
      return {
        show: unescapeJson(title).replace(/&amp;/g, "&"),
        photo: photo && /^https:\/\/[a-z0-9.-]+\//.test(photo) ? photo : null,
        ends: ends && !Number.isNaN(Date.parse(ends)) ? ends : null,
      };
    } catch { return null; }
  });
}
async function radioNow(body: Record<string, unknown>) {
  let url: URL;
  try { url = new URL(String(body.url ?? "")); } catch { return reply(400, { error: "Unknown station." }); }
  if (url.protocol !== "https:" || !RADIO_HOSTS.some(h => h.test(url.hostname))) return reply(400, { error: "Unknown station." });
  const key = url.origin + url.pathname;
  const title = await cached(`icy:${key}`, 15e3, () => streamTitle(key));
  const parts = splitTitle(title);
  const art = parts ? await coverArt(parts.artist, parts.song) : null;
  const [kind, slug] = String(body.show ?? "").split(":");
  const show = kind && slug ? await onAir(kind, slug) : null;
  return reply(200, { now: parts ? { artist: parts.artist, song: parts.song, art } : null, text: parts ? null : (title || null), show });
}

Deno.serve(async (req) => {
  cors = corsFor(req);
  const url = new URL(req.url);
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (!JELLYFIN_URL || !JELLYFIN_API_KEY) return reply(500, { error: "Server is not configured yet." });
  // Links in emails sent before the decide page moved to the site
  if (url.searchParams.has("decide")) {
    const to = `${DECIDE_PAGE}?id=${encodeURIComponent(url.searchParams.get("decide") ?? "")}&key=${encodeURIComponent(url.searchParams.get("key") ?? "")}`;
    return new Response(null, { status: 302, headers: { Location: to, "Cache-Control": "no-store" } });
  }
  if (req.method === "GET" && url.searchParams.has("lidarr")) return await lidarrList(url.searchParams.get("lidarr") ?? "");
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return reply(400, { error: "Invalid request." }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return reply(400, { error: "Invalid request." });

  try {
    if (body.action === "login") return await login(body, await sha256(`${clientIp(req)}:deise-members`));
    if (body.action === "logout") return await logout(body);
    if (body.action === "decide-info") return await decideInfo(body);
    if (body.action === "decide") return await decideAct(body);
    if (body.action === "facts-upload") return await factsUpload(body);
    if (body.action === "waves-upload") return await wavesUpload(body);
    if (body.action === "music-list-step") return await musicListStep(body);
    const m = await member(body.token);
    if (!m) return signedOut();
    switch (body.action) {
      case "home": return await home(m);
      case "search": return await search(m, body);
      case "music-search": return await musicSearch(m, body);
      case "request": return await request(m, body);
      case "pick": return await pick(m, body);
      case "invite": return await invite(m, body);
      case "notice": return await notice(m, body);
      case "game-night": return await gameNight(m, body);
      case "game-going": return await gameGoing(m, body);
      case "game-score": return await gameScore(m, body);
      case "arcade": return reply(200, { arcade: await arcade(m) });
      case "arcade-board": return await arcadeBoard(m, body);
      case "arcade-score": return await arcadeScore(m, body);
      case "arcade-gotw": return await arcadeGotw(m, body);
      case "kids": return await kids(m);
      case "kids-open": return await kidsSwitch(m, body);
      case "party-days": return await partyDays(m, body);
      case "radio-now": return await radioNow(body);
      case "music-facts": return await musicFacts(body);
      case "music-wave": return await musicWave(body);
      case "music-list": return await musicList(body);
      case "music-styles": return await musicStyles();
      case "facts-all": return await factsAll(body);
      case "track-all": return await trackAll(m, body);
      case "track-fix": return await trackFix(m, body);
      case "styles-save": return await stylesSave(m, body);
      case "dj-learn": return await djLearn(m, body);
      case "dj-lessons": return await djLessons(m);
      case "dj-forget": return await djForget(m);
      case "artist-styles-save": return await artistStylesSave(m, body);
      case "tmdb-connect": return await tmdbConnect(m);
      case "tmdb-finish": return await tmdbFinish(m, body);
      default: return reply(400, { error: "Unknown action." });
    }
  } catch (e) {
    await logError(String(body.action), null, String(e));
    return reply(500, { error: "Something went wrong. Please try again." });
  }
});
