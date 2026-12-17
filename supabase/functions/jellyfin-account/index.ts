// Supabase Edge Function: Jellyfin signup (invite code) + password reset by email.
//
// POST JSON with an "action":
//   { action: "signup",        username, email, password, invite }
//   { action: "request-reset", login }            // username or email
//   { action: "reset",         token, password }
//   { action: "rotate-invite", secret }         // monthly job only (pg_cron); emails a new code to INVITE_EMAIL_TO
//
// Secrets (supabase secrets set KEY=value):
//   JELLYFIN_URL          e.g. https://yourname.seedhost.eu/jellyfin  (no trailing slash)
//   JELLYFIN_API_KEY      Jellyfin → Dashboard → API Keys (full admin rights: keep secret)
//   JELLYFIN_LIBRARY_IDS  optional, comma-separated library IDs new users can see (unset = all)
//   BREVO_API_KEY         Brevo → SMTP & API → API Keys
//   MAIL_FROM             a sender address verified in Brevo, e.g. media@yourdomain.com
//   MAIL_FROM_NAME        optional, default "Déise Picture House"
//   PAGE_URL              where the account page lives, e.g. https://you.github.io/jellyfin-join/
//   ALLOWED_ORIGIN        optional, e.g. https://you.github.io (default "*")
//   INVITE_EMAIL_TO       where the monthly invite code is sent (the owner only)
//   INVITE_MAX_USES       optional, sign-ups allowed per monthly code (default 10)
// SUPABASE_URL and SUPABASE_SECRET_KEYS (or SUPABASE_SERVICE_ROLE_KEY) are provided automatically.

import { createClient } from "npm:@supabase/supabase-js@2";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const JELLYFIN_URL = env("JELLYFIN_URL").replace(/\/+$/, "");
const JELLYFIN_API_KEY = env("JELLYFIN_API_KEY");
const LIBRARY_IDS = env("JELLYFIN_LIBRARY_IDS").split(",").map((s) => s.trim()).filter(Boolean);
const BREVO_API_KEY = env("BREVO_API_KEY");
const MAIL_FROM = env("MAIL_FROM");
const MAIL_FROM_NAME = env("MAIL_FROM_NAME", "Déise Picture House");
const PAGE_URL = env("PAGE_URL");
const ALLOWED_ORIGIN = env("ALLOWED_ORIGIN", "*");
const INVITE_EMAIL_TO = env("INVITE_EMAIL_TO");
const INVITE_MAX_USES = Math.max(1, Math.min(100, Number(env("INVITE_MAX_USES", "10")) || 10));

const RESET_TTL_MINUTES = 30;
const MAX_RESETS_PER_HOUR = 3;

// New Supabase projects expose secret keys as a JSON dictionary (SUPABASE_SECRET_KEYS);
// older ones use SUPABASE_SERVICE_ROLE_KEY. Use whichever is available.
function serverKey() {
  try {
    const keys = JSON.parse(env("SUPABASE_SECRET_KEYS", "{}")) as Record<string, string>;
    const k = keys["default"] ?? Object.values(keys)[0];
    if (k) return k;
  } catch { /* fall through */ }
  return env("SUPABASE_SERVICE_ROLE_KEY");
}

const db = createClient(env("SUPABASE_URL"), serverKey(), {
  auth: { persistSession: false },
});

const cors = {
  "Access-Control-Allow-Origin": ALLOWED_ORIGIN,
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization, apikey, x-client-info",
};

const reply = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

