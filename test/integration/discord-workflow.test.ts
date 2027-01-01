import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { type CommunityConfig, validateCommunityConfig } from "../../src/config/community";
import { TARKOV_MAPS } from "../../src/domain/maps/catalog";
import { recordActivity } from "../../src/infrastructure/cloudflare/activity";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { seedBooking } from "../fixtures/booking";
import { testCommunityConfig } from "../fixtures/community";

const callbackUrl = "https://example.com/webhooks/discord/interactions";
const timestamp = String(Math.floor(Date.now() / 1_000));
const changedAt = new Date(Number(timestamp) * 1_000);
let privateKey: CryptoKey;
let config: CommunityConfig;
let worker: ReturnType<typeof createWorker>;
let messageSequence = 0;
let messagePatchStatuses = new Map<string, number>();
let outbound: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];

const discordFetcher = {
  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url.endsWith("/threads/active")) return Response.json({ threads: [] });
    if (request.url.endsWith("/channels")) return Response.json([]);
    const body =
      request.method === "POST" || request.method === "PATCH"
        ? ((await request.json()) as Record<string, unknown>)
        : {};
    outbound.push({ method: request.method, url: request.url, body });
    if (request.method === "DELETE") {
      return new Response(null, { status: 204 });
    }
    const existingId = /\/messages\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (request.method === "PATCH" && existingId !== undefined) {
      const status = messagePatchStatuses.get(existingId) ?? 200;
      if (status !== 200) return new Response(null, { status });
    }
    const id = existingId ?? `message-${++messageSequence}`;
    return Response.json({ id });
  },
} as Pick<Fetcher, "fetch">;

const testEnvironment = {
  ...(env as CloudflareEnvironment),
  DISCORD_API_BASE_URL: "https://discord.test/api/v10",
  DISCORD_API_FETCHER: discordFetcher,
} satisfies CloudflareEnvironment;

function encodeHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signedRequest(body: unknown, signedTimestamp = timestamp): Promise<Request> {
  const rawBody = JSON.stringify(body);
  const signature = encodeHex(
    await crypto.subtle.sign(
      "Ed25519",
      privateKey,
      new TextEncoder().encode(`${signedTimestamp}${rawBody}`),
    ),
  );
  return new Request(callbackUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": signature,
      "X-Signature-Timestamp": signedTimestamp,
    },
    body: rawBody,
  });
}

function context(overrides: Record<string, unknown> = {}) {
  const interactionId = typeof overrides.id === "string" ? overrides.id : "discord-interaction";
  return {
    id: interactionId,
    token: `token-${interactionId}`,
    application_id: config.discord.applicationId,
    guild_id: config.discord.guildId,
    channel_id: config.discord.requestChannelId,
    member: { user: { id: "requester", username: "DiscordViewer" }, roles: [] },
    ...overrides,
  };
}

async function deferredCompletion(
  response: Response,
  interactionId: string,
): Promise<Record<string, unknown>> {
  expect(await response.json()).toMatchObject({ type: 5, data: { flags: 64 } });
  const completion = outbound.findLast(
    (request) =>
      request.method === "PATCH" &&
      request.url.includes(`/token-${interactionId}/messages/@original`),
  );
  expect(completion).toBeDefined();
  return completion?.body ?? {};
}

function requestModal(
  interactionId: string,
  gameMode: "pvp-seasonal" | "pvp" | "pve" = "pve",
  legacy = false,
  mapId = "customs",
  objective = "Complete a task",
) {
  const text = (customId: string, value: string) => ({
    type: 18,
    component: { type: 4, custom_id: customId, value },
  });
  return context({
    id: interactionId,
    type: 5,
    data: {
      custom_id: legacy ? "request:create:v1" : `request:create:v2:${gameMode}`,
      components: [
        text("request:twitch-name", "TwitchViewer"),
        text("request:in-game-name", "Helpful PMC"),
        { type: 18, component: { type: 3, custom_id: "request:map", values: [mapId] } },
        text("request:objective", objective),
        text("request:notes", "Bring markers"),
      ],
    },
  });
}

function seedTwitchRequest(index: number, mapId = "customs"): Promise<number> {
  return seedBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: `pull-delivery-${index}`,
    twitchUserId: `pull-twitch-${index}`,
    twitchLogin: `pull_viewer_${index}`,
    gameMode: "pve",
    inGameName: `Pull PMC ${index}`,
    mapId,
    objective: `Pull goal ${index}`,
    observedAt: new Date(changedAt.getTime() + index),
  });
}

