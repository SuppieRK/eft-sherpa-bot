import type { CommunityConfig } from "../../config/community";
import { StableTwitchIdentityConflictError } from "../../domain/sherpa-repository";
import { normalizeTwitchLogin } from "../../domain/user-identity";
import { D1IdentityTransitions } from "../cloudflare/d1-identity-transitions";
import type { CloudflareEnvironment } from "../cloudflare/environment";
import { resolveReusedLogin } from "../twitch/twitch-api";
import { discordReceipt } from "./mutation-lifecycle";

export const DISCORD_LINK_TWITCH_COMMAND = "link-twitch";

const cookieName = "__Host-sherpa";
const ttl = 600;

async function digest(value: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function verifiedProfile(db: D1Database, actor: string) {
  return db
    .prepare(`SELECT twitch_login,twitch_user_id,in_game_name FROM user_mappings
    WHERE discord_user_id=? AND twitch_link_verified_at IS NOT NULL AND twitch_user_id IS NOT NULL AND twitch_login NOT GLOB 'retired-*'`)
    .bind(actor)
    .first<{ twitch_login: string; twitch_user_id: string; in_game_name: string | null }>();
}

export async function beginLink(env: CloudflareEnvironment, actor: string, interactionId: string) {
  if (!env.DISCORD_CLIENT_SECRET || !env.TWITCH_CLIENT_SECRET || !env.OAUTH_ORIGIN) return;
  const state = crypto.randomUUID();
  const now = Date.now();
  const [, attempt] = await env.DB.batch([
    discordReceipt(env.DB, interactionId, "link"),
    env.DB.prepare(`INSERT INTO twitch_link_attempts(discord_user_id,state_digest,phase,expires_at)
    SELECT ?,?,'start',? WHERE changes()=1 ON CONFLICT(discord_user_id) DO UPDATE SET state_digest=excluded.state_digest,
      phase='start',browser_digest=NULL,expires_at=excluded.expires_at`).bind(
      actor,
      await digest(state),
      now + ttl * 1000,
    ),
  ]);
  if (!attempt?.meta.changes) return;
  return `${env.OAUTH_ORIGIN}/oauth/start?state=${state}`;
}

function outcome(text: string, status: number) {
  return new Response(text, {
    status,
    headers: {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie": `${cookieName}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
    },
  });
}

async function exchange(
  env: CloudflareEnvironment,
  config: CommunityConfig,
  provider: string,
  code: string,
) {
  const discord = provider === "discord";
  const client = discord ? config.discord.applicationId : config.twitch.clientId;
  const secret = discord ? env.DISCORD_CLIENT_SECRET : env.TWITCH_CLIENT_SECRET;
  const base = env.DISCORD_API_BASE_URL ?? "https://discord.com/api/v10";
  if (!secret) throw new Error("Missing OAuth client");
  const token = await fetch(
    discord ? base + "/oauth2/token" : env.TWITCH_AUTH_BASE_URL + "/token",
    {
      method: "POST",
      // This Workers compatibility date supports manual redirects. Reject 3xx via ok below.
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      body: new URLSearchParams({
        client_id: client,
        client_secret: secret,
        code,
        grant_type: "authorization_code",
        redirect_uri: `${env.OAUTH_ORIGIN}/oauth/${provider}`,
      }),
    },
  );
  if (!token.ok) throw new Error("Authorization failed");
  const { access_token } = await token.json<{ access_token: string }>();
  if (!access_token) throw new Error("Missing grant");
  const headers = new Headers({ Authorization: "Bearer " + access_token });
  if (!discord) headers.set("Client-Id", client);
  const response = await fetch(discord ? base + "/users/@me" : env.TWITCH_API_BASE_URL + "/users", {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Identity unavailable");
  type Profile = { id: string; login?: string };
  return discord ? response.json<Profile>() : (await response.json<{ data: Profile[] }>()).data[0];
}

function invalid() {
  return outcome("This link has expired or is invalid. Return to Discord and try again.", 400);
}

async function linkProfile(
  env: CloudflareEnvironment,
  clientId: string,
  profile: { id: string; login?: string },
  actor: string,
  key: string,
  observed: number,
) {
  const login = normalizeTwitchLogin(profile.login ?? "");
  if (!login) return invalid();
  const db = env.DB;
  const mapping = await new D1IdentityTransitions(
    db,
    resolveReusedLogin(env, clientId),
  ).prepareRequestMapping({
    discordUserId: actor,
    twitchUserId: profile.id,
    twitchLogin: login,
    timestamp: observed,
    twitchObservationTimestamp: observed,
  });
  await db.batch([
    db
      .prepare(
        "DELETE FROM twitch_link_attempts WHERE discord_user_id=? AND state_digest=? AND phase='exchange' AND expires_at>?",
      )
      .bind(actor, key, Date.now()),
    db
      .prepare(`SELECT json(CASE WHEN changes()=1 AND NOT EXISTS(SELECT 1 FROM user_mappings
            WHERE (discord_user_id=?1 OR twitch_user_id=?2) AND twitch_link_verified_at IS NOT NULL
              AND (discord_user_id IS NOT ?1 OR twitch_user_id IS NOT ?2)) THEN 'true' ELSE 'identity conflict' END)`)
      .bind(actor, profile.id),
    ...mapping.statements,
    db
      .prepare(
        "UPDATE user_mappings SET twitch_link_verified_at=? WHERE discord_user_id=? AND twitch_user_id=?",
      )
      .bind(observed, actor, profile.id),
    db.prepare("SELECT json(CASE WHEN changes()=1 THEN 'true' ELSE 'stale identity' END)"),
  ]);
  return outcome("Accounts connected. Return to Discord and select Continue or use /request.", 200);
}

function redirectToProvider(
  env: CloudflareEnvironment,
  config: CommunityConfig,
  url: URL,
  start: boolean,
  browser: string,
  oauthState: string,
) {
  const provider = start ? "discord" : "twitch";
  const target = new URL(
    start ? "https://discord.com/oauth2/authorize" : env.TWITCH_AUTH_BASE_URL + "/authorize",
  );
  target.search = new URLSearchParams({
    client_id: start ? config.discord.applicationId : config.twitch.clientId,
    redirect_uri: `${url.origin}/oauth/${provider}`,
    response_type: "code",
    scope: start ? "identify" : "",
    state: oauthState,
  }).toString();
  return new Response(null, {
    status: 302,
    headers: {
      location: target.href,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie": `${cookieName}=${browser}; Max-Age=${ttl}; Path=/; Secure; HttpOnly; SameSite=Lax`,
    },
  });
}

function verificationFailure(error: unknown) {
  if (
    error instanceof StableTwitchIdentityConflictError ||
    (error instanceof Error && error.message.includes("identity_changed"))
  )
    return outcome(
      "Twitch could not confirm the name change. The accounts are still separate. Check your Twitch login before connecting again.",
      409,
    );
  if (error instanceof Error && error.message.includes("assignment conflict"))
    return outcome(
      "Both accounts have reserved or assigned requests. Ask the streamer to resolve them before linking.",
      409,
    );
  if (error instanceof Error && error.message.includes("malformed JSON"))
    return outcome("Link unavailable. Check your accounts with the streamer and try again.", 409);
  return outcome("Could not verify the accounts. Return to Discord and try again.", 503);
}

async function advanceLink(db: D1Database, key: string) {
  const oauthState = crypto.randomUUID();
  const advanced = await db
    .prepare(`UPDATE twitch_link_attempts SET state_digest=?,phase='twitch'
          WHERE state_digest=? AND phase='exchange' AND expires_at>?`)
    .bind(await digest(oauthState), key, Date.now())
    .run();
  return advanced.meta.changes ? oauthState : undefined;
}

export async function authorize(
  request: Request,
  env: CloudflareEnvironment,
  config: CommunityConfig,
) {
  const url = new URL(request.url);
  const phase = url.pathname.slice("/oauth/".length);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (url.origin !== env.OAUTH_ORIGIN || !state || !["start", "discord", "twitch"].includes(phase))
    return invalid();
  const start = phase === "start";
  const browser = start
    ? crypto.randomUUID()
    : request.headers
        .get("cookie")
        ?.split(/;\s*/)
        .find((part) => part.startsWith(cookieName + "="))
        ?.slice(cookieName.length + 1);
  if (!browser || (!start && !code)) return invalid();
  const binding = await digest(browser);
  const next = crypto.randomUUID();
  const key = await digest(next);
  const db = env.DB;
  const observed = Date.now();
  const attempt = await db
    .prepare(`UPDATE twitch_link_attempts SET state_digest=?,browser_digest=?,phase=?
    WHERE state_digest=? AND phase=? AND browser_digest IS ? AND expires_at>?
    RETURNING discord_user_id`)
    .bind(
      key,
      binding,
      start ? "discord" : "exchange",
      await digest(state),
      phase,
      start ? null : binding,
      observed,
    )
    .first<{ discord_user_id: string }>();
  if (!attempt) return invalid();
  const actor = attempt.discord_user_id;
  if (start) return redirectToProvider(env, config, url, true, browser, next);
  try {
    const profile = await exchange(env, config, phase, code ?? "");
    if (!profile?.id) return invalid();
    if (phase === "twitch")
      return await linkProfile(env, config.twitch.clientId, profile, actor, key, observed);
    if (profile.id !== actor)
      return outcome(
        "Use the Discord account that started this request. Return to Discord and try again.",
        403,
      );
    const oauthState = await advanceLink(db, key);
    if (!oauthState) return invalid();
    return redirectToProvider(env, config, url, false, browser, oauthState);
  } catch (error) {
    return verificationFailure(error);
  }
}