const jf = (path: string, init: RequestInit = {}) =>
  fetch(`${JELLYFIN_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      "Authorization": `MediaBrowser Token="${JELLYFIN_API_KEY}"`,
      ...(init.headers ?? {}),
    },
  });

const logError = (action: string, username: string | null, detail: string) =>
  db.from("jellyfin_errors").insert({ action, username, detail });

const USERNAME_RE = /^[A-Za-z0-9._-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const passwordOk = (p: string) => p.length >= 8 && p.length <= 128;

async function sha256(text: string) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ─── rate limiting ──────────────────────────────────────────────────
// Only a salted hash of the visitor's IP is stored, and rows older than a day are removed.
function clientIp(req: Request) {
  const h = req.headers;
  const xff = (h.get("x-forwarded-for") ?? "").split(",")[0].trim();
  return h.get("cf-connecting-ip") || h.get("x-real-ip") || xff || "unknown";
}

const LIMITS = {
  "bad-invite": { perIp: 5, global: 50, minutes: 15 },     // wrong invite codes
  "reset-request": { perIp: 5, global: 60, minutes: 60 },  // "forgot password" requests
} as const;
type LimitedAction = keyof typeof LIMITS;

async function isLimited(action: LimitedAction, ipHash: string) {
  const { perIp, global, minutes } = LIMITS[action];
  const since = new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const [mine, all] = await Promise.all([
    db.from("jellyfin_attempts").select("id", { count: "exact", head: true })
      .eq("action", action).eq("ip_hash", ipHash).gte("created_at", since),
    db.from("jellyfin_attempts").select("id", { count: "exact", head: true })
      .eq("action", action).gte("created_at", since),
  ]);
  return (mine.count ?? 0) >= perIp || (all.count ?? 0) >= global;
}

async function recordAttempt(action: LimitedAction, ipHash: string) {
  await db.from("jellyfin_attempts").insert({ action, ip_hash: ipHash });
  await db.from("jellyfin_attempts").delete().lt("created_at", new Date(Date.now() - 86400000).toISOString());
}

const tooMany = () => reply(429, { error: "Too many attempts. Please wait 15 minutes and try again." });

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

async function sendEmail(to: string, subject: string, html: string) {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY, "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({
      sender: { email: MAIL_FROM, name: MAIL_FROM_NAME },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    }),
  });
  if (!res.ok) throw new Error(`Brevo ${res.status}: ${await res.text()}`);
}

// ─── signup ─────────────────────────────────────────────────────────
async function signup(body: Record<string, string>, ipHash: string) {
  const username = (body.username ?? "").trim();
  const email = (body.email ?? "").trim().toLowerCase();
  const password = body.password ?? "";
  const invite = (body.invite ?? "").trim();

  if (!USERNAME_RE.test(username)) {
    return reply(400, { error: "Username must be 3–32 characters: letters, numbers, dot, dash or underscore." });
  }
  if (!EMAIL_RE.test(email)) return reply(400, { error: "Please enter a valid email address." });
  if (!passwordOk(password)) return reply(400, { error: "Password must be at least 8 characters." });
  if (!invite) return reply(400, { error: "An invite code is required." });

  // Stop anyone guessing invite codes by trying lots of them
  if (await isLimited("bad-invite", ipHash)) return tooMany();

  const { data: claimed, error: claimErr } = await db.rpc("claim_jellyfin_invite", { p_code: invite });
  if (claimErr) {
    await logError("signup", username, `claim: ${claimErr.message}`);
    return reply(500, { error: "Something went wrong. Please try again." });
  }
  if (!claimed) {
    await recordAttempt("bad-invite", ipHash);
    return reply(403, { error: "That invite code is invalid, used up or expired." });
  }

  const fail = async (status: number, message: string, detail?: string) => {
    await db.rpc("release_jellyfin_invite", { p_code: invite });
    if (detail) await logError("signup", username, detail);
    return reply(status, { error: message });
  };

  // Username free?
  try {
    const usersRes = await jf("/Users");
    if (!usersRes.ok) return await fail(502, "Couldn't reach the media server.", `GET /Users ${usersRes.status}`);
    const users: Array<{ Name: string }> = await usersRes.json();
    if (users.some((u) => u.Name.toLowerCase() === username.toLowerCase())) {
      return await fail(409, "That username is already taken.");
    }
  } catch (e) {
    return await fail(502, "Couldn't reach the media server.", String(e));
  }

  // Create user (Jellyfin hashes the password)
  const createRes = await jf("/Users/New", {
    method: "POST",
    body: JSON.stringify({ Name: username, Password: password }),
  });
  if (!createRes.ok) {
    return await fail(502, "Couldn't create the account.", `POST /Users/New ${createRes.status}: ${await createRes.text()}`);
  }
  const user: { Id: string; Policy: Record<string, unknown>; Configuration: Record<string, unknown> } = await createRes.json();

  const rollback = async (message: string, detail: string) => {
    await jf(`/Users/${user.Id}`, { method: "DELETE" });
    return await fail(502, message, detail);
  };

  // Permissions — same as the owner's template user "Bayan" (snapshot taken 7 Nov 2026)
  const policyRes = await jf(`/Users/${user.Id}/Policy`, {
    method: "POST",
    body: JSON.stringify({
      ...user.Policy,
      IsAdministrator: false,
      IsHidden: true,
      EnableRemoteAccess: true,
      EnableContentDeletion: false,
      EnableContentDownloading: false,
      EnableMediaPlayback: true,
      EnableAudioPlaybackTranscoding: true,
      EnableVideoPlaybackTranscoding: true,
      EnablePlaybackRemuxing: true,
      ForceRemoteSourceTranscoding: false,
      EnableSyncTranscoding: true,
      EnableMediaConversion: true,
      EnableLiveTvAccess: true,
      EnableLiveTvManagement: false,
      EnableSharedDeviceControl: true,
      EnableRemoteControlOfOtherUsers: false,
      EnableCollectionManagement: false,
      EnableSubtitleManagement: false,
      EnableLyricManagement: false,
      EnableUserPreferenceAccess: true,
      SyncPlayAccess: "CreateAndJoinGroups",
      RemoteClientBitrateLimit: 20000000, // 20 Mbps
      MaxActiveSessions: 2,
      LoginAttemptsBeforeLockout: 3,
      EnableAllFolders: LIBRARY_IDS.length === 0,
      EnabledFolders: LIBRARY_IDS,
    }),
  });
  if (!policyRes.ok) {
    return await rollback("Couldn't finish setting up the account.", `Policy ${policyRes.status}: ${await policyRes.text()}`);
  }

  // Music libraries (Déise Sounds) stay out of the home screen's "Recently added" rows; Finamp still sees them
  const musicIds: string[] = [];
  try {
    const vf = await jf(`/Library/VirtualFolders`);
    if (vf.ok) for (const f of await vf.json() as Array<{ CollectionType?: string; ItemId?: string }>) {
      if (f.CollectionType === "music" && f.ItemId) musicIds.push(f.ItemId);
    }
  } catch { /* not worth failing a signup over */ }
  const latestExcludes = [...new Set([...((user.Configuration?.LatestItemsExcludes as string[] | undefined) ?? []), ...musicIds])];

  // Playback/display preferences — same as "Bayan"; English audio first, English subtitles only for foreign audio, forced ones shown automatically
  const configRes = await jf(`/Users/${user.Id}/Configuration`, {
    method: "POST",
    body: JSON.stringify({
      ...(user.Configuration ?? {}),
      SubtitleMode: "Smart",
      SubtitleLanguagePreference: "eng",
      AudioLanguagePreference: "eng",
      PlayDefaultAudioTrack: false,
      RememberAudioSelections: true,
      RememberSubtitleSelections: true,
      EnableNextEpisodeAutoPlay: true,
      HidePlayedInLatest: true,
      DisplayMissingEpisodes: false,
      LatestItemsExcludes: latestExcludes,
    }),
  });
  if (!configRes.ok) {
    return await rollback("Couldn't finish setting up the account.", `Configuration ${configRes.status}: ${await configRes.text()}`);
  }

  const { error: insErr } = await db.from("jellyfin_accounts").insert({
    username,
    email,
    jellyfin_user_id: user.Id,
    invite_code: invite,
  });
  if (insErr) return await rollback("Couldn't finish setting up the account.", `accounts insert: ${insErr.message}`);

  // Welcome email (best effort: the account is already created, so a mail failure is only logged)
  if (BREVO_API_KEY && MAIL_FROM) {
    try {
      const resetLink = PAGE_URL ? `${PAGE_URL}#forgot` : "";
      await sendEmail(
        email,
        "Your Déise Picture House account is ready",
        `<p>Hi ${escapeHtml(username)},</p>
         <p>Your account has been created. You can sign in now:</p>
         <p><a href="${JELLYFIN_URL}" style="display:inline-block;padding:10px 18px;background:#d6aa52;color:#2a0a0e;font-weight:bold;border-radius:6px;text-decoration:none">Open Déise Picture House</a></p>
         <p><b>Username:</b> ${escapeHtml(username)}<br>
            <b>Server address</b> (for the Jellyfin app on TV, phone or tablet): ${escapeHtml(JELLYFIN_URL)}</p>
         ${resetLink ? `<p>Forgot your password later? Reset it here: <a href="${resetLink}">${escapeHtml(resetLink)}</a></p>` : ""}
         <p>Enjoy!</p>`,
      );
    } catch (e) {
      await logError("signup-email", username, String(e));
    }
  }

  return reply(200, { ok: true, username, server: JELLYFIN_URL });
}