beforeAll(async () => {
  const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  privateKey = keyPair.privateKey;
  config = {
    ...testCommunityConfig,
    discord: {
      ...testCommunityConfig.discord,
      publicKey: encodeHex(
        (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
      ),
    },
  };
  expect(validateCommunityConfig(config)).toEqual([]);
  worker = createWorker(config);
});

beforeEach(() => {
  vi.restoreAllMocks();
  outbound = [];
  messageSequence = 0;
  messagePatchStatuses = new Map();
});

async function seedVerifiedViewer() {
  await env.DB.prepare(
    "INSERT INTO users(discord_user_id,twitch_login,twitch_user_id,twitch_prompted) VALUES('requester','twitchviewer','stable-viewer',1)",
  ).run();
}
describe("Discord request workflow", () => {
  beforeEach(seedVerifiedViewer);
  it("rejects a correctly signed interaction after the replay window", async () => {
    const staleTimestamp = String(Math.floor(Date.now() / 1_000) - 11 * 60);
    const response = await worker.fetch(
      await signedRequest(context({ type: 2, data: { type: 1, name: "queue" } }), staleTimestamp),
      testEnvironment,
      createExecutionContext(),
    );
    expect(response.status).toBe(401);
  });

  it("creates a bounded request and directs the viewer to queue", async () => {
    const missingMode = await worker.fetch(
      await signedRequest(context({ type: 2, data: { type: 1, name: "request" } })),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await missingMode.json()).toMatchObject({
      type: 4,
      data: { content: expect.stringContaining("Select PvE, PvP, or PvP Seasonal") },
    });
    const command = await signedRequest(
      context({
        type: 2,
        data: {
          type: 1,
          name: "request",
          options: [{ name: "mode", type: 3, value: "pve" }],
        },
      }),
    );
    const modal = await worker.fetch(command, testEnvironment, createExecutionContext());
    expect(await modal.json()).toMatchObject({
      type: 9,
      data: {
        components: expect.arrayContaining([
          expect.objectContaining({ description: "Maximum 150 characters." }),
          expect.objectContaining({ description: "Optional. Maximum 250 characters." }),
        ]),
      },
    });
    const response = await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      data: {
        content: expect.stringContaining("EFT **Helpful PMC**"),
      },
    });
    const duplicate = await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await duplicate.json()).toMatchObject({
      data: {
        content: expect.stringContaining("Already received"),
      },
    });
    await expect(
      env.DB.prepare(
        `SELECT count(*) AS count FROM event_receipts
         WHERE platform = 0 AND delivery_id = 'create-request'`,
      ).first(),
    ).resolves.toEqual({ count: 0 });
    await expect(
      env.DB.prepare(
        `SELECT count(*) AS count FROM help_requests
         WHERE source_delivery_id = 'create-request'`,
      ).first(),
    ).resolves.toEqual({ count: 1 });
  });

  it("accepts a legacy request modal as PvE", async () => {
    const response = await worker.fetch(
      await signedRequest(requestModal("legacy-request", "pvp", true)),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      data: { content: expect.stringContaining("PvE · Customs") },
    });
    expect(
      await env.DB.prepare(
        `SELECT game_mode AS gameMode FROM help_requests WHERE source_delivery_id = 'legacy-request'`,
      ).first(),
    ).toEqual({ gameMode: 2 });
  });

  it("rejects invalid new modal mode state with private retry guidance", async () => {
    const invalid = requestModal("invalid-mode") as Record<string, unknown>;
    const data = invalid.data as Record<string, unknown>;
    data.custom_id = "request:create:v2:invalid";
    const response = await worker.fetch(
      await signedRequest(invalid),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { content: "Select a valid game mode and open `/request` again.", flags: 64 },
    });
  });

  it.each(["board:v7:review", "raid:v4:start:1"])(
    "rejects retired %s controls without changing bookings",
    async (custom_id) => {
      const response = await worker.fetch(
        await signedRequest(
          context({ id: "old-control", type: 3, data: { custom_id, values: ["1"] } }),
        ),
        testEnvironment,
        createExecutionContext(),
      );
      expect(JSON.stringify(await response.json())).toContain("retired");
      expect(outbound).toHaveLength(0);
    },
  );
});
describe("Discord staff insights workflow", () => {
  function staffCommand(name: "stats" | "transfer", staff = true) {
    return context({
      channel_id: config.discord.staffChannelId,
      id: `${name}-${staff ? "staff" : "viewer"}`,
      type: 2,
      member: staff
        ? {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          }
        : { user: { id: "viewer", username: "Viewer" }, roles: [] },
      data: { type: 1, name },
    });
  }

  it.each(["stats", "transfer"] as const)("denies /%s without revealing data", async (name) => {
    const response = await worker.fetch(
      await signedRequest(staffCommand(name, false)),
      testEnvironment,
      createExecutionContext(),
    );
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      type: 4,
      data: { content: expect.stringContaining("streamer or a volunteer"), flags: 64 },
    });
    expect(JSON.stringify(body)).not.toContain("embeds");
  });

  it.each(["stats", "transfer"] as const)("denies /%s outside the staff channel", async (name) => {
    const response = await worker.fetch(
      await signedRequest(
        context({ ...staffCommand(name), channel_id: config.discord.requestChannelId }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: {
        content: "Use this command in the staff channel as the streamer or a volunteer sherpa.",
        flags: 64,
      },
    });
  });

  it("returns independent caller-only statistics snapshots with no controls or pings", async () => {
    const first = await worker.fetch(
      await signedRequest(staffCommand("stats")),
      testEnvironment,
      createExecutionContext(),
    );
    const second = await worker.fetch(
      await signedRequest(
        context({
          ...staffCommand("stats"),
          id: "stats-streamer",
          member: { user: { id: config.discord.streamerUserId, username: "Streamer" }, roles: [] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    for (const response of [first, second]) {
      expect(await response.json()).toMatchObject({
        type: 4,
        data: {
          flags: 64,
          allowed_mentions: { parse: [] },
          components: [],
          embeds: [{ title: "All-time sherpa statistics" }],
        },
      });
    }
  });
});
async function activityInteraction(
  id: string,
  customId?: string,
  actor = "volunteer",
  messageId = "message-1",
  name = "activity",
  mode?: string,
) {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    await signedRequest(
      context({
        id,
        channel_id: config.discord.staffChannelId,
        member: {
          user: { id: actor, username: actor },
          roles: actor === "volunteer" ? [config.discord.volunteerRoleId] : [],
        },
        ...(customId
          ? { type: 3, message: { id: messageId }, data: { custom_id: customId, values: [] } }
          : {
              type: 2,
              data: {
                type: 1,
                name,
                options: mode ? [{ name: "mode", type: 3, value: mode }] : [],
              },
            }),
      }),
    ),
    testEnvironment,
    execution,
  );
  await waitOnExecutionContext(execution);
  return response;
}

it("activity list opens three staff messages with ten grouped rows and no duplicate on reopen", async () => {
  for (let i = 1; i <= 11; i++) await seedTwitchRequest(i, i === 1 ? "woods" : "customs");
  expect(await (await activityInteraction("deny", undefined, "viewer")).json()).toMatchObject({
    type: 4,
    data: { flags: 64 },
  });
  expect(outbound).toEqual([]);
  const completion = await deferredCompletion(await activityInteraction("open"), "open");
  const posts = outbound.filter((call) => call.method === "POST");
  expect(posts).toHaveLength(3);
  expect(posts.map((call) => JSON.stringify(call.body).match(/## ([^"\\]+)/)?.[1])).toEqual([
    "PvE",
    "PvP Seasonal",
    "PvP",
  ]);
  expect(JSON.stringify(completion)).toMatch(/\[PvE\].*\[PvP Seasonal\].*\[PvP\]/);
  const pve = posts.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  expect(pve).toMatchObject({ flags: 32768, allowed_mentions: { parse: [] } });
  const payload = JSON.stringify(pve);
  expect(payload).toContain(
    "11 open sherpa requests · 11 ready to take (requester active in the last hour)",
  );
  expect(JSON.stringify(posts[1]?.body)).toContain("No open requests.");
  expect(payload.match(/"label":"Take"/g)).toHaveLength(10);
  expect(payload.match(/Customs/g)).toHaveLength(1);
  expect(payload).not.toContain("Woods");
  expect(payload).toContain("Pull goal 2");
  expect(payload.match(/<t:\d+:R> · Last active <t:\d+:R>/g)).toHaveLength(10);
  expect(payload).not.toContain("Requested ");
  expect(payload).toContain("Next");
  expect(JSON.stringify(completion).match(/discord.com\/channels/g)).toHaveLength(3);
  await activityInteraction("open");
  await activityInteraction("again");
  expect(outbound.filter((call) => call.method === "POST")).toHaveLength(3);
});

function activityButton(body: unknown, label: string) {
  const found = JSON.stringify(body).match(
    new RegExp(`"label":"${label}","custom_id":"([^"]+)"`),
  )?.[1];
  if (!found) throw new Error(`Missing ${label}`);
  return found;
}

it("activity list fences shared navigation, preserves the page on sweep and resets on Refresh", async () => {
  for (let i = 1; i <= 12; i++) await seedTwitchRequest(i);
  await activityInteraction("open");
  const boardId =
    (await env.DB.prepare(
      "SELECT message_id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("message_id")) ?? "";
  const first = outbound.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  const next = activityButton(first, "Next");
  const latest = () => outbound.findLast((call) => call.url.endsWith(`/${boardId}`))?.body;
  await env.DB.exec(
    "UPDATE users SET last_active_at=last_active_at+1000 WHERE discord_user_id='pull-twitch-1'",
  );
  await activityInteraction("next", next, "volunteer", boardId);
  expect(JSON.stringify(latest())).toContain("Pull goal 11");
  const prev = activityButton(latest(), "Previous");
  await activityInteraction("stale", next, "volunteer", boardId);
  expect(activityButton(latest(), "Previous")).toBe(prev);
  const edits = outbound.length;
  await activityInteraction("next", next, "volunteer", boardId);
  expect(activityButton(latest(), "Previous")).toBe(prev);
  expect(outbound).toHaveLength(edits);
  expect(
    await env.DB.prepare(
      "SELECT count(*) FROM event_receipts WHERE event_type='activity:page'",
    ).first("count(*)"),
  ).toBe(0);
  await seedTwitchRequest(13);
  await worker.scheduled({ scheduledTime: changedAt.getTime() + 1000 }, testEnvironment);
  expect(JSON.stringify(latest())).toContain("Pull goal 13");
  await env.DB.exec(
    "UPDATE users SET last_active_at=last_active_at+1000 WHERE discord_user_id='pull-twitch-11'",
  );
  await activityInteraction("prev", activityButton(latest(), "Previous"), "volunteer", boardId);
  expect(JSON.stringify(latest())).not.toContain("Pull goal 11");
  await activityInteraction("again", activityButton(latest(), "Next"), "volunteer", boardId);
  expect(JSON.stringify(latest())).toContain("Pull goal 11");
  await env.DB.exec(
    "UPDATE users SET last_active_at=last_active_at+1000 WHERE discord_user_id='pull-twitch-11'",
  );
  await activityInteraction("refresh", activityButton(latest(), "Refresh"), "volunteer", boardId);
  expect(JSON.stringify(latest())).not.toContain("Pull goal 11");
});

it("keeps navigation consumed when an older chat redraw finishes before the new page", async () => {
  for (let i = 1; i <= 21; i++) await seedTwitchRequest(i);
  await activityInteraction("open");
  const next = activityButton(outbound.find((c) => c.method === "POST")?.body, "Next");
  await env.DB.exec(
    "UPDATE users SET last_active_at=last_active_at+600000 WHERE discord_user_id='pull-twitch-1'",
  );
  const fetchMessage = discordFetcher.fetch.bind(discordFetcher);
  let edits = 0;
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(discordFetcher, "fetch").mockImplementation(async (url, init) => {
    if (init?.method === "PATCH" && typeof url === "string" && url.endsWith("/message-1")) {
      edits++;
      if (edits === 1) await activityInteraction("navigate", next, "volunteer", "message-1");
      if (edits === 2) {
        blocked.resolve();
        await resume.promise;
      }
    }
    return fetchMessage(url, init);
  });
  const publishing = worker.scheduled(
    { scheduledTime: changedAt.getTime() + 2000 },
    testEnvironment,
  );
  await blocked.promise;
  try {
    const superseded = activityButton(
      outbound.find((c) => c.method === "PATCH" && c.url.endsWith("/message-1"))?.body,
      "Next",
    );
    await activityInteraction("skip", superseded, "volunteer", "message-1");
  } finally {
    resume.resolve();
  }
  await publishing;
  expect(
    await env.DB.prepare("SELECT anchor_id FROM activity_board_messages WHERE game_mode=2").first(
      "anchor_id",
    ),
  ).toBe(10);
});

it("privately explains the four-person limit when the streamer tries to take a fifth requester", async () => {
  const repo = new D1MvpRepository(env.DB);
  const actor = config.discord.streamerUserId;
  for (let id = 1; id <= 5; id++) {
    await seedTwitchRequest(id);
    if (id < 5)
      expect(
        await repo.changeAssignment({
          action: "take",
          requestId: id,
          actor,
          streamer: true,
          revision: 0,
          now: changedAt.getTime(),
        }),
      ).toBe(true);
  }
  await activityInteraction("open");
  const take = activityButton(outbound.find((call) => call.method === "POST")?.body, "Take");
  const denied = await activityInteraction("fifth", take, actor);
  expect(await denied.json()).toMatchObject({
    type: 4,
    data: { flags: 64, content: expect.stringContaining("four") },
  });
  expect(
    await env.DB.prepare("SELECT taken_by_discord_user_id FROM help_requests WHERE id=5").first(
      "taken_by_discord_user_id",
    ),
  ).toBeNull();
});

it("activity list takes silently and allows only the leader to manage without an override", async () => {
  await seedTwitchRequest(1);
  await activityInteraction("open");
  const boardId =
    (await env.DB.prepare(
      "SELECT message_id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("message_id")) ?? "";
  const first = outbound.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  const take = activityButton(first, "Take");
  const latest = () => outbound.findLast((call) => call.url.endsWith(`/${boardId}`))?.body;
  const missing = await activityInteraction("no-board", take, "volunteer", "");
  expect(JSON.stringify(await missing.json())).toContain("Use the current activity board");
  const obsolete = await activityInteraction("wrong-board", take, "volunteer", "replaced");
  expect(JSON.stringify(await obsolete.json())).toContain("Use the current activity board");
  await activityInteraction("take", take, "volunteer", boardId);
  expect(
    await env.DB.prepare(
      "SELECT count(*) FROM event_receipts WHERE delivery_id IN ('take','wrong-board')",
    ).first("count(*)"),
  ).toBe(0);
  expect(outbound.filter((call) => call.method === "POST")).toHaveLength(3);
  const manage = activityButton(latest(), "Manage");
  expect(JSON.stringify(latest())).toContain("<@volunteer>");
  const header =
    "**pull\\_viewer\\_1** · **<@pull-twitch-1>** · <t:" +
    timestamp +
    ":R> · Last active <t:" +
    timestamp +
    ":R>";
  for (const payload of [first, latest(), await staffRequests("headers")]) {
    expect(JSON.stringify(payload)).toContain(JSON.stringify(header).slice(1, -1));
  }
  expect(JSON.stringify(latest())).toContain(`<t:${timestamp}:R> · Last active <t:${timestamp}:R>`);
  await env.DB.prepare("UPDATE users SET last_active_at=last_active_at+600000").run();
  await worker.scheduled({ scheduledTime: changedAt.getTime() + 60000 }, testEnvironment);
  expect(JSON.stringify(latest())).toContain(
    `<t:${timestamp}:R> · Last active <t:${Number(timestamp) + 600}:R>`,
  );
  const privatePanel = await (
    await activityInteraction("manage", manage, "volunteer", boardId)
  ).json();
  expect(privatePanel).toMatchObject({ type: 4, data: { flags: 64 } });
  expect(JSON.stringify(privatePanel)).toContain("EFT Pull PMC 1");
  const release = activityButton(privatePanel, "Release");
  const complete = activityButton(privatePanel, "Complete");
  expect(activityButton(privatePanel, "Ping")).toBeTruthy();
  expect(activityButton(privatePanel, "Cancel request")).toBeTruthy();
  const confirm = await (await activityInteraction("complete", complete)).json();
  expect(JSON.stringify(confirm)).toContain("Customs");
  expect(activityButton(confirm, "Confirm")).toBeTruthy();
  await activityInteraction("release", release);
  expect(activityButton(latest(), "Take")).not.toBe(take);
  await activityInteraction("old", activityButton(confirm, "Confirm"));
  expect(
    await env.DB.prepare("SELECT state,taken_by_discord_user_id FROM help_requests").first(),
  ).toEqual({ state: 1, taken_by_discord_user_id: null });
});

it("activity list sends one volunteer Ping per Manage panel and never renews activity", async () => {
  await seedTwitchRequest(1);
  await env.DB.exec("UPDATE help_requests SET map_id='the-lab'");
  await activityInteraction("open");
  const boardId =
    (await env.DB.prepare(
      "SELECT message_id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("message_id")) ?? "";
  const first = outbound.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  await activityInteraction("take", activityButton(first, "Take"), "volunteer", boardId);
  const manage = activityButton(
    outbound.findLast((call) => call.url.endsWith(`/${boardId}`))?.body,
    "Manage",
  );
  const panel = await (await activityInteraction("manage", manage, "volunteer", boardId)).json();
  const ping = activityButton(panel, "Ping");
  await activityInteraction("ping", ping);
  await activityInteraction("double-click", ping);
  const calls = () =>
    outbound.filter(
      (call) => call.method === "POST" && call.url.includes(config.discord.requestChannelId),
    );
  expect(calls()).toHaveLength(1);
  expect(calls()[0]?.body).toMatchObject({
    allowed_mentions: { parse: [], users: ["pull-twitch-1"] },
  });
  expect(calls()[0]?.body.content).toContain("<@volunteer>");
  expect(calls()[0]?.body.content).toContain(
    "PvE · The Lab. Bring: Each player: TerraGroup Labs access keycard.",
  );
  const second = await (await activityInteraction("reopen", manage, "volunteer", boardId)).json();
  await activityInteraction("second", activityButton(second, "Ping"));
  expect(calls()).toHaveLength(2);
  expect(await env.DB.prepare("SELECT last_active_at FROM users").first("last_active_at")).toBe(
    changedAt.getTime() + 1,
  );
});

it.each(["new", "conflict"])(
  "links after booking, preserves ownership and fences OAuth replays (%s)",
  async (scenario) => {
    await interact({}, requestModal("before-link"));
    if (scenario === "conflict")
      await env.DB.prepare(
        "INSERT INTO users(discord_user_id,twitch_login,twitch_user_id) VALUES('other','former','stable-twitch')",
      ).run();
    const runtime = {
      ...testEnvironment,
      DISCORD_CLIENT_SECRET: "test-discord",
      TWITCH_CLIENT_SECRET: "test-twitch",
      OAUTH_ORIGIN: "https://example.com",
    };
    const request = async () =>
      worker.fetch(
        await signedRequest(
          context({
            id: "booking",
            type: 2,
            data: { name: "link-twitch", type: 1 },
          }),
        ),
        runtime,
        createExecutionContext(),
      );
    const prompt = await (await request()).json<{
      data: { components: { components: { url: string }[] }[] };
    }>();
    expect(prompt).toMatchObject({ type: 4, data: { flags: 64 } });
    const link = prompt.data.components[0]?.components[0]?.url ?? "";
    expect(JSON.stringify(await (await request()).json())).not.toContain("/oauth/start");
    const get = (url: string, cookie = "") =>
      worker.fetch(new Request(url, { headers: { cookie } }), runtime, createExecutionContext());
    const start = await get(link);
    const cookie = start.headers.get("set-cookie")?.split(";")[0] ?? "";
    const callback = (redirect: Response) => {
      const params = new URL(redirect.headers.get("location") ?? "").searchParams;
      return `${params.get("redirect_uri")}?code=example&state=${params.get("state")}`;
    };
    expect(start.headers.get("location")).toContain("discord.com/oauth2/authorize");
    expect(cookie).toBeTruthy();
    const replies = [
      { access_token: "discord-token" },
      { id: "requester" },
      { access_token: "twitch-token" },
      { data: [{ id: "stable-twitch", login: "twitchviewer" }] },
    ];
    const requests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      // Let workerd validate each request before substituting the provider response.
      requests.push(new Request(input, init));
      return Promise.resolve(Response.json(replies.shift()));
    });
    expect((await get(callback(start))).status).toBe(400);
    const twitch = await get(callback(start), cookie);
    expect(twitch.status, await twitch.clone().text()).toBe(302);
    expect(twitch.headers.get("location")).toContain("id.twitch.tv/oauth2/authorize");
    expect((await get(callback(start), cookie)).status).toBe(400);
    const result = await get(callback(twitch), cookie);
    expect((await get(callback(twitch), cookie)).status).toBe(400);
    expect(result.status).toBe(scenario === "new" ? 200 : 409);
    expect(
      await env.DB.prepare(
        "SELECT twitch_user_id FROM users WHERE discord_user_id='requester'",
      ).raw(),
    ).toEqual([[scenario === "new" ? "stable-twitch" : null]]);
    expect(
      await env.DB.prepare("SELECT discord_user_id,in_game_name FROM help_requests").raw(),
    ).toEqual([["requester", "Helpful PMC"]]);
    if (scenario === "new") {
      const link = await interact({ name: "link-twitch" });
      const prompt = await interact({ custom_id: activityButton(link, "Disconnect") });
      await interact({ custom_id: activityButton(prompt, "Confirm") });
      expect(await env.DB.prepare("SELECT twitch_user_id FROM users").raw()).toEqual([[null]]);
      expect(JSON.stringify(await interact({}, requestModal("new-one")))).not.toContain(
        "Connect Twitch",
      );
    }
    expect(
      requests
        .filter((request) => request.method === "POST")
        .map((request) => request.headers.get("content-type")),
    ).toEqual([
      expect.stringContaining("application/x-www-form-urlencoded"),
      expect.stringContaining("application/x-www-form-urlencoded"),
    ]);
  },
);
it.each([200, 429, 503])(
  "updates Seasonal after a PvE Take without waiting for cron (first edit %i)",
  async (status) => {
    const repo = new D1MvpRepository(env.DB);
    await seedVerifiedViewer();
    for (const gameMode of ["pve", "pvp-seasonal"] as const) {
      await repo.createRequest({
        sourceDeliveryId: gameMode,
        discordUserId: "requester",
        gameMode,
        mapId: "customs",
        objective: "Help",
        inGameName: "Player",
        observedAt: changedAt,
      });
    }
    await activityInteraction("open");
    const actor = config.discord.streamerUserId;
    const posts = outbound.filter((call) => call.method === "POST");
    const pve = activityButton(posts[0]?.body, "Take");
    const seasonal = activityButton(posts[1]?.body, "Take");
    const fetchMessage = discordFetcher.fetch.bind(discordFetcher);
    let edits = 0;
    vi.spyOn(discordFetcher, "fetch").mockImplementation(async (url, init) => {
      if (
        init?.method === "PATCH" &&
        typeof url === "string" &&
        url.endsWith("/messages/message-2")
      ) {
        edits++;
        if (edits === 1 && status !== 200)
          return new Response(null, { status, headers: { "Retry-After": "0.05" } });
      }
      return fetchMessage(url, init);
    });
    await activityInteraction("take-pve", pve, actor, "message-1");
    expect(
      await env.DB.prepare("SELECT count(*) n FROM help_requests WHERE board_visible=1").first("n"),
    ).toBe(1);
    const stale = await activityInteraction("stale-seasonal", seasonal, actor, "message-2");
    expect(JSON.stringify(await stale.json())).toContain("This request changed");
    expect(
      await env.DB.prepare(
        "SELECT count(*) n FROM help_requests WHERE taken_by_discord_user_id IS NOT NULL",
      ).first("n"),
    ).toBe(1);
    const edited = (id: string) =>
      JSON.stringify(
        outbound.findLast((c) => c.method === "PATCH" && c.url.endsWith(`/${id}`))?.body ?? {},
      );
    expect(edited("message-1")).toContain("Manage");
    expect(edited("message-2")).toContain("No requesters are currently available.");
    expect(edits).toBe(status === 200 ? 1 : 2);
  },
);

it.each([4, 5, 10])(
  "keeps the first button with the requester and pages across %i maps",
  async (groups) => {
    const maps = [
      "factory",
      "customs",
      "woods",
      "lighthouse",
      "shoreline",
      "reserve",
      "interchange",
      "streets-of-tarkov",
      "the-lab",
      "ground-zero",
    ];
    for (const i of maps.keys()) await seedTwitchRequest(i + 1, maps[i % groups]);
    await activityInteraction("open");
    const first = outbound.find((call) => call.method === "POST")?.body;
    const payload = JSON.stringify(first);
    expect(payload.match(/"type":\d+/g)?.length).toBeLessThanOrEqual(40);
    const size = groups === 4 ? 10 : groups === 5 ? 9 : 8;
    expect(payload.match(/"label":"Take"/g)).toHaveLength(size);
    expect(payload.match(/"content":"### [^"]+"},{"type":9/g)).toHaveLength(Math.min(groups, size));
    expect(payload).not.toContain('"type":9,"components":[{"type":10,"content":"###');
    if (size === 10) return;
    const latest = () => outbound.findLast((c) => c.url.endsWith("/message-1"))?.body;
    await activityInteraction("next", activityButton(first, "Next"));
    const last = JSON.stringify(latest());
    expect(last.match(/"label":"Take"/g)).toHaveLength(10 - size);
    const ids = (body: string) => body.match(/activity:take:\d+:\d+/g) ?? [];
    expect(new Set([...ids(payload), ...ids(last)]).size).toBe(10);
    await activityInteraction("prev", activityButton(latest(), "Previous"));
    expect(ids(JSON.stringify(latest()))).toEqual(ids(payload));
  },
);

it.each(["Cancel request", "Complete", "Release"])(
  "restores all modes after Take and %s even when Seasonal is rate limited twice",
  async (action) => {
    const repo = new D1MvpRepository(env.DB);
    await seedVerifiedViewer();
    for (const [gameMode, mapId] of [
      ["pve", "woods"],
      ["pvp-seasonal", "woods"],
      ["pvp", "customs"],
      ["pvp", "woods"],
    ] as const) {
      await repo.createRequest({
        sourceDeliveryId: gameMode + mapId,
        discordUserId: "requester",
        gameMode,
        mapId,
        objective: "Help",
        inGameName: "Player",
        observedAt: changedAt,
      });
    }
    await activityInteraction("open");
    const actor = config.discord.streamerUserId;
    const pvp = outbound.filter((c) => c.method === "POST")[2]?.body;
    await activityInteraction("take", activityButton(pvp, "Take"), actor, "message-3");
    const latest = (id: number) =>
      outbound.findLast((c) => c.method === "PATCH" && c.url.endsWith(`/message-${id}`))?.body;
    const panel = await (
      await activityInteraction("manage", activityButton(latest(3), "Manage"), actor, "message-3")
    ).json();
    const control = activityButton(panel, action);
    const confirm =
      action === "Release"
        ? control
        : activityButton(
            await (await activityInteraction("action", control, actor)).json(),
            "Confirm",
          );
    const send = discordFetcher.fetch.bind(discordFetcher);
    let limited = 0;
    vi.spyOn(discordFetcher, "fetch").mockImplementation(async (url, init) => {
      if (
        init?.method === "PATCH" &&
        typeof url === "string" &&
        url.endsWith("/messages/message-2") &&
        limited++ < 2
      )
        return Response.json({ retry_after: 0.03 }, { status: 429 });
      return send(url, init);
    });
    await activityInteraction("confirm", confirm, actor);
    for (const id of [3, 1, 2]) expect(JSON.stringify(latest(id))).toContain("Take");
    expect(limited).toBe(3);
    expect(
      await env.DB.prepare(
        "SELECT count(*) n FROM activity_board_messages WHERE version<>rendered",
      ).first("n"),
    ).toBe(0);
  },
);

it("drains a Seasonal refresh that was already publishing when PvE was taken", async () => {
  await seedTwitchRequest(1);
  await seedBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "seasonal",
    twitchUserId: "pull-twitch-1",
    twitchLogin: "pull_viewer_1",
    gameMode: "pvp-seasonal",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    observedAt: changedAt,
  });
  await activityInteraction("open");
  const posts = outbound.filter((c) => c.method === "POST");
  const fetchMessage = discordFetcher.fetch.bind(discordFetcher);
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  vi.spyOn(discordFetcher, "fetch").mockImplementation(async (url, init) => {
    if (
      init?.method === "PATCH" &&
      typeof url === "string" &&
      url.endsWith("/messages/message-2")
    ) {
      blocked.resolve();
      await resume.promise;
    }
    return fetchMessage(url, init);
  });
  const refreshing = activityInteraction(
    "refresh",
    activityButton(posts[1]?.body, "Refresh"),
    "volunteer",
    "message-2",
  );
  await blocked.promise;
  try {
    await activityInteraction(
      "take",
      activityButton(posts[0]?.body, "Take"),
      config.discord.streamerUserId,
      "message-1",
    );
  } finally {
    resume.resolve();
  }
  await refreshing;
  const edits = outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/message-2"));
  expect(edits).toHaveLength(2);
  expect(JSON.stringify(edits.at(-1)?.body)).toContain("No requesters are currently available.");
});

it.each([403, 429, 503])(
  "bounds retries for persistent activity edit failures (%i) and recovers on sweep",
  async (status) => {
    await activityInteraction("open");
    messagePatchStatuses.set("message-2", status);
    await activityInteraction("refresh-lists");
    const seasonalEdits = () =>
      outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/message-2"));
    expect(seasonalEdits()).toHaveLength(status === 503 ? 2 : 1);
    const pending = () =>
      env.DB.prepare(
        "SELECT game_mode FROM activity_board_messages WHERE rendered<version AND lease_token IS NULL",
      ).all();
    expect((await pending()).results).toEqual([{ game_mode: 0 }]);
    messagePatchStatuses.clear();
    await worker.scheduled({ scheduledTime: changedAt.getTime() + 60000 }, testEnvironment);
    expect((await pending()).results).toEqual([]);
  },
);

it("activity list reconciles deleted messages and cleans up posts on a failed save", async () => {
  await activityInteraction("open");
  const query = env.DB.prepare("SELECT message_id FROM activity_board_messages WHERE game_mode=2");
  const id = (await query.first<string>("message_id")) ?? "";
  messagePatchStatuses.set(id, 404);
  await env.DB.prepare(
    "CREATE TRIGGER reject_board BEFORE UPDATE OF rendered ON activity_board_messages WHEN NEW.game_mode=2 BEGIN SELECT RAISE(ABORT,'save failed'); END",
  ).run();
  await activityInteraction("retry");
  expect(outbound.filter((c) => c.method === "DELETE")).toHaveLength(1);
  expect(await query.first("message_id")).toBe(id);
  await env.DB.prepare("DROP TRIGGER reject_board").run();
  await activityInteraction("recover");
  expect(await query.first("message_id")).not.toBe(id);
  const posts = await env.DB.prepare(
    "SELECT game_mode,version=rendered synced FROM activity_board_messages ORDER BY length(message_id),message_id",
  ).all();
  expect(posts.results).toEqual([2, 0, 1].map((game_mode) => ({ game_mode, synced: 1 })));
});

it("activity list streamer Ping skips a revoked Twitch contact on a Discord booking", async () => {
  await seedTwitchRequest(1);
  await env.DB.prepare("UPDATE users SET twitch_login=NULL,twitch_user_id=NULL").run();
  await activityInteraction("open");
  const board =
    (await env.DB.prepare(
      "SELECT message_id id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("id")) ?? "";
  const first = outbound.find((c) => JSON.stringify(c.body).includes("PvE"))?.body;
  const actor = config.discord.streamerUserId;
  await activityInteraction("take", activityButton(first, "Take"), actor, board);
  const manage = activityButton(
    outbound.findLast((c) => c.url.endsWith(`/${board}`))?.body,
    "Manage",
  );
  const panel = await (await activityInteraction("manage", manage, actor, board)).json();
  expect(JSON.stringify(panel)).toContain("Ping sends to Discord.");
});

it("activity list immediately publishes a new Discord booking without waiting for polling", async () => {
  await seedVerifiedViewer();
  await activityInteraction("open");
  const board = await env.DB.prepare(
    "SELECT message_id id FROM activity_board_messages WHERE game_mode=2",
  ).first<string>("id");
  const execution = createExecutionContext();
  const result = await worker.fetch(
    await signedRequest(requestModal("fresh")),
    testEnvironment,
    execution,
  );
  expect(await result.json()).toMatchObject({ type: 4 });
  await waitOnExecutionContext(execution);
  const edit = outbound.find((call) => call.method === "PATCH" && call.url.endsWith(`/${board}`));
  expect(JSON.stringify(edit?.body ?? {})).toContain("activity:take:");
});

const staffRequests = async (
  id: string,
  customId?: string,
  actor = config.discord.streamerUserId,
  mode?: string,
) => (await activityInteraction(id, customId, actor, "private", "requests", mode)).json();

it("keeps Last active on private requests after the one-hour sweep", async () => {
  await seedTwitchRequest(1);
  const observed = changedAt.getTime() + 1;
  await worker.scheduled({ scheduledTime: observed + 61 * 60_000 }, testEnvironment);
  const page = JSON.stringify(await staffRequests("after-expiry"));
  expect(page).toContain(`Last active <t:${Math.floor(observed / 1000)}:R>`);
  expect(
    await env.DB.prepare(
      "SELECT available_count FROM activity_board_messages WHERE game_mode=2",
    ).first("available_count"),
  ).toBe(0);
});

it("distinguishes idle requests and displays their age only on the private staff list", async () => {
  await seedTwitchRequest(1);
  await seedTwitchRequest(2);
  await env.DB.exec("UPDATE users SET expiry_processed=1");
  await env.DB.exec("UPDATE users SET last_active_at=NULL");
  await activityInteraction("idle");
  expect(JSON.stringify(outbound)).toContain("2 open sherpa requests · 0 ready to take");
  expect(JSON.stringify(outbound)).toContain("No requesters are currently available.");
  const volunteer = await staffRequests("read", undefined, "volunteer");
  expect(volunteer).toMatchObject({
    type: 4,
    data: { flags: 32832, allowed_mentions: { parse: [] } },
  });
  expect(JSON.stringify(volunteer)).toContain(":R> · Last active N/A");
  expect(JSON.stringify(volunteer)).not.toContain("Requested <t:");
  expect(JSON.stringify(volunteer)).toContain("Last active N/A");
  expect(JSON.stringify(volunteer)).not.toContain("Remove");
  expect(JSON.stringify(await staffRequests("viewer", undefined, "viewer"))).not.toContain(
    "Pull goal",
  );
  expect(JSON.stringify(await staffRequests("mode", undefined, "volunteer", "pvp"))).toContain(
    "PvP · Requests",
  );
});

it("pages by creation and id, confirms silent removal, and backs up from an emptied last page", async () => {
  for (let i = 1; i <= 11; i++) await seedTwitchRequest(i);
  await env.DB.exec("UPDATE help_requests SET created_at=10000");
  const first = await staffRequests("first");
  expect(JSON.stringify(first)).toContain("11 open sherpa requests");
  expect(JSON.stringify(first)).toContain("Last active <t:");
  expect(JSON.stringify(first).match(/"label":"Remove"/g)).toHaveLength(10);
  const page = await staffRequests("second", activityButton(first, "Next"));
  expect(JSON.stringify(page)).toContain("Pull goal 11");
  const confirmation = await staffRequests("confirm", activityButton(page, "Remove"));
  expect(JSON.stringify(confirmation)).toContain("Pull goal 11");
  const back = await staffRequests("back", activityButton(confirmation, "Back"));
  expect(JSON.stringify(back)).toContain("Pull goal 11");
  const remove = activityButton(confirmation, "Remove");
  await staffRequests("forged", remove, "volunteer");
  expect(
    await env.DB.prepare("SELECT open_count FROM activity_board_messages WHERE game_mode=2").first(
      "open_count",
    ),
  ).toBe(11);
  const result = await staffRequests("yes", remove);
  expect(result).toMatchObject({ type: 7 });
  expect(JSON.stringify(result)).toContain("10 open");
  expect(JSON.stringify(result)).toContain("Pull goal 1");
  expect(JSON.stringify(result)).not.toContain("Pull goal 11");
  await staffRequests("yes", remove);
  expect(
    await env.DB.prepare("SELECT open_count FROM activity_board_messages WHERE game_mode=2").first(
      "open_count",
    ),
  ).toBe(10);
  expect(outbound).toEqual([]);
});

it("rejects a stale confirmation and lets the streamer review and remove a newly assigned request", async () => {
  await seedTwitchRequest(1);
  const first = await staffRequests("first");
  const confirmation = await staffRequests("confirm", activityButton(first, "Remove"));
  await new D1MvpRepository(env.DB).changeAssignment({
    action: "take",
    requestId: 1,
    revision: 0,
    actor: "sherpa",
    streamer: true,
    now: Date.now(),
  });
  const stale = await staffRequests("stale", activityButton(confirmation, "Remove"));
  expect(JSON.stringify(stale)).toContain("changed");
  const page = await staffRequests("review");
  expect(JSON.stringify(page)).toContain("1 open sherpa request");
  expect(JSON.stringify(page)).toContain("Pull goal");
  expect(JSON.stringify(page)).toContain("With <@sherpa>");
  const again = await staffRequests("again", activityButton(page, "Remove"));
  expect(JSON.stringify(again)).toContain("With <@sherpa>");
  const result = await staffRequests("cancel-reserved", activityButton(again, "Remove"));
  expect(JSON.stringify(result)).toContain("0 open sherpa requests");
});

it("removes individual assignments without credit and releases the viewer's other request", async () => {
  const repo = new D1MvpRepository(env.DB);
  const requestId = await seedTwitchRequest(1);
  await seedBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: "sibling",
    twitchUserId: "pull-twitch-1",
    twitchLogin: "pull_viewer_1",
    gameMode: "pve",
    inGameName: "PMC",
    mapId: "woods",
    objective: "Sibling",
    observedAt: new Date(changedAt.getTime() + 2),
  });
  expect(
    await repo.changeAssignment({
      action: "take",
      actor: "guide",
      streamer: true,
      requestId,
      revision: 0,
      now: changedAt.getTime(),
    }),
  ).toBe(true);
  const volunteer = JSON.stringify(await staffRequests("restricted", undefined, "volunteer"));
  expect(volunteer).toContain("With <@guide>");
  expect(volunteer).not.toContain("Busy elsewhere");
  expect(volunteer).not.toContain("Remove");
  const page = await staffRequests("assigned");
  const confirm = await staffRequests("confirm-assigned", activityButton(page, "Remove"));
  expect(JSON.stringify(confirm)).toContain("With <@guide>");
  const button = activityButton(confirm, "Remove");
  await staffRequests("forged", button, "volunteer");
  const result = await staffRequests("unassign", button);
  expect(JSON.stringify(result)).toContain("1 open sherpa request");
  expect(JSON.stringify(result)).toContain("Sibling");
  expect(
    await env.DB.prepare(
      "SELECT available_count FROM activity_board_messages WHERE game_mode=2",
    ).first("available_count"),
  ).toBe(1);
  expect(
    await env.DB.prepare("SELECT helped_requests FROM staff_statistics_summary").first(
      "helped_requests",
    ),
  ).toBe(0);
});

it("rejects incomplete or malformed private review controls before a removal", async () => {
  await seedTwitchRequest(1);
  for (const control of [
    "requests:2:remove:0:0:1:",
    "requests:2:remove::0:1:0",
    "requests:2:remove:0:0:1:0:6",
    "requests:2:ask:0:0:1:0:0",
    "requests:2:next",
    "requests:2:prev:1:1:1",
    "requests:2:first:1:1",
  ]) {
    const response = await staffRequests(`malformed-${control}`, control);
    expect(response).toMatchObject({ type: 4, data: { content: "Open /requests again." } });
  }
  expect(await env.DB.prepare("SELECT state FROM help_requests").first("state")).toBe(1);
});

it("keeps the previous page's last request when Next becomes empty concurrently", async () => {
  for (let i = 1; i <= 11; i++) await seedTwitchRequest(i);
  const first = await staffRequests("nav");
  await env.DB.prepare("UPDATE help_requests SET state=3 WHERE id=11").run();
  const current = await staffRequests("next-empty", activityButton(first, "Next"));
  expect(JSON.stringify(current)).toContain("Pull goal 10");
  expect(JSON.stringify(current).match(/"label":"Remove"/g)).toHaveLength(10);
});

it("fits ten escaped goals, pages both ways, and lets activity change during confirmation", async () => {
  for (let i = 1; i <= 12; i++) await seedTwitchRequest(i);
  await env.DB.prepare("UPDATE help_requests SET objective=?,notes='private'")
    .bind("*".repeat(150))
    .run();
  await activityInteraction("open");
  const board = JSON.stringify(
    outbound.find((c) => c.method === "POST" && JSON.stringify(c.body).includes("PvE"))?.body,
  );
  expect(board.match(/Last active/g)).toHaveLength(10);
  expect(
    Array.from(
      board.matchAll(/"content":("(?:[^"\\]|\\.)*")/g),
      (match) => JSON.parse(match[1] ?? '""') as string,
    ).join("").length,
  ).toBeLessThanOrEqual(4000);
  const first = await staffRequests("long");
  const body = JSON.stringify(first);
  expect(body).not.toContain("private");
  const text = Array.from(
    body.matchAll(/"content":("(?:[^"\\]|\\.)*")/g),
    (match) => JSON.parse(match[1] ?? '""') as string,
  );
  expect(text).toHaveLength(11);
  expect(text.join("").length).toBeLessThanOrEqual(4000);
  for (const entry of body.matchAll(/"custom_id":"([^"]+)"/g))
    expect(entry[1]?.length).toBeLessThanOrEqual(100);
  const second = await staffRequests("forward", activityButton(first, "Next"));
  const previous = await staffRequests("previous", activityButton(second, "Previous"));
  expect(activityButton(previous, "Remove")).toBe(activityButton(first, "Remove"));
  const refresh = await staffRequests("refresh", activityButton(second, "Refresh"));
  expect(activityButton(refresh, "Remove")).toBe(activityButton(first, "Remove"));
  const confirmation = await staffRequests("pick", activityButton(second, "Remove"));
  await env.DB.exec("UPDATE users SET last_active_at=last_active_at+1000");
  const result = await staffRequests("remove", activityButton(confirmation, "Remove"));
  expect(JSON.stringify(result)).toContain("Request removed.");
  expect(JSON.stringify(result).match(/"label":"Remove"/g)).toHaveLength(1);
  expect(await env.DB.prepare("SELECT id FROM help_requests WHERE state=3").raw()).toEqual([[11]]);
});

async function interact(data: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
  const execution = createExecutionContext();
  const response = await worker.fetch(
    await signedRequest(
      context({ id: crypto.randomUUID(), type: data.custom_id ? 3 : 2, data, ...overrides }),
    ),
    testEnvironment,
    execution,
  );
  await waitOnExecutionContext(execution);
  expect(response.status).toBe(200);
  return response.json<Record<string, unknown>>();
}
it("books without Twitch, suggests linking once, prefills the last EFT and checks capacity before the form", async () => {
  const request = { name: "request", options: [{ name: "mode", value: "pve", type: 3 }] };
  expect(await interact(request)).toMatchObject({ type: 9 });
  const first = await interact({}, requestModal("first"));
  expect(first).toMatchObject({
    data: { flags: 64, content: expect.stringContaining("/link-twitch") },
  });
  expect(activityButton(first, "Connect Twitch")).toBe("link:start");
  expect(JSON.stringify(await interact(request))).toContain("Helpful PMC");
  expect(JSON.stringify(await interact({}, requestModal("second")))).not.toContain(
    "Connect Twitch",
  );
  expect(await env.DB.prepare("SELECT count(*) FROM twitch_link_attempts").raw()).toEqual([[0]]);
  for (let i = 2; i < 10; i++) await interact({}, requestModal(String(i)));
  expect(await interact(request)).toMatchObject({
    type: 4,
    data: { content: expect.stringContaining("10 open") },
  });
});
it("privately lists and cancels individual runs in the request channel only", async () => {
  await interact({}, requestModal("first"));
  await interact({}, requestModal("second"));
  expect(
    JSON.stringify(await interact({ name: "queue" }, { channel_id: "elsewhere" })),
  ).not.toContain("Cancel");
  const queue = await interact({ name: "queue" });
  expect(JSON.stringify(queue)).toContain("Helpful PMC");
  const ask = await interact({ custom_id: activityButton(queue, "Cancel") });
  const confirm = activityButton(ask, "Confirm");
  await interact({ custom_id: confirm }, { channel_id: "elsewhere" });
  await interact({ custom_id: confirm }, { member: { user: { id: "other" } } });
  expect(await env.DB.prepare("SELECT count(*) FROM help_requests WHERE state=1").raw()).toEqual([
    [2],
  ]);
  const updated = await interact({ custom_id: confirm });
  expect(updated).toMatchObject({ type: 7 });
  expect(activityButton(updated, "Cancel")).toBeTruthy();
  await interact({ custom_id: confirm });
  expect(await env.DB.prepare("SELECT count(*) FROM help_requests WHERE state=1").raw()).toEqual([
    [1],
  ]);
});
it("formats commands as inline code and keeps staff help private", async () => {
  const viewer = await interact({ name: "help" });
  expect(viewer).toMatchObject({
    data: {
      flags: 64,
      content: expect.stringMatching(
        /^## How to get help\nUse `\/request`,[\s\S]+Discord commands/,
      ),
    },
  });
  const commands = (reply: typeof viewer) =>
    (reply.data as { content: string }).content
      .split("\n")
      .filter((line) => line.includes(" · "))
      .map((line) => line.split(" · ")[0]);
  const publicCommands = ["`/request`", "`/queue`", "`/link-twitch`", "`/help`", "`!queue`"];
  expect(commands(viewer)).toEqual(publicCommands);
  expect(JSON.stringify(viewer)).not.toContain("/transfer");
  expect(commands(await interact({ name: "help" }, staff()))).toEqual([
    ...publicCommands,
    "`/activity`",
    "`/requests`",
    "`/stats`",
    "`/transfer`",
  ]);
});

function transfer(search: string, target = "200", bot = false) {
  return {
    name: "transfer",
    options: [
      { type: 3, name: "from", value: search },
      { type: 6, name: "to", value: target },
    ],
    resolved: {
      users: { [target]: { id: target, username: "New", bot } },
      members: { [target]: { roles: [] } },
    },
  };
}
const staff = () => ({
  channel_id: config.discord.staffChannelId,
  member: { user: { id: "volunteer" }, roles: [config.discord.volunteerRoleId] },
});
it("transfers all history by EFT, preserves credit, resolves double assignments and rejects stale or replayed confirmations", async () => {
  const repo = new D1MvpRepository(env.DB);
  const book = (id: string, owner: string) =>
    repo.createRequest({
      sourceDeliveryId: id,
      discordUserId: owner,
      discordDisplayName: "Former",
      gameMode: "pve",
      mapId: "woods",
      objective: "Loot",
      inGameName: "My PMC",
      observedAt: new Date(),
    });
  await book("a", "100");
  await book("b", "100");
  await book("c", "200");
  for (const requestId of [1, 3])
    await repo.changeAssignment({
      action: "take",
      requestId,
      actor: "s",
      revision: 0,
      streamer: false,
      now: Date.now(),
    });
  await env.DB.prepare(
    "UPDATE users SET twitch_login='name'||discord_user_id,twitch_user_id=discord_user_id",
  ).run();
  expect(JSON.stringify(await interact(transfer("100", "200", true), staff()))).not.toContain(
    "Confirm",
  );
  const abandoned = await interact(transfer("100"), staff());
  const back = await interact({ custom_id: activityButton(abandoned, "Back") }, staff());
  expect(back).toMatchObject({ type: 7, data: { components: [] } });
  expect(await env.DB.prepare("SELECT count(*) FROM users").raw()).toEqual([[2]]);
  await env.DB.prepare(
    "CREATE TRIGGER reject_rekey BEFORE UPDATE OF discord_user_id ON users BEGIN SELECT RAISE(ABORT,'unchanged key'); END",
  ).run();
  const search = await interact(transfer("my pm"), staff());
  expect(JSON.stringify(search)).toContain("100");
  const preview = await interact(transfer("name100"), staff());
  const confirm = activityButton(preview, "Confirm");
  await book("d", "100");
  await interact({ custom_id: confirm }, staff());
  expect(await env.DB.prepare("SELECT count(*) FROM users").raw()).toEqual([[2]]);
  const current = activityButton(await interact(transfer("100"), staff()), "Confirm");
  await interact({ custom_id: current });
  expect(await env.DB.prepare("SELECT count(*) FROM users").raw()).toEqual([[2]]);
  await interact({ custom_id: current }, staff());
  await interact({ custom_id: current }, staff());
  expect(await env.DB.prepare("SELECT discord_user_id,twitch_user_id FROM users").raw()).toEqual([
    ["200", "200"],
  ]);
  expect(
    await env.DB.prepare(
      "SELECT id,discord_user_id,taken_by_discord_user_id,board_visible FROM help_requests ORDER BY id",
    ).raw(),
  ).toEqual([
    [1, "200", null, null],
    [2, "200", null, null],
    [3, "200", "s", 1],
    [4, "200", null, null],
  ]);
  expect(
    await env.DB.prepare(
      "SELECT open_count,available_count FROM activity_board_messages WHERE game_mode=2",
    ).raw(),
  ).toEqual([[4, 0]]);
});
it("moves to an inactive new Discord member without copying activity or Twitch, even above the cap", async () => {
  for (let i = 0; i < 12; i++)
    await seedBooking({
      discordUserId: "100",
      sourcePlatform: "discord",
      sourceDeliveryId: String(i),
      twitchLogin: "viewer",
      twitchUserId: "11",
      gameMode: "pve",
      mapId: "woods",
      objective: "help",
      observedAt: new Date(),
    });
  const preview = await interact(transfer("100"), staff());
  const confirm = activityButton(preview, "Confirm");
  await env.DB.prepare(
    "CREATE TRIGGER reject_transfer BEFORE DELETE ON users BEGIN SELECT RAISE(ABORT,'transfer failed'); END",
  ).run();
  await expect(interact({ custom_id: confirm }, staff())).rejects.toThrow("transfer failed");
  expect(await env.DB.prepare("SELECT discord_user_id FROM users").raw()).toEqual([["100"]]);
  await env.DB.prepare("DROP TRIGGER reject_transfer").run();
  await interact({ custom_id: confirm }, staff());
  expect(
    await env.DB.prepare("SELECT discord_user_id,twitch_login,last_active_at FROM users").raw(),
  ).toEqual([["200", null, null]]);
  expect(
    await env.DB.prepare(
      "SELECT open_count,available_count FROM activity_board_messages WHERE game_mode=2",
    ).raw(),
  ).toEqual([[12, 0]]);
  const member = { user: { id: "200" } };
  const page = await interact({ name: "queue" }, { member });
  expect(await new D1MvpRepository(env.DB).bookingForm("200")).toMatchObject({ full: 1 });
  expect(JSON.stringify(page).match(/"label":"Cancel"/g)).toHaveLength(12);
  expect(
    await env.DB.prepare(
      "SELECT available_count FROM activity_board_messages WHERE game_mode=2",
    ).raw(),
  ).toEqual([[12]]);
});

it.each([10, 12, 13, 24, 25, 400])(
  "shows a queue of %i runs in one message within the Discord limits",
  async (runs) => {
    await env.DB.prepare("INSERT INTO users(discord_user_id) VALUES('requester')").run();
    await env.DB.prepare(`INSERT INTO help_requests(source_delivery_id,discord_user_id,in_game_name,map_id,game_mode,objective,created_at,updated_at)
 SELECT key,'requester',?2,json_extract(?3,'$['||(key%json_array_length(?3))||']'),0,?4,1700000000000,1700000000000 FROM json_each(?1)`)
      .bind(
        JSON.stringify(Array(runs).fill(1)),
        "_".repeat(64),
        JSON.stringify(TARKOV_MAPS.map((map) => map.id)),
        `loot ${"*".repeat(145)}`,
      )
      .run();
    // The last run has the sherpa. It must come first.
    await new D1MvpRepository(env.DB).changeAssignment({
      action: "take",
      requestId: runs,
      revision: 0,
      actor: "1234567890123456789",
      streamer: false,
      now: changedAt.getTime(),
    });
    for (const channel of [config.discord.requestChannelId, "elsewhere"]) {
      const metrics = new D1Metrics();
      const response = await worker.fetch(
        await signedRequest(
          context({ type: 3, data: { custom_id: "queue:list" }, channel_id: channel }),
        ),
        { ...testEnvironment, DB: instrumentD1Database(env.DB, metrics) },
        createExecutionContext(),
      );
      const body = await response.text();
      const texts = [...body.matchAll(/"content":"((?:[^"\\]|\\.)*)"/g)].map(
        ([, text]) => JSON.parse(`"${text}"`) as string,
      );
      expect(texts.join("").length).toBeLessThanOrEqual(4000);
      expect(body.match(/"type":/g)?.length).toBeLessThanOrEqual(1 + 40);
      expect(body.match(/<t:1700000000:R>/g)).toHaveLength(Math.min(runs, 25));
      expect(body.match(/loot/g)).toHaveLength(Math.min(runs, 25));
      expect(texts[1]).toContain("With <@1234567890123456789>");
      expect(body.includes("This list shows the first 25.")).toBe(runs > 25);
      expect(body.match(/"label":"Cancel"/g)?.length ?? 0).toBe(
        channel === "elsewhere" ? 0 : Math.min(runs, 12),
      );
      expect(body).not.toMatch(/Previous|Next/);
      // A longer queue must not cost more: each listed run reads one index row and one table row.
      expect(metrics.snapshot()).toMatchObject({ statements: 1, rowsWritten: 0 });
      expect(metrics.snapshot().rowsRead).toBeLessThanOrEqual(2 * Math.min(runs, 26) + 2);
    }
  },
);
it("moves completed and canceled history without changing leader credit or losing the only live assignment", async () => {
  const repo = new D1MvpRepository(env.DB);
  for (let id = 1; id <= 3; id++) {
    await seedBooking({
      discordUserId: "100",
      sourcePlatform: "discord",
      sourceDeliveryId: String(id),
      twitchLogin: "viewer",
      gameMode: "pve",
      mapId: "woods",
      objective: "help",
      observedAt: new Date(),
    });
    const args = { actor: "guide", requestId: id, now: Date.now(), streamer: false };
    await repo.changeAssignment({ ...args, action: "take", revision: 0 });
    if (id < 3)
      await repo.changeAssignment({
        ...args,
        revision: 1,
        action: id === 1 ? "complete" : "cancel",
      });
  }
  const before = await repo.getStaffStatistics();
  const prompt = await interact(transfer("100"), staff());
  await interact({ custom_id: activityButton(prompt, "Confirm") }, staff());
  expect(await repo.getStaffStatistics()).toEqual(before);
  expect(
    await env.DB.prepare(
      "SELECT state,taken_by_discord_user_id,board_visible FROM help_requests WHERE discord_user_id='200' ORDER BY id",
    ).raw(),
  ).toEqual([
    [2, "guide", null],
    [3, null, null],
    [1, "guide", 1],
  ]);
});
it.each([true, false])(
  "pings Discord independently and verifies Twitch names before a streamer Ping (%s)",
  async (found) => {
    await seedTwitchRequest(1);
    const actor = config.discord.streamerUserId;
    await env.DB.prepare(
      "INSERT INTO users(discord_user_id,twitch_user_id,twitch_login) VALUES(?,'guide','lead')",
    )
      .bind(actor)
      .run();
    await activityInteraction("open");
    const first = outbound.find((c) => JSON.stringify(c.body).includes("PvE"))?.body;
    await activityInteraction("take", activityButton(first, "Take"), actor);
    const manage = activityButton(
      outbound.findLast((c) => c.url.endsWith("/message-1"))?.body,
      "Manage",
    );
    const panel = await (await activityInteraction("manage", manage, actor)).json();
    const calls = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
      if (new URL(url instanceof Request ? url.url : url).pathname.endsWith("/users"))
        return Promise.resolve(
          Response.json({
            data: found
              ? [
                  { id: "pull-twitch-1", login: "renamed" },
                  { id: "guide", login: "current_guide" },
                ]
              : [],
          }),
        );
      return Promise.resolve(Response.json({ data: [{ message_id: "sent", is_sent: true }] }));
    });
    await activityInteraction("ping", activityButton(panel, "Ping"), actor);
    expect(
      outbound.filter(
        (c) => c.method === "POST" && c.url.includes(config.discord.requestChannelId),
      ),
    ).toHaveLength(1);
    if (found)
      expect(JSON.stringify(calls.mock.calls)).toContain("@renamed current_guide is ready");
    else expect(calls).toHaveBeenCalledTimes(1);
  },
);

it("refreshes the assigned card on Twitch disconnect even without activity after transfer", async () => {
  await seedBooking({
    discordUserId: "100",
    sourcePlatform: "discord",
    sourceDeliveryId: "one",
    twitchLogin: "viewer",
    gameMode: "pve",
    mapId: "woods",
    objective: "help",
    observedAt: new Date(),
  });
  await new D1MvpRepository(env.DB).changeAssignment({
    requestId: 1,
    revision: 0,
    actor: "s",
    action: "take",
    now: Date.now(),
    streamer: false,
  });
  const preview = await interact(transfer("100"), staff());
  await interact({ custom_id: activityButton(preview, "Confirm") }, staff());
  await env.DB.prepare(
    "UPDATE users SET twitch_login='old',twitch_user_id='22' WHERE discord_user_id='200'",
  ).run();
  await env.DB.prepare("UPDATE activity_board_messages SET version=1,rendered=1").run();
  await env.DB.prepare(
    "UPDATE users SET twitch_login=NULL,twitch_user_id=NULL WHERE discord_user_id='200' AND last_active_at IS NULL",
  ).run();
  expect(
    await env.DB.prepare(
      "SELECT version,available_count FROM activity_board_messages WHERE game_mode=2",
    ).raw(),
  ).toEqual([[2, 0]]);
});

it.each([false, true])(
  "publishes a deferred activity timestamp once without another message (assigned %s)",
  async (assigned) => {
    const now = changedAt.getTime();
    await seedBooking({
      discordUserId: "requester",
      sourcePlatform: "discord",
      sourceDeliveryId: "s",
      twitchLogin: "v",
      gameMode: "pve",
      mapId: "woods",
      objective: "Extract",
      observedAt: new Date(now - 56 * 60000),
    });
    if (assigned)
      await new D1MvpRepository(env.DB).changeAssignment({
        requestId: 1,
        actor: "s",
        revision: 0,
        now,
        action: "take",
        streamer: false,
      });
    await env.DB.prepare(
      "UPDATE activity_board_messages SET message_id='card',version=1,rendered=1,rendered_at=? WHERE game_mode=2",
    )
      .bind(now - 4 * 60000)
      .run();
    const seen = now - 3 * 60000;
    expect(await recordActivity(env.DB, 0, new Map([["requester", seen]]))).toBe(true);
    const edits = () => outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/card"));
    const clock = vi.spyOn(Date, "now");
    try {
      for (const minutes of [0, 1, 2]) {
        const scheduledTime = now + minutes * 60000;
        clock.mockReturnValue(scheduledTime);
        await worker.scheduled({ scheduledTime }, testEnvironment);
        expect(edits()).toHaveLength(minutes === 0 ? 0 : 1);
      }
      expect(JSON.stringify(edits()[0]?.body)).toContain(`Last active <t:${seen / 1000}:R>`);
    } finally {
      clock.mockRestore();
    }
  },
);

it.each([
  { runs: 26, renew: true },
  { runs: 400, renew: true },
  { runs: 400, renew: false },
])(
  "bounds signed /queue and background activity for $runs open runs (renewal $renew)",
  async ({ runs, renew }) => {
    const now = changedAt.getTime();
    await env.DB.prepare("INSERT INTO users(discord_user_id,last_active_at) VALUES('requester',?)")
      .bind(renew ? now - 10 * 60000 : null)
      .run();
    await env.DB.prepare(
      "INSERT INTO help_requests(source_delivery_id,discord_user_id,in_game_name,map_id,game_mode,objective,created_at,updated_at,board_visible) SELECT key,'requester','PMC','woods',2,'loot',1,1,?2 FROM json_each(?1)",
    )
      .bind(JSON.stringify(Array(runs).fill(1)), renew ? 1 : null)
      .run();
    await env.DB.prepare(
      "UPDATE activity_board_messages SET message_id='card',version=1,rendered=1,rendered_at=? WHERE game_mode=2",
    )
      .bind(now - 60000)
      .run();
    const metrics = new D1Metrics();
    const execution = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(context({ type: 2, data: { name: "queue" } })),
      { ...testEnvironment, DB: instrumentD1Database(env.DB, metrics) },
      execution,
    );
    await waitOnExecutionContext(execution);
    expect((await response.text()).match(/loot/g)).toHaveLength(25);
    expect(await env.DB.prepare("SELECT last_active_at FROM users").first("last_active_at")).toBe(
      now,
    );
    const costs = metrics.snapshot();

    expect(
      await env.DB.prepare(
        "SELECT available_count FROM activity_board_messages WHERE game_mode=2",
      ).first("available_count"),
    ).toBe(runs);
    if (!renew) {
      // Coming back from idle changes each run and its visibility index entry.
      // One additional call saves the updated page, regardless of queue length.
      expect(costs).toMatchObject({ statements: 4, bindingCalls: 4 });
      expect(costs.rowsRead).toBeLessThanOrEqual(2 * runs + 100);
      expect(costs.rowsWritten).toBeLessThanOrEqual(2 * runs + 8);
      return;
    }
    expect(costs).toMatchObject({ statements: 3, bindingCalls: 3 });
    expect(costs.rowsRead).toBeLessThanOrEqual(55);
    expect(costs.rowsWritten).toBeLessThanOrEqual(4);
  },
);

it("keeps activity observed while Discord edits a page for the next sweep", async () => {
  const now = changedAt.getTime();
  await seedTwitchRequest(1);
  await env.DB.prepare(
    "UPDATE activity_board_messages SET message_id='card',version=2,rendered=1,rendered_at=? WHERE game_mode=2",
  )
    .bind(now)
    .run();
  const send = discordFetcher.fetch.bind(discordFetcher);
  const seen = now + 6 * 60000;
  vi.spyOn(discordFetcher, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "PATCH")
      await recordActivity(env.DB, 0, new Map([["pull-twitch-1", seen]]));
    return send(input, init);
  });
  const cardEdits = () => outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/card"));
  const clock = vi.spyOn(Date, "now").mockReturnValue(seen);
  try {
    await worker.scheduled({ scheduledTime: seen }, testEnvironment);
    expect(cardEdits()).toHaveLength(1);
    clock.mockReturnValue(seen + 300000);
    await worker.scheduled({ scheduledTime: seen + 300000 }, testEnvironment);
    const edits = cardEdits();
    expect(edits).toHaveLength(2);
    expect(JSON.stringify(edits[0]?.body)).not.toContain(`Last active <t:${seen / 1000}:R>`);
    expect(JSON.stringify(edits[1]?.body)).toContain(`Last active <t:${seen / 1000}:R>`);
  } finally {
    clock.mockRestore();
  }
});

it("disconnects Twitch without scanning expired requests", async () => {
  await seedVerifiedViewer();
  await env.DB.prepare("UPDATE users SET last_active_at=1,expiry_processed=1").run();
  await env.DB.prepare(
    "INSERT INTO help_requests(source_delivery_id,discord_user_id,in_game_name,map_id,game_mode,objective,created_at,updated_at) SELECT key,'requester','PMC','woods',2,'loot',1,1 FROM json_each(?)",
  )
    .bind(JSON.stringify(Array(400).fill(1)))
    .run();
  const metrics = new D1Metrics();
  const execution = createExecutionContext();
  const response = await worker.fetch(
    await signedRequest(
      context({ type: 3, data: { custom_id: "link:disconnect:stable-viewer:confirm" } }),
    ),
    { ...testEnvironment, DB: instrumentD1Database(env.DB, metrics) },
    execution,
  );
  await waitOnExecutionContext(execution);
  expect(await response.text()).toContain("Twitch disconnected");
  expect(metrics.snapshot().rowsRead).toBeLessThanOrEqual(20);
});