// ─── request-reset ──────────────────────────────────────────────────
async function requestReset(body: Record<string, string>, ipHash: string) {
  const login = (body.login ?? "").trim();
  // Always the same answer, so the page can't be used to discover accounts.
  const generic = reply(200, {
    ok: true,
    message: "If that account exists, a reset link has been sent to its email address.",
  });
  if (!login || login.length > 254) return reply(400, { error: "Enter your username or email." });

  if (await isLimited("reset-request", ipHash)) return tooMany();
  await recordAttempt("reset-request", ipHash);

  // Case-insensitive exact match. % and _ are escaped so they can't act as wildcards
  // (otherwise typing "%" would match every account).
  const exact = login.replace(/[\\%_]/g, (c) => "\\" + c);
  const q = db.from("jellyfin_accounts").select("id, username, email");
  const { data: accounts } = login.includes("@")
    ? await q.ilike("email", exact)
    : await q.ilike("username", exact);
  if (!accounts?.length) return generic;

  for (const acct of accounts) {
    const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count } = await db
      .from("jellyfin_reset_tokens")
      .select("id", { count: "exact", head: true })
      .eq("account_id", acct.id)
      .gte("created_at", since);
    if ((count ?? 0) >= MAX_RESETS_PER_HOUR) continue;

    const token = randomToken();
    await db.from("jellyfin_reset_tokens").insert({
      account_id: acct.id,
      token_hash: await sha256(token),
      expires_at: new Date(Date.now() + RESET_TTL_MINUTES * 60 * 1000).toISOString(),
    });

    const link = `${PAGE_URL}${PAGE_URL.includes("?") ? "&" : "?"}reset=${token}`;
    try {
      await sendEmail(
        acct.email,
        "Reset your Déise Picture House password",
        `<p>Hi ${escapeHtml(acct.username)},</p>
         <p>Someone asked to reset the password for your Déise Picture House account.
            Click below to choose a new one. The link works once and expires in ${RESET_TTL_MINUTES} minutes.</p>
         <p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#d6aa52;color:#2a0a0e;font-weight:bold;border-radius:6px;text-decoration:none">Choose a new password</a></p>
         <p>If you didn't ask for this, you can ignore this email; your password hasn't changed.</p>`,
      );
    } catch (e) {
      await logError("request-reset", acct.username, String(e));
    }
  }
  return generic;
}

// ─── reset ──────────────────────────────────────────────────────────
async function reset(body: Record<string, string>) {
  const token = (body.token ?? "").trim();
  const password = body.password ?? "";
  if (!/^[0-9a-f]{64}$/.test(token)) return reply(400, { error: "This reset link is invalid." });
  if (!passwordOk(password)) return reply(400, { error: "Password must be at least 8 characters." });

  const { data: row } = await db
    .from("jellyfin_reset_tokens")
    .select("id, account_id, expires_at, used_at, jellyfin_accounts(username, jellyfin_user_id)")
    .eq("token_hash", await sha256(token))
    .maybeSingle();

  if (!row || row.used_at || new Date(row.expires_at) < new Date()) {
    return reply(400, { error: "This reset link is invalid or has expired. Please request a new one." });
  }

  // Mark used first, only if still unused (stops the same link working twice)
  const { data: marked } = await db
    .from("jellyfin_reset_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("id", row.id)
    .is("used_at", null)
    .select("id");
  if (!marked?.length) return reply(400, { error: "This reset link has already been used." });

  // deno-lint-ignore no-explicit-any
  const acct = row.jellyfin_accounts as any;
  const res = await jf(`/Users/${acct.jellyfin_user_id}/Password`, {
    method: "POST",
    body: JSON.stringify({ NewPw: password, ResetPassword: false }),
  });
  if (!res.ok) {
    await db.from("jellyfin_reset_tokens").update({ used_at: null }).eq("id", row.id);
    await logError("reset", acct.username, `Password ${res.status}: ${await res.text()}`);
    return reply(502, { error: "Couldn't change the password right now. Please try again." });
  }

  // Invalidate any other outstanding links for this account
  await db
    .from("jellyfin_reset_tokens")
    .update({ used_at: new Date().toISOString() })
    .eq("account_id", row.account_id)
    .is("used_at", null);

  return reply(200, { ok: true, username: acct.username, server: JELLYFIN_URL });
}

// ─── rotate-invite (monthly) ────────────────────────────────────────
// Called by the pg_cron job (see migrations/…_monthly_invites.sql) with a random secret that
// only the database holds. Creates a fresh code and emails it to the owner. The code is never
// returned in the response, so it doesn't end up in pg_net's response log.
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O or 1/I; 32 letters, so % 32 is unbiased

function newInviteCode() {
  const b = crypto.getRandomValues(new Uint8Array(8));
  const s = [...b].map((x) => CODE_ALPHABET[x % 32]).join("");
  return `DEISE-${s.slice(0, 4)}-${s.slice(4)}`;
}

function sameText(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function rotateInvite(body: Record<string, string>) {
  const given = (body.secret ?? "").trim();
  const { data: expected, error } = await db.rpc("jellyfin_rotate_secret");
  if (error || typeof expected !== "string" || !given || !sameText(given, expected)) {
    return reply(400, { error: "Unknown action." }); // same answer as any unknown action
  }
  if (!BREVO_API_KEY || !MAIL_FROM || !INVITE_EMAIL_TO) {
    await logError("rotate-invite", null, "BREVO_API_KEY, MAIL_FROM or INVITE_EMAIL_TO not set");
    return reply(500, { error: "Not configured." });
  }

  const now = new Date();
  const month = now.toLocaleString("en-GB", { month: "long", year: "numeric", timeZone: "Europe/London" });
  // Valid until 7 days into next month, so a code handed out on the 30th still works for a week.
  const expires = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 8));
  const until = new Date(expires.getTime() - 1).toLocaleString("en-GB", {
    day: "numeric", month: "long", year: "numeric", timeZone: "Europe/London",
  });

  let code = "";
  for (let i = 0; i < 5 && !code; i++) {
    const c = newInviteCode();
    const { error: insErr } = await db.from("jellyfin_invites").insert({
      code: c,
      note: `monthly ${now.toISOString().slice(0, 7)}`,
      max_uses: INVITE_MAX_USES,
      expires_at: expires.toISOString(),
    });
    if (!insErr) code = c;
  }
  if (!code) {
    await logError("rotate-invite", null, "could not insert a new code");
    return reply(500, { error: "Couldn't create a code." });
  }

  try {
    await sendEmail(
      INVITE_EMAIL_TO,
      `Your Déise Picture House invite code for ${month}`,
      `<p>Here is this month's invite code:</p>
       <p style="font-size:24px;font-weight:bold;letter-spacing:2px;font-family:monospace">${code}</p>
       <p>It allows ${INVITE_MAX_USES} sign-ups and works until ${escapeHtml(until)}.</p>
       ${PAGE_URL ? `<p>Sign-up page to send with it: <a href="${PAGE_URL}">${escapeHtml(PAGE_URL)}</a></p>` : ""}
       <p>Only you receive this email. Last month's code keeps working until the 7th, then stops on its own.</p>`,
    );
  } catch (e) {
    await logError("rotate-invite", null, String(e));
    return reply(500, { error: "Code created but the email failed." });
  }
  return reply(200, { ok: true });
}

// ─── router ─────────────────────────────────────────────────────────
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "Method not allowed" });
  if (!JELLYFIN_URL || !JELLYFIN_API_KEY) return reply(500, { error: "Server is not configured yet." });

  let body: Record<string, string>;
  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Invalid request." });
  }

  if (!body || typeof body !== "object") return reply(400, { error: "Invalid request." });
  for (const k of ["username", "email", "password", "invite", "login", "token", "secret"] as const) {
    if (body[k] !== undefined && typeof body[k] !== "string") return reply(400, { error: "Invalid request." });
  }
  const ipHash = await sha256(`${clientIp(req)}:jellyfin-signup`);

  try {
    switch (body.action) {
      case "signup":
        return await signup(body, ipHash);
      case "request-reset":
        if (!BREVO_API_KEY || !MAIL_FROM || !PAGE_URL) {
          return reply(500, { error: "Password reset isn't set up yet." });
        }
        return await requestReset(body, ipHash);
      case "reset":
        return await reset(body);
      case "rotate-invite":
        return await rotateInvite(body);
      default:
        return reply(400, { error: "Unknown action." });
    }
  } catch (e) {
    await logError(String(body.action), body.username ?? null, String(e));
    return reply(500, { error: "Something went wrong. Please try again." });
  }
});
