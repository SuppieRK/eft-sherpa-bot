import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { type CommunityConfig, validateCommunityConfig } from "../../src/config/community";
import type { StaffBoardRaid } from "../../src/domain/staff-board";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { synchronizeCanonicalBoard } from "../../src/infrastructure/discord/raid-messages";
import { createTwitchEventSubSignature } from "../../src/infrastructure/twitch/eventsub";
import { testCommunityConfig } from "../fixtures/community";

const callbackUrl = "https://example.com/webhooks/discord/interactions";
const timestamp = String(Math.floor(Date.now() / 1_000));
const changedAt = new Date(Number(timestamp) * 1_000);
let privateKey: CryptoKey;
let config: CommunityConfig;
let worker: ReturnType<typeof createWorker>;
let messageSequence = 0;
let deleteResponseStatus = 204;
let createResponseStatus = 200;
let messagePatchStatuses = new Map<string, number>();
let createBarrierTarget = 0;
let createBarrierResolvers: Array<() => void> = [];
let raidCallGate: Promise<void> | undefined;
let recordRaidCallStart: ((platform: "discord" | "twitch") => void) | undefined;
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
      return new Response(null, { status: deleteResponseStatus });
    }
    const existingId = /\/messages\/([^/]+)$/.exec(new URL(request.url).pathname)?.[1];
    if (request.method === "PATCH" && existingId !== undefined) {
      const status = messagePatchStatuses.get(existingId) ?? 200;
      if (status !== 200) return new Response(null, { status });
    }
    if (request.method === "POST" && createResponseStatus !== 200) {
      return new Response(null, { status: createResponseStatus });
    }
    if (
      request.method === "POST" &&
      request.url.includes(`/channels/${config.discord.requestChannelId}/messages`) &&
      raidCallGate !== undefined
    ) {
      recordRaidCallStart?.("discord");
      await raidCallGate;
    }
    if (request.method === "POST" && createBarrierTarget > 0) {
      await new Promise<void>((resolve) => {
        createBarrierResolvers.push(resolve);
        if (createBarrierResolvers.length === createBarrierTarget) {
          const resolvers = createBarrierResolvers;
          createBarrierTarget = 0;
          createBarrierResolvers = [];
          for (const release of resolvers) release();
        }
      });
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

async function seedActiveRaid(input: {
  interactionId: string;
  staffMessageId?: string;
}): Promise<{ repo: D1MvpRepository; raid: StaffBoardRaid }> {
  await worker.fetch(
    await signedRequest(requestModal(input.interactionId)),
    testEnvironment,
    createExecutionContext(),
  );
  const repo = new D1MvpRepository(env.DB);
  const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
  await repo.reviewRaid({ groupId: planned.id, changedAt });
  const reviewMessageId = input.staffMessageId ?? `seed-review-${planned.id}`;
  await repo.compareAndSetRaidStaffMessage({
    groupId: planned.id,
    messageId: reviewMessageId,
    changedAt,
  });
  let raid = await repo.startRaid({
    groupId: planned.id,
    leaderDiscordUserId: "volunteer",
    leaderType: "volunteer",
    requestTwitchCall: false,
    changedAt,
  });
  if (input.staffMessageId === undefined) {
    await repo.compareAndSetRaidStaffMessage({
      groupId: raid.id,
      expectedMessageId: reviewMessageId,
      changedAt,
    });
    raid = (await repo.getRaid(raid.id)) as StaffBoardRaid;
  }
  await repo.setCanonicalBoardMessage({
    messageId: "canonical-board",
    renderedVersion: 0,
    changedAt,
  });
  return { repo, raid };
}

async function activateRaid(input: {
  repo: D1MvpRepository;
  raid: StaffBoardRaid;
  leaderDiscordUserId: string;
  leaderType?: "streamer" | "volunteer";
  requestTwitchCall?: boolean;
  staffMessageId: string;
}): Promise<StaffBoardRaid> {
  await input.repo.reviewRaid({ groupId: input.raid.id, changedAt });
  await input.repo.compareAndSetRaidStaffMessage({
    groupId: input.raid.id,
    messageId: input.staffMessageId,
    changedAt,
  });
  return input.repo.startRaid({
    groupId: input.raid.id,
    leaderDiscordUserId: input.leaderDiscordUserId,
    leaderType: input.leaderType ?? "volunteer",
    requestTwitchCall: input.requestTwitchCall ?? false,
    canOverrideReservedLeader: input.leaderType === "streamer",
    changedAt,
  });
}

async function createRepositoryRequest(
  repo: D1MvpRepository,
  index: number,
  mapId = "customs",
): Promise<number> {
  const created = await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: `pull-delivery-${index}`,
    twitchUserId: `pull-twitch-${index}`,
    twitchLogin: `pull_viewer_${index}`,
    gameMode: "pve",
    inGameName: `Pull PMC ${index}`,
    mapId,
    objective: `Pull goal ${index}`,
    recipientLimit: 4,
    observedAt: new Date(changedAt.getTime() + index),
  });
  return created.request.id;
}

async function refreshBoard(interactionId: string): Promise<Response> {
  const executionContext = createExecutionContext();
  const response = await worker.fetch(
    await signedRequest(
      context({
        channel_id: config.discord.staffChannelId,
        member: {
          user: { id: "volunteer", username: "Volunteer" },
          roles: [config.discord.volunteerRoleId],
        },
        id: interactionId,
        type: 3,
        data: { custom_id: "board:v5:refresh", values: [] },
      }),
    ),
    testEnvironment,
    executionContext,
  );
  await waitOnExecutionContext(executionContext);
  return response;
}

async function submitRaidResult(input: {
  interactionId: string;
  raidId: number;
  result: "helped" | "unsuccessful" | "postpone_raid";
}): Promise<Response> {
  const executionContext = createExecutionContext();
  const response = await worker.fetch(
    await signedRequest(
      context({
        channel_id: config.discord.staffChannelId,
        member: {
          user: { id: "volunteer", username: "Volunteer" },
          roles: [config.discord.volunteerRoleId],
        },
        id: input.interactionId,
        type: 3,
        data: { custom_id: `raid:v1:result:${input.raidId}`, values: [input.result] },
      }),
    ),
    testEnvironment,
    executionContext,
  );
  await waitOnExecutionContext(executionContext);
  return response;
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
  deleteResponseStatus = 204;
  createResponseStatus = 200;
  messagePatchStatuses = new Map();
  createBarrierTarget = 0;
  createBarrierResolvers = [];
  raidCallGate = undefined;
  recordRaidCallStart = undefined;
});

async function seedVerifiedViewer() {
  await env.DB.prepare(
    "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_link_verified_at) VALUES('twitchviewer','stable-viewer','requester',1,1,1)",
  ).run();
}
describe("Discord progressive raid workflow", () => {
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
        content: "Your help request for PvE · Customs is in the queue. Use `/queue` to check it.",
      },
    });
    const duplicate = await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await duplicate.json()).toMatchObject({
      data: {
        content: "Your help request for PvE · Customs is in the queue. Use `/queue` to check it.",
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
         WHERE source_platform = 0 AND source_delivery_id = 'create-request'`,
      ).first(),
    ).resolves.toEqual({ count: 1 });
  });

  async function submitLab(id: string, goal: string) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(requestModal(id, "pve", false, "the-lab", goal)),
      testEnvironment,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return (await response.json<{ data: { content: string; flags: number } }>()).data;
  }

  it("confirms only one of two simultaneous submissions for the same mode and map", async () => {
    const replies = await Promise.all([
      submitLab("first", "First goal"),
      submitLab("second", "Second goal"),
    ]);
    expect(replies.map((reply) => reply.content)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("is in the queue"),
        expect.stringContaining("No new request was created"),
      ]),
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS total FROM raid_group_members WHERE state=0").first(
        "total",
      ),
    ).toBe(1);
  });

  it.each(["automatic", "frozen", "reserved"])(
    "explains a second Lab submission and preserves the %s booking",
    async (plan) => {
      expect((await submitLab("first-lab", "Original goal")).content).toContain("is in the queue");
      const booking = env.DB.prepare(
        `SELECT r.id, r.created_at, r.objective, m.group_id, m.position FROM help_requests r
       JOIN raid_group_members m ON m.request_id=r.id AND m.state=0`,
      );
      const original = (await booking.all<{ created_at: number }>()).results;
      expect(original).toHaveLength(1);
      if (plan === "frozen") await env.DB.prepare("UPDATE raid_groups SET automatic_fill=0").run();
      if (plan === "reserved")
        await env.DB.prepare(
          "UPDATE raid_groups SET leader_discord_user_id='leader',leader_type=1",
        ).run();
      await env.DB.prepare("DELETE FROM recent_activity").run();
      expect((await submitLab("first-lab", "Original goal")).content).toContain("is in the queue");
      expect(await env.DB.prepare("SELECT count(*) FROM recent_activity").first("count(*)")).toBe(
        0,
      );

      const data = await submitLab("second-lab", "Replacement goal");
      expect(data.flags).toBe(64);
      expect(data.content).toContain("**You already have an open request for PvE · The Lab.**");
      expect(data.content).toContain(
        "No new request was created. Your original goal and place are unchanged.",
      );
      expect(data.content).toContain("Use `/queue`");
      expect(data.content).toContain(`<t:${Math.floor(Number(original[0]?.created_at) / 1000)}:D>`);
      expect(data.content.includes("planned raid")).toBe(plan !== "automatic");
      expect((await booking.all()).results).toEqual(original);
      expect(
        await env.DB.prepare("SELECT board_visible FROM help_requests").first("board_visible"),
      ).toBe(plan === "automatic" ? 1 : null);
    },
  );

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

  it("shows caller status without queue totals and does not expose position command", async () => {
    await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const queue = await worker.fetch(
      await signedRequest(context({ id: "queue", type: 2, data: { type: 1, name: "queue" } })),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await queue.json()).toMatchObject({
      data: {
        content: "PvE · Customs: 1st in the PvE queue, no raids ahead.",
      },
    });
    const position = await worker.fetch(
      await signedRequest(
        context({ id: "position", type: 2, data: { type: 1, name: "position" } }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(position.status).toBe(400);
  });

  it("formats the board command in unauthorized guidance", async () => {
    const response = await worker.fetch(
      await signedRequest(
        context({ id: "board-denied", type: 2, data: { type: 1, name: "board" } }),
      ),
      testEnvironment,
      createExecutionContext(),
    );

    expect(await response.json()).toMatchObject({
      data: {
        content: "Use `/board` in the staff channel as the streamer or a volunteer sherpa.",
      },
    });
  });

  it("reviews before starting and safely rejects a retired attempt control", async () => {
    await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const staff = {
      channel_id: config.discord.staffChannelId,
      member: {
        user: { id: "volunteer", username: "Volunteer" },
        roles: [config.discord.volunteerRoleId],
      },
    };
    const boardContext = createExecutionContext();
    const board = await worker.fetch(
      await signedRequest(
        context({ ...staff, id: "board", type: 2, data: { type: 1, name: "board" } }),
      ),
      testEnvironment,
      boardContext,
    );
    await waitOnExecutionContext(boardContext);
    expect(await deferredCompletion(board, "board")).toMatchObject({
      content: expect.stringContaining("/message-1"),
    });
    const repo = new D1MvpRepository(env.DB);
    const raidId = (await repo.getBoardSnapshot(changedAt)).raids[0]?.id;
    expect(raidId).toBeDefined();
    const reviewContext = createExecutionContext();
    const review = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "review",
          type: 3,
          data: { custom_id: "board:v7:review", values: [String(raidId)] },
        }),
      ),
      testEnvironment,
      reviewContext,
    );
    await waitOnExecutionContext(reviewContext);
    expect(review.status).toBe(200);
    expect(await deferredCompletion(review, "review")).toMatchObject({
      content: expect.stringContaining("/message-2"),
    });
    expect(outbound.some((request) => request.url.includes(config.discord.requestChannelId))).toBe(
      false,
    );
    expect(await repo.getRaid(raidId ?? 0)).toMatchObject({
      state: "planned",
      automaticFill: false,
      discordCallStatus: "not_requested",
      twitchCallStatus: "not_requested",
      staffMessageId: "message-2",
    });
    const reviewMessage = outbound.find(
      (request) =>
        request.method === "POST" &&
        request.url.includes(`/channels/${config.discord.staffChannelId}/messages`) &&
        JSON.stringify(request.body).includes("review this proposed raid"),
    );
    expect(reviewMessage?.body).toMatchObject({
      content: "<@volunteer> review this proposed raid.",
      allowed_mentions: { parse: [], users: ["volunteer"] },
    });
    const startContext = createExecutionContext();
    const start = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "start",
          type: 3,
          data: { custom_id: `raid:v2:call:${raidId}`, values: [] },
        }),
      ),
      testEnvironment,
      startContext,
    );
    expect(start.status).toBe(200);
    expect(await start.json()).toMatchObject({ type: 7 });
    await waitOnExecutionContext(startContext);
    expect(outbound.filter((request) => request.method === "POST")).toHaveLength(3);
    const requestCall = outbound.find(
      (request) =>
        request.method === "POST" &&
        request.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
    );
    expect(requestCall?.body).toMatchObject({
      content: expect.stringContaining("Starting PvE · Customs"),
      allowed_mentions: { parse: [], users: ["volunteer", "requester"] },
    });
    expect(requestCall?.body.content).not.toEqual(expect.stringContaining("Bring:"));
    let raid = await repo.getRaid(raidId ?? 0);
    expect(raid).toMatchObject({
      state: "active",
      leaderDiscordUserId: "volunteer",
      discordCallStatus: "sent",
      twitchCallStatus: "not_requested",
      staffMessageId: "message-2",
    });
    const result = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "attempt-two",
          type: 3,
          data: { custom_id: `raid:v2:result:${raidId}`, values: ["unsuccessful"] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await result.json()).toMatchObject({
      type: 4,
      data: {
        flags: 64,
        content: expect.stringContaining("out of date"),
      },
    });
    raid = await repo.getRaid(raidId ?? 0);
    expect(raid).not.toHaveProperty("attemptCount");
    expect(
      outbound.filter((request) => request.url.includes(config.discord.requestChannelId)),
    ).toHaveLength(1);
  });

  it("reuses one review message and resolves concurrent review candidates", async () => {
    await worker.fetch(
      await signedRequest(requestModal("concurrent-review-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raidId = (await repo.getBoardSnapshot(changedAt)).raids[0]?.id ?? 0;
    const reviewRequest = async (id: string, userId: string) => {
      const executionContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({
            channel_id: config.discord.staffChannelId,
            member: {
              user: { id: userId, username: userId },
              roles: [config.discord.volunteerRoleId],
            },
            id,
            type: 3,
            data: { custom_id: "board:v7:review", values: [String(raidId)] },
          }),
        ),
        testEnvironment,
        executionContext,
      );
      await waitOnExecutionContext(executionContext);
      return response;
    };
    createBarrierTarget = 2;

    const responses = await Promise.all([
      reviewRequest("concurrent-review-one", "volunteer-one"),
      reviewRequest("concurrent-review-two", "volunteer-two"),
    ]);

    const creates = outbound.filter((request) => request.method === "POST");
    const deletes = outbound.filter((request) => request.method === "DELETE");
    expect(creates).toHaveLength(2);
    expect(deletes).toHaveLength(1);
    const retained = await repo.getRaid(raidId);
    expect(retained).toMatchObject({ state: "planned", automaticFill: false });
    expect(retained?.staffMessageId).toMatch(/^message-[12]$/);
    for (const [index, response] of responses.entries()) {
      expect(
        await deferredCompletion(response, `concurrent-review-${index === 0 ? "one" : "two"}`),
      ).toMatchObject({ content: expect.stringContaining(`/${retained?.staffMessageId}`) });
    }

    outbound = [];
    const repeated = await reviewRequest("repeat-review", "volunteer-one");
    expect(await deferredCompletion(repeated, "repeat-review")).toMatchObject({
      content: expect.stringContaining(`/${retained?.staffMessageId}`),
    });
    expect(outbound.filter((request) => request.method === "POST")).toHaveLength(0);
  });

  it("moves a requester during review without calling or starting the raid", async () => {
    await worker.fetch(
      await signedRequest(requestModal("review-move-first")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "review-move-second",
      twitchUserId: "review-move-twitch",
      twitchLogin: "second_viewer",
      gameMode: "pve",
      inGameName: "Second PMC",
      mapId: "customs",
      objective: "Second goal",
      recipientLimit: config.policies.recipientLimit,
      observedAt: changedAt,
    });
    const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    const staff = {
      channel_id: config.discord.staffChannelId,
      member: {
        user: { id: "volunteer", username: "Volunteer" },
        roles: [config.discord.volunteerRoleId],
      },
    };
    const moveReviewContext = createExecutionContext();
    await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "review-before-move",
          type: 3,
          data: { custom_id: "board:v7:review", values: [String(planned.id)] },
        }),
      ),
      testEnvironment,
      moveReviewContext,
    );
    await waitOnExecutionContext(moveReviewContext);
    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "review-move-destination",
      twitchUserId: "review-move-third",
      twitchLogin: "third_viewer",
      gameMode: "pve",
      inGameName: "Third PMC",
      mapId: "customs",
      objective: "Third goal",
      recipientLimit: config.policies.recipientLimit,
      observedAt: changedAt,
    });
    outbound = [];
    const movedRequestId = planned.members[1]?.requestId;
    const destinationId = (await repo.getRaid(planned.id))?.nextMoveRaidId;
    if (destinationId === undefined) throw new Error("Missing move destination");
    const moveContext = createExecutionContext();
    const moved = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "move-before-call",
          type: 3,
          data: {
            custom_id: `raid:v4:move:${planned.id}:${destinationId}`,
            values: [String(movedRequestId)],
          },
        }),
      ),
      testEnvironment,
      moveContext,
    );
    await waitOnExecutionContext(moveContext);
    const movedBody = await moved.json();
    expect(movedBody).toMatchObject({
      type: 7,
      data: {
        embeds: [
          expect.objectContaining({ description: expect.stringContaining("Planned review") }),
        ],
      },
    });
    expect(JSON.stringify(movedBody)).toContain("Pull requester up");
    const source = await repo.getRaid(planned.id);
    expect(source).toMatchObject({
      state: "planned",
      automaticFill: false,
      discordCallStatus: "not_requested",
      twitchCallStatus: "not_requested",
    });
    expect(source?.members).toHaveLength(1);
    expect(outbound.some((request) => request.url.includes(config.discord.requestChannelId))).toBe(
      false,
    );
    const duplicateContext = createExecutionContext();
    const duplicate = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "move-before-call",
          type: 3,
          data: {
            custom_id: `raid:v4:move:${planned.id}:${destinationId}`,
            values: [String(movedRequestId)],
          },
        }),
      ),
      testEnvironment,
      duplicateContext,
    );
    await waitOnExecutionContext(duplicateContext);
    expect(await duplicate.json()).toMatchObject({
      type: 4,
      data: { flags: 64, content: expect.stringContaining("already received") },
    });
    expect((await repo.getRaid(planned.id))?.members).toHaveLength(1);
  });

  it.each([11, 1])(
    "hides Lab movement without an existing destination with %i raids",
    async (raidCount) => {
      const repo = new D1MvpRepository(env.DB);
      const pairs = (
        [
          ["pve", "customs"],
          ["pve", "shoreline"],
          ["pvp", "shoreline"],
          ["pvp-seasonal", "customs"],
          ["pvp", "lighthouse"],
          ["pve", "reserve"],
          ["pve", "the-lab"],
          ["pvp", "factory"],
          ["pvp-seasonal", "factory"],
          ["pve", "woods"],
          ["pvp", "woods"],
        ] as const
      ).filter(([, mapId]) => raidCount !== 1 || mapId === "the-lab");
      for (const [index, [gameMode, mapId]] of pairs.entries()) {
        await repo.createRequest({
          sourcePlatform: "discord",
          sourceDeliveryId: `lab-diagnosis-${index}`,
          discordUserId: "requester",
          twitchLogin: "diagnosis_viewer",
          gameMode,
          mapId,
          inGameName: "Test PMC",
          objective: "Test goal",
          recipientLimit: 4,
          observedAt: changedAt,
        });
      }
      await repo.setCanonicalBoardMessage({
        messageId: "canonical-board",
        renderedVersion: 0,
        changedAt,
      });
      const board = await repo.getBoardSnapshot();
      expect(board.raidCount).toBe(raidCount);
      const lab = board.raids.find((raid) => raid.gameMode === "pve" && raid.mapId === "the-lab");
      if (lab === undefined) throw new Error("Missing test Lab raid");
      const labBefore = await env.DB.prepare(
        "SELECT id FROM raid_groups WHERE game_mode=2 AND map_id='the-lab' AND state IN (0,1)",
      ).all();
      expect(labBefore.results).toEqual([{ id: lab.id }]);
      const staff = {
        channel_id: config.discord.staffChannelId,
        member: { user: { id: "volunteer" }, roles: [config.discord.volunteerRoleId] },
      };
      const reviewContext = createExecutionContext();
      await worker.fetch(
        await signedRequest(
          context({
            ...staff,
            id: "lab-diagnosis-review",
            type: 3,
            data: { custom_id: "board:v7:review", values: [String(lab.id)] },
          }),
        ),
        testEnvironment,
        reviewContext,
      );
      await waitOnExecutionContext(reviewContext);
      const details = outbound.find(
        (request) =>
          request.method === "POST" && JSON.stringify(request.body).includes("PvE · The Lab raid"),
      );
      expect(JSON.stringify(details?.body)).not.toContain("Move requester to next raid");
      expect(JSON.stringify(details?.body)).toContain("Remove requester");
      const queueBefore = await repo.getQueueFacts({ platform: "discord", userId: "requester" });
      const sourceBefore = await repo.getRaid(lab.id);
      const boardBefore = await repo.getBoardSnapshot();
      const moveContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({
            ...staff,
            id: "lab-diagnosis-move",
            type: 3,
            data: {
              custom_id: `raid:v4:move:${lab.id}:${lab.id + 10000}`,
              values: [String(lab.members[0]?.requestId)],
            },
          }),
        ),
        testEnvironment,
        moveContext,
      );
      await waitOnExecutionContext(moveContext);
      expect(await response.json()).toMatchObject({
        type: 4,
        data: { flags: 64, content: "No later compatible raid has room. Refresh the board." },
      });
      expect(await repo.getRaid(lab.id)).toEqual(sourceBefore);
      expect((await repo.getBoardSnapshot()).boardVersion).toBe(boardBefore.boardVersion);
      expect((await repo.getBoardSnapshot()).raidCount).toBe(raidCount);
      expect(await repo.getQueueFacts({ platform: "discord", userId: "requester" })).toEqual(
        queueBefore,
      );
    },
  );

  it("rejects a reviewed move if another leader starts the raid after the staff read", async () => {
    const repo = new D1MvpRepository(env.DB);
    await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: "move-state-source",
      discordUserId: "requester",
      twitchLogin: "state_source",
      gameMode: "pve",
      mapId: "the-lab",
      inGameName: "Test PMC",
      objective: "Test goal",
      recipientLimit: 4,
      observedAt: changedAt,
    });
    const source = (await repo.getBoardSnapshot()).raids[0];
    if (source === undefined) throw new Error("Missing source");
    await repo.reviewRaid({ groupId: source.id, changedAt });
    await repo.setRaidStaffMessage(source.id, "state-review", changedAt);
    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "move-state-target",
      twitchUserId: "state-target",
      twitchLogin: "state_target",
      gameMode: "pve",
      mapId: "the-lab",
      inGameName: "Other PMC",
      objective: "Other goal",
      recipientLimit: 4,
      observedAt: changedAt,
    });
    const destinationId = (await repo.getRaid(source.id))?.nextMoveRaidId;
    if (destinationId === undefined) throw new Error("Missing destination");
    const sourceId = source.id;
    let pending = true;
    function afterRead(statement: D1PreparedStatement): D1PreparedStatement {
      return new Proxy(statement, {
        get(target, key) {
          if (key === "bind") return (...values: unknown[]) => afterRead(target.bind(...values));
          if (key === "all")
            return async () => {
              const result = await target.all();
              if (pending) {
                pending = false;
                await repo.startRaid({
                  groupId: sourceId,
                  leaderDiscordUserId: "other-leader",
                  leaderType: "volunteer",
                  requestTwitchCall: false,
                  changedAt,
                });
              }
              return result;
            };
          const value = Reflect.get(target, key);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }
    const database = new Proxy(env.DB, {
      get(db, key) {
        if (key === "prepare")
          return (sql: string) =>
            sql.includes("d1:raid.hydrate") ? afterRead(db.prepare(sql)) : db.prepare(sql);
        const value = Reflect.get(db, key);
        return typeof value === "function" ? value.bind(db) : value;
      },
    });
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id: "move-versus-new-leader",
          type: 3,
          channel_id: config.discord.staffChannelId,
          message: { id: "state-review" },
          member: { user: { id: "volunteer" }, roles: [config.discord.volunteerRoleId] },
          data: {
            custom_id: `raid:v4:move:${source.id}:${destinationId}`,
            values: [String(source.members[0]?.requestId)],
          },
        }),
      ),
      { ...testEnvironment, DB: database },
      executionContext,
    );
    await waitOnExecutionContext(executionContext);
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { flags: 64, content: expect.stringContaining("out of date") },
    });
    expect((await repo.getRaid(source.id))?.members.map((member) => member.requestId)).toEqual(
      source.members.map((member) => member.requestId),
    );
    expect(await repo.getRaid(source.id)).toMatchObject({
      state: "active",
      leaderDiscordUserId: "other-leader",
    });
    expect(await env.DB.prepare("SELECT count(*) AS count FROM raid_groups").first()).toEqual({
      count: 2,
    });
  });

  it("refresh replaces retired board controls with the current review controls", async () => {
    await worker.fetch(
      await signedRequest(requestModal("refresh-controls-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-board",
      renderedVersion: 0,
      changedAt,
    });

    outbound = [];
    const response = await refreshBoard("refresh-old-controls");
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { content: "Refreshing the sherpa board.", flags: 64 },
    });
    const canonicalWrites = outbound.filter(
      (request) => request.method === "PATCH" && request.url.endsWith("/canonical-board"),
    );
    expect(canonicalWrites).toHaveLength(1);
    const body = JSON.stringify(canonicalWrites[0]?.body);
    expect(body).toContain("board:v7:refresh");
    expect(body).toContain("board:v7:review");
    expect(body).toContain("Review a raid");
    expect(body).not.toContain("board:v5:start");
    expect(body).not.toContain("Start a raid");
  });

  it("rejects the retired immediate-start selector with refresh guidance", async () => {
    const response = await worker.fetch(
      await signedRequest(
        context({
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          id: "retired-start",
          type: 3,
          data: { custom_id: "board:v5:start", values: ["1"] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { content: expect.stringContaining("Use Refresh") },
    });
  });

  it.each([
    ["the-lab", "pvp-seasonal", "PvP Seasonal · The Lab", "TerraGroup Labs access keycard"],
    ["the-labyrinth", "pvp", "PvP · The Labyrinth", "Knossos LLC facility key"],
    ["terminal", "pve", "PvE · Terminal", "Prapor's letter for the port checkpoint"],
    ["icebreaker", "pve", "PvE · Icebreaker", "current Euro exit fee"],
  ] as const)(
    "adds the %s preparation reminder to streamer-led Discord and Twitch calls",
    async (mapId, gameMode, raidName, expectedReminder) => {
      await worker.fetch(
        await signedRequest(requestModal(`streamer-call-request-${mapId}`, gameMode, false, mapId)),
        testEnvironment,
        createExecutionContext(),
      );
      const repo = new D1MvpRepository(env.DB);
      const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
      const twitchFetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          Response.json({ data: [{ message_id: "call-message", is_sent: true }] }),
        );
      const staff = {
        channel_id: config.discord.staffChannelId,
        member: { user: { id: config.discord.streamerUserId, username: "Streamer" }, roles: [] },
      };
      await worker.fetch(
        await signedRequest(
          context({
            ...staff,
            id: `streamer-review-${mapId}`,
            type: 3,
            data: { custom_id: "board:v7:review", values: [String(raid.id)] },
          }),
        ),
        testEnvironment,
        createExecutionContext(),
      );
      const callContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({
            ...staff,
            id: `streamer-start-${mapId}`,
            type: 3,
            data: { custom_id: `raid:v2:call:${raid.id}`, values: [] },
          }),
        ),
        testEnvironment,
        callContext,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ type: 7 });
      await waitOnExecutionContext(callContext);
      const discordCall = outbound.find((request) =>
        request.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
      );
      expect(discordCall?.body).toMatchObject({
        content: expect.stringContaining(`Starting ${raidName}`),
        allowed_mentions: { parse: [], users: [config.discord.streamerUserId, "requester"] },
      });
      expect(discordCall?.body.content).toEqual(expect.stringContaining("Bring:"));
      expect(discordCall?.body.content).toEqual(expect.stringContaining(expectedReminder));
      const twitchBody = twitchFetch.mock.calls[0]?.[1]?.body;
      const twitchMessage =
        typeof twitchBody === "string"
          ? ((JSON.parse(twitchBody) as { message?: string }).message ?? "")
          : "";
      expect(twitchMessage).toContain(`Starting ${raidName}`);
      expect(twitchMessage).toContain("@twitchviewer");
      expect(twitchMessage).toContain("Bring:");
      expect(twitchMessage).toContain(expectedReminder);
      if (mapId === "icebreaker") {
        for (const message of [discordCall?.body.content, twitchMessage]) {
          expect(message).toContain("Sudak-Tudak kit");
          expect(message).toContain("current Euro exit fee");
          expect(message).not.toMatch(/rouble/i);
        }
      }
      expect(await repo.getRaid(raid.id)).toMatchObject({
        state: "active",
        discordCallStatus: "sent",
        twitchCallStatus: "sent",
      });
      twitchFetch.mockRestore();
    },
  );

  it.each([false, true])(
    "reports partial call delivery failure and only retries a current message (replaced %s)",
    async (replaced) => {
      await worker.fetch(
        await signedRequest(requestModal("partial-call-request")),
        testEnvironment,
        createExecutionContext(),
      );
      const repo = new D1MvpRepository(env.DB);
      const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
      const staff = {
        channel_id: config.discord.staffChannelId,
        member: { user: { id: config.discord.streamerUserId, username: "Streamer" }, roles: [] },
      };
      const reviewContext = createExecutionContext();
      await worker.fetch(
        await signedRequest(
          context({
            ...staff,
            id: "partial-call-review",
            type: 3,
            data: { custom_id: "board:v7:review", values: [String(raid.id)] },
          }),
        ),
        testEnvironment,
        reviewContext,
      );
      await waitOnExecutionContext(reviewContext);
      createResponseStatus = 500;
      const detail = (await repo.getRaid(raid.id))?.staffMessageId ?? "";
      messagePatchStatuses.set(detail, 503);
      const twitchFetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          Response.json({ data: [{ message_id: "partial-call", is_sent: true }] }),
        );

      const callContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({
            ...staff,
            id: "partial-call-start",
            type: 3,
            data: { custom_id: `raid:v2:call:${raid.id}`, values: [] },
          }),
        ),
        testEnvironment,
        callContext,
      );

      expect(await response.json()).toMatchObject({ type: 7 });
      const edits = () =>
        outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/" + detail));
      await vi.waitFor(() => expect(edits()).toHaveLength(1));
      if (replaced)
        await env.DB.prepare("UPDATE raid_groups SET staff_message_id='replacement' WHERE id=?")
          .bind(raid.id)
          .run();
      messagePatchStatuses.delete(detail);
      await waitOnExecutionContext(callContext);
      expect(edits()).toHaveLength(replaced ? 1 : 2);
      expect(twitchFetch).toHaveBeenCalledTimes(1);
      expect(await repo.getRaid(raid.id)).toMatchObject({
        state: "active",
        leaderDiscordUserId: config.discord.streamerUserId,
        discordCallStatus: "failed",
        twitchCallStatus: "sent",
      });
      expect(
        outbound.some(
          (call) =>
            call.method === "PATCH" &&
            JSON.stringify(call.body).includes("Discord failed · Twitch sent"),
        ),
      ).toBe(true);
      twitchFetch.mockRestore();
    },
  );

  it("returns before concurrent best-effort raid calls finish", async () => {
    await worker.fetch(
      await signedRequest(requestModal("concurrent-call-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    const staff = {
      channel_id: config.discord.staffChannelId,
      member: { user: { id: config.discord.streamerUserId, username: "Streamer" }, roles: [] },
    };
    await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "concurrent-call-review",
          type: 3,
          data: { custom_id: "board:v7:review", values: [String(raid.id)] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    const startedPlatforms: string[] = [];
    let releaseCalls = () => {};
    raidCallGate = new Promise<void>((resolve) => {
      releaseCalls = resolve;
    });
    recordRaidCallStart = (platform) => startedPlatforms.push(platform);
    const twitchFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      recordRaidCallStart?.("twitch");
      await raidCallGate;
      return Response.json({ data: [{ message_id: "concurrent-call", is_sent: true }] });
    });
    const executionContext = createExecutionContext();

    const response = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "concurrent-call-start",
          type: 3,
          data: { custom_id: `raid:v2:call:${raid.id}`, values: [] },
        }),
      ),
      testEnvironment,
      executionContext,
    );

    const immediate = await response.json();
    expect(immediate).toMatchObject({ type: 7 });
    expect(JSON.stringify(immediate)).toContain("Status: Active");
    expect(JSON.stringify(immediate)).toContain("Helped");
    expect(JSON.stringify(immediate)).not.toContain("Cancel review");
    await vi.waitFor(() => expect(startedPlatforms.sort()).toEqual(["discord", "twitch"]));
    releaseCalls();
    await waitOnExecutionContext(executionContext);
    expect(await repo.getRaid(raid.id)).toMatchObject({
      discordCallStatus: "sent",
      twitchCallStatus: "sent",
    });
    raidCallGate = undefined;
    recordRaidCallStart = undefined;
    twitchFetch.mockRestore();
  });

  it("does not relabel sent calls when best-effort status storage fails", async () => {
    await worker.fetch(
      await signedRequest(requestModal("call-status-write-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    const staff = {
      channel_id: config.discord.staffChannelId,
      member: { user: { id: config.discord.streamerUserId, username: "Streamer" }, roles: [] },
    };
    await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "call-status-write-review",
          type: 3,
          data: { custom_id: "board:v7:review", values: [String(raid.id)] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "status-write", is_sent: true }] }));
    const statusWrite = vi
      .spyOn(D1MvpRepository.prototype, "updateCallStatus")
      .mockRejectedValue(new Error("d1_status_write_failed"));
    const executionContext = createExecutionContext();

    const response = await worker.fetch(
      await signedRequest(
        context({
          ...staff,
          id: "call-status-write-start",
          type: 3,
          data: { custom_id: `raid:v2:call:${raid.id}`, values: [] },
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);

    expect(response.status).toBe(200);
    expect(statusWrite.mock.calls.map(([call]) => [call.platform, call.status])).toEqual(
      expect.arrayContaining([
        ["discord", "sent"],
        ["twitch", "sent"],
      ]),
    );
    expect(statusWrite.mock.calls.some(([call]) => call.status === "failed")).toBe(false);
    expect(
      outbound.some((request) =>
        request.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
      ),
    ).toBe(true);
    twitchFetch.mockRestore();
    statusWrite.mockRestore();
  });

  it("deletes the obsolete details message after recording Helped", async () => {
    const { repo, raid } = await seedActiveRaid({
      interactionId: "helped-result",
      staffMessageId: "helped-detail",
    });

    const response = await submitRaidResult({
      interactionId: "record-helped",
      raidId: raid.id,
      result: "helped",
    });

    expect(await deferredCompletion(response, "record-helped")).toMatchObject({
      content: "Raid recorded as Helped.",
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        url: expect.stringContaining("/messages/helped-detail"),
      }),
    );
    const completed = await repo.getRaid(raid.id);
    expect(completed).toMatchObject({
      state: "completed",
      outcome: "helped",
    });
    expect(completed?.staffMessageId).toBeUndefined();
    expect((await repo.getBoardSnapshot(changedAt)).raids).toEqual([]);
  });

  it("keeps Helped durable and warns when Discord cannot delete the old message", async () => {
    const { repo, raid } = await seedActiveRaid({
      interactionId: "helped-delete-failure",
      staffMessageId: "undeletable-helped-detail",
    });
    deleteResponseStatus = 500;

    const response = await submitRaidResult({
      interactionId: "record-helped-delete-failure",
      raidId: raid.id,
      result: "helped",
    });

    expect(await deferredCompletion(response, "record-helped-delete-failure")).toMatchObject({
      content: "Raid recorded as Helped, but its old details message could not be deleted.",
    });
    const completed = await repo.getRaid(raid.id);
    expect(completed).toMatchObject({
      state: "completed",
      outcome: "helped",
    });
    expect(completed?.staffMessageId).toBeUndefined();
  });

  it("postpones an active raid directly without creating a replacement", async () => {
    const { repo, raid } = await seedActiveRaid({
      interactionId: "final-postpone-result",
      staffMessageId: "final-postpone-detail",
    });
    const response = await submitRaidResult({
      interactionId: "record-final-postpone",
      raidId: raid.id,
      result: "postpone_raid",
    });

    expect(await deferredCompletion(response, "record-final-postpone")).toMatchObject({
      content: "Raid postponed to the end of the raid list.",
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        url: expect.stringContaining("/messages/final-postpone-detail"),
      }),
    );
    const postponed = await repo.getRaid(raid.id);
    expect(postponed).toMatchObject({
      id: raid.id,
      state: "planned",
    });
    expect(postponed?.staffMessageId).toBeUndefined();
    const groupCount = await env.DB.prepare(`SELECT count(*) AS count FROM raid_groups`).first<{
      count: number;
    }>();
    expect(groupCount?.count).toBe(1);
  });

  it("recreates deleted active raid details without restarting or pinging users", async () => {
    const { repo, raid } = await seedActiveRaid({
      interactionId: "repair-deleted",
      staffMessageId: "deleted-detail",
    });
    messagePatchStatuses.set("deleted-detail", 404);

    const response = await refreshBoard("refresh-deleted");
    expect(await response.json()).toMatchObject({ type: 4, data: { flags: 64 } });

    const repaired = await repo.getRaid(raid.id);
    expect(repaired).toMatchObject({
      id: raid.id,
      state: "active",
      leaderDiscordUserId: "volunteer",
      discordCallStatus: raid.discordCallStatus,
      twitchCallStatus: raid.twitchCallStatus,
      staffMessageId: "message-1",
    });
    expect(repaired?.members).toEqual(raid.members);
    const replacement = outbound.find((request) => request.method === "POST");
    expect(replacement?.body).toMatchObject({
      content: "<@volunteer> this raid is ready.",
      allowed_mentions: { parse: [] },
    });
    const canonicalUpdate = outbound.findLast(
      (request) => request.method === "PATCH" && request.url.endsWith("/canonical-board"),
    );
    expect(JSON.stringify(canonicalUpdate?.body)).toContain("/message-1");
    expect(JSON.stringify(canonicalUpdate?.body)).not.toContain("/deleted-detail");
  });

  it("dismisses a deleted planned review without assigning a leader or calling users", async () => {
    await worker.fetch(
      await signedRequest(requestModal("repair-planned-review")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await repo.reviewRaid({ groupId: planned.id, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: planned.id,
      messageId: "deleted-planned-detail",
      changedAt,
    });
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-board",
      renderedVersion: 0,
      changedAt,
    });
    messagePatchStatuses.set("deleted-planned-detail", 404);
    outbound = [];

    await refreshBoard("refresh-deleted-planned");

    const repaired = await repo.getRaid(planned.id);
    expect(repaired).toMatchObject({
      state: "planned",
      automaticFill: false,
      discordCallStatus: "not_requested",
      twitchCallStatus: "not_requested",
    });
    expect(repaired?.staffMessageId).toBeUndefined();
    expect(repaired?.leaderDiscordUserId).toBeUndefined();
    expect(outbound.some((request) => request.method === "POST")).toBe(false);
    const canonicalUpdate = outbound.findLast(
      (request) => request.method === "PATCH" && request.url.endsWith("/canonical-board"),
    );
    expect(JSON.stringify(canonicalUpdate?.body)).not.toContain("/deleted-planned-detail");
    expect(outbound.some((request) => request.url.includes(config.discord.requestChannelId))).toBe(
      false,
    );
  });

  it("dismisses a deleted planned detail when staff review the raid again", async () => {
    await worker.fetch(
      await signedRequest(requestModal("repair-repeat-review")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await repo.reviewRaid({ groupId: planned.id, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: planned.id,
      messageId: "deleted-repeat-review",
      changedAt,
    });
    messagePatchStatuses.set("deleted-repeat-review", 404);
    outbound = [];

    const reviewContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id: "repeat-deleted-review",
          type: 3,
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          data: { custom_id: "board:v7:review", values: [String(planned.id)] },
        }),
      ),
      testEnvironment,
      reviewContext,
    );
    await waitOnExecutionContext(reviewContext);

    expect(await deferredCompletion(response, "repeat-deleted-review")).toMatchObject({
      content: expect.stringContaining("raid is back on the board"),
    });
    expect(await repo.getRaid(planned.id)).toMatchObject({
      state: "planned",
      automaticFill: false,
    });
    expect((await repo.getRaid(planned.id))?.staffMessageId).toBeUndefined();
    expect(outbound.some((request) => request.method === "POST")).toBe(false);
    expect(outbound.some((request) => request.url.includes(config.discord.requestChannelId))).toBe(
      false,
    );
  });

  it("clears one stale link when deleted-detail review actions overlap", async () => {
    await worker.fetch(
      await signedRequest(requestModal("repair-concurrent-repeat-review")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await repo.reviewRaid({ groupId: planned.id, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: planned.id,
      messageId: "deleted-concurrent-review",
      changedAt,
    });
    messagePatchStatuses.set("deleted-concurrent-review", 404);
    outbound = [];
    const review = async (id: string) => {
      const executionContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({
            id,
            type: 3,
            channel_id: config.discord.staffChannelId,
            member: {
              user: { id: "volunteer", username: "Volunteer" },
              roles: [config.discord.volunteerRoleId],
            },
            data: { custom_id: "board:v7:review", values: [String(planned.id)] },
          }),
        ),
        testEnvironment,
        executionContext,
      );
      await waitOnExecutionContext(executionContext);
      return response;
    };

    const responses = await Promise.all([
      review("concurrent-deleted-review-one"),
      review("concurrent-deleted-review-two"),
    ]);
    expect((await repo.getRaid(planned.id))?.staffMessageId).toBeUndefined();
    for (const [index, response] of responses.entries()) {
      const id = `concurrent-deleted-review-${index === 0 ? "one" : "two"}`;
      expect(JSON.stringify(await deferredCompletion(response, id))).toContain(
        "raid is back on the board",
      );
    }
    expect(outbound.filter((request) => request.method === "POST")).toHaveLength(0);
    expect(outbound.filter((request) => request.method === "DELETE")).toHaveLength(0);
  });

  it("cancels one planned review without changing its raid or other details", async () => {
    const repo = new D1MvpRepository(env.DB);
    for (const [index, mapId] of ["customs", "woods"].entries()) {
      await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: `cancel-review-${mapId}`,
        twitchUserId: `cancel-twitch-${index}`,
        twitchLogin: `cancel_viewer_${index}`,
        gameMode: "pve",
        inGameName: `Cancel PMC ${index}`,
        mapId,
        objective: `Cancel goal ${mapId}`,
        recipientLimit: config.policies.recipientLimit,
        observedAt: new Date(changedAt.getTime() + index),
      });
    }
    const raids = (await repo.getBoardSnapshot(changedAt)).raids;
    const customs = raids.find((raid) => raid.mapId === "customs") as StaffBoardRaid;
    const woods = raids.find((raid) => raid.mapId === "woods") as StaffBoardRaid;
    await repo.reviewRaid({ groupId: customs.id, changedAt });
    await repo.reviewRaid({ groupId: woods.id, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: customs.id,
      messageId: "cancel-customs-detail",
      changedAt,
    });
    await repo.compareAndSetRaidStaffMessage({
      groupId: woods.id,
      messageId: "keep-woods-detail",
      changedAt,
    });
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-board",
      renderedVersion: 0,
      changedAt,
    });
    outbound = [];

    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id: "cancel-planned-review",
          type: 3,
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          message: { id: "cancel-customs-detail" },
          data: { custom_id: `raid:v4:cancel:${customs.id}`, values: [] },
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);

    expect(await deferredCompletion(response, "cancel-planned-review")).toMatchObject({
      content: "Review closed. The raid is still on the board.",
    });
    expect(await repo.getRaid(customs.id)).toMatchObject({
      state: "planned",
      automaticFill: false,
      members: customs.members,
    });
    expect((await repo.getRaid(customs.id))?.staffMessageId).toBeUndefined();
    expect(await repo.getRaid(woods.id)).toMatchObject({
      state: "planned",
      staffMessageId: "keep-woods-detail",
      members: woods.members,
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        url: expect.stringContaining("/messages/cancel-customs-detail"),
      }),
    );
    const boardUpdate = outbound.findLast(
      (request) => request.method === "PATCH" && request.url.endsWith("/canonical-board"),
    );
    expect(JSON.stringify(boardUpdate?.body)).not.toContain("/cancel-customs-detail");
    expect(JSON.stringify(boardUpdate?.body)).toContain("/keep-woods-detail");

    const repeated = await worker.fetch(
      await signedRequest(
        context({
          id: "cancel-planned-review-repeat",
          type: 3,
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          message: { id: "cancel-customs-detail" },
          data: { custom_id: `raid:v4:cancel:${customs.id}`, values: [] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(JSON.stringify(await repeated.json())).toContain("no longer available to cancel");
  });

  it("accepts a missing Cancel target and restores the link after another deletion error", async () => {
    await worker.fetch(
      await signedRequest(requestModal("cancel-delete-outcomes")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await repo.reviewRaid({ groupId: planned.id, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: planned.id,
      messageId: "missing-cancel-detail",
      changedAt,
    });
    const cancel = async (id: string, messageId: string) => {
      const executionContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({
            id,
            type: 3,
            channel_id: config.discord.staffChannelId,
            member: {
              user: { id: "volunteer", username: "Volunteer" },
              roles: [config.discord.volunteerRoleId],
            },
            message: { id: messageId },
            data: { custom_id: `raid:v4:cancel:${planned.id}`, values: [] },
          }),
        ),
        testEnvironment,
        executionContext,
      );
      await waitOnExecutionContext(executionContext);
      return response;
    };

    deleteResponseStatus = 404;
    const missing = await cancel("cancel-missing-detail", "missing-cancel-detail");
    expect(JSON.stringify(await deferredCompletion(missing, "cancel-missing-detail"))).toContain(
      "Review closed",
    );
    expect((await repo.getRaid(planned.id))?.staffMessageId).toBeUndefined();

    await repo.compareAndSetRaidStaffMessage({
      groupId: planned.id,
      messageId: "failed-cancel-detail",
      changedAt,
    });
    deleteResponseStatus = 500;
    const failed = await cancel("cancel-failed-detail", "failed-cancel-detail");
    expect(JSON.stringify(await deferredCompletion(failed, "cancel-failed-detail"))).toContain(
      "could not close",
    );
    expect(await repo.getRaid(planned.id)).toMatchObject({
      state: "planned",
      automaticFill: false,
      staffMessageId: "failed-cancel-detail",
    });
  });

  it("rejects stale and active Cancel review controls without deleting details", async () => {
    await worker.fetch(
      await signedRequest(requestModal("cancel-stale-active")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const planned = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await repo.reviewRaid({ groupId: planned.id, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: planned.id,
      messageId: "current-cancel-detail",
      changedAt,
    });
    const cancel = async (id: string, messageId: string) =>
      worker.fetch(
        await signedRequest(
          context({
            id,
            type: 3,
            channel_id: config.discord.staffChannelId,
            member: {
              user: { id: "volunteer", username: "Volunteer" },
              roles: [config.discord.volunteerRoleId],
            },
            message: { id: messageId },
            data: { custom_id: `raid:v4:cancel:${planned.id}`, values: [] },
          }),
        ),
        testEnvironment,
        createExecutionContext(),
      );

    outbound = [];
    const stale = await cancel("cancel-stale-control", "stale-cancel-detail");
    expect(JSON.stringify(await stale.json())).toContain("no longer available to cancel");
    expect((await repo.getRaid(planned.id))?.staffMessageId).toBe("current-cancel-detail");
    expect(outbound.some((request) => request.method === "DELETE")).toBe(false);

    await repo.startRaid({
      groupId: planned.id,
      leaderDiscordUserId: "volunteer",
      leaderType: "volunteer",
      requestTwitchCall: false,
      changedAt,
    });
    outbound = [];
    const active = await cancel("cancel-active-control", "current-cancel-detail");
    expect(JSON.stringify(await active.json())).toContain("no longer available to cancel");
    expect(await repo.getRaid(planned.id)).toMatchObject({
      state: "active",
      staffMessageId: "current-cancel-detail",
    });
    expect(outbound.some((request) => request.method === "DELETE")).toBe(false);
  });

  it("tracks multiple raid detail messages through recovery and independent actions", async () => {
    const repo = new D1MvpRepository(env.DB);
    for (const [index, mapId] of ["customs", "woods", "shoreline"].entries()) {
      await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: `multi-detail-${mapId}`,
        twitchUserId: `multi-twitch-${index}`,
        twitchLogin: `multi_viewer_${index}`,
        gameMode: "pve",
        inGameName: `Multi PMC ${index}`,
        mapId,
        objective: `Goal for ${mapId}`,
        recipientLimit: config.policies.recipientLimit,
        observedAt: new Date(changedAt.getTime() + index),
      });
    }
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-board",
      renderedVersion: 0,
      changedAt,
    });
    const staff = {
      channel_id: config.discord.staffChannelId,
      member: {
        user: { id: "volunteer", username: "Volunteer" },
        roles: [config.discord.volunteerRoleId],
      },
    };
    const component = async (id: string, customId: string, values: string[] = []) => {
      const executionContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({ ...staff, id, type: 3, data: { custom_id: customId, values } }),
        ),
        testEnvironment,
        executionContext,
      );
      await waitOnExecutionContext(executionContext);
      return response;
    };
    const initialRaids = (await repo.getBoardSnapshot(changedAt)).raids;
    expect(initialRaids).toHaveLength(3);

    for (const raid of initialRaids) {
      const response = await component(`multi-review-${raid.mapId}`, "board:v7:review", [
        String(raid.id),
      ]);
      expect(response.status).toBe(200);
    }

    const reviewed = await Promise.all(initialRaids.map((raid) => repo.getRaid(raid.id)));
    const reviewedByMap = new Map(reviewed.map((raid) => [raid?.mapId, raid]));
    const messageIds = reviewed.map((raid) => raid?.staffMessageId);
    expect(new Set(messageIds).size).toBe(3);
    expect(messageIds.every((messageId) => messageId !== undefined)).toBe(true);
    for (const raid of reviewed) {
      expect(raid).toMatchObject({
        state: "planned",
        automaticFill: false,
        discordCallStatus: "not_requested",
        twitchCallStatus: "not_requested",
      });
      const message = outbound.find(
        (request) =>
          request.method === "POST" &&
          JSON.stringify(request.body).includes(`Goal for ${raid?.mapId}`),
      );
      expect(JSON.stringify(message?.body)).toContain(
        raid?.mapId === "customs" ? "Customs" : raid?.mapId === "woods" ? "Woods" : "Shoreline",
      );
    }

    const customs = reviewedByMap.get("customs") as StaffBoardRaid;
    const woods = reviewedByMap.get("woods") as StaffBoardRaid;
    const shoreline = reviewedByMap.get("shoreline") as StaffBoardRaid;
    messagePatchStatuses.set(woods.staffMessageId as string, 404);
    outbound = [];
    await refreshBoard("multi-detail-refresh");

    const recoveredCustoms = (await repo.getRaid(customs.id)) as StaffBoardRaid;
    const recoveredWoods = (await repo.getRaid(woods.id)) as StaffBoardRaid;
    const recoveredShoreline = (await repo.getRaid(shoreline.id)) as StaffBoardRaid;
    expect(recoveredCustoms.staffMessageId).toBe(customs.staffMessageId);
    expect(recoveredShoreline.staffMessageId).toBe(shoreline.staffMessageId);
    expect(recoveredWoods.staffMessageId).toBeUndefined();
    expect(outbound.filter((request) => request.method === "POST")).toHaveLength(0);
    const refreshedBoard = outbound.findLast(
      (request) => request.method === "PATCH" && request.url.endsWith("/canonical-board"),
    );
    const refreshedBody = JSON.stringify(refreshedBoard?.body);
    expect(refreshedBody).toContain(`/${recoveredCustoms.staffMessageId}`);
    expect(refreshedBody).toContain(`/${recoveredShoreline.staffMessageId}`);
    expect(refreshedBody).not.toContain(`/${woods.staffMessageId}`);

    await component("multi-rereview-woods", "board:v7:review", [String(woods.id)]);
    const reviewedWoodsAgain = (await repo.getRaid(woods.id)) as StaffBoardRaid;
    expect(reviewedWoodsAgain.staffMessageId).toMatch(/^message-/);

    outbound = [];
    await component("multi-start-customs", `raid:v2:call:${customs.id}`);
    expect(await repo.getRaid(customs.id)).toMatchObject({
      state: "active",
      leaderDiscordUserId: "volunteer",
    });
    expect(await repo.getRaid(woods.id)).toMatchObject({ state: "planned" });
    expect(await repo.getRaid(shoreline.id)).toMatchObject({ state: "planned" });

    await component("multi-remove-shoreline", `raid:v2:remove:${shoreline.id}`, [
      String(shoreline.members[0]?.requestId),
    ]);
    expect(await repo.getRaid(shoreline.id)).toMatchObject({
      state: "canceled",
      outcome: "not_run",
    });
    expect(await repo.getRaid(customs.id)).toMatchObject({ state: "active" });

    await repo.createRequest({
      sourcePlatform: "twitch",
      sourceDeliveryId: "multi-existing-woods",
      twitchUserId: "multi-existing-woods",
      twitchLogin: "woods_destination",
      gameMode: "pve",
      mapId: "woods",
      inGameName: "Destination PMC",
      objective: "Destination goal",
      recipientLimit: config.policies.recipientLimit,
      observedAt: changedAt,
    });
    const woodsDestinationId = (await repo.getRaid(woods.id))?.nextMoveRaidId;
    if (woodsDestinationId === undefined) throw new Error("Missing Woods destination");
    await component("multi-move-woods", `raid:v4:move:${woods.id}:${woodsDestinationId}`, [
      String(woods.members[0]?.requestId),
    ]);
    expect(await repo.getRaid(woods.id)).toMatchObject({ state: "canceled", outcome: "not_run" });
    const woodsFollowUp = (await repo.getBoardSnapshot(changedAt)).raids.find(
      (raid) => raid.mapId === "woods",
    );
    expect(woodsFollowUp).toMatchObject({ state: "planned", automaticFill: true });

    await component("multi-help-customs", `raid:v2:result:${customs.id}`, ["helped"]);
    expect(await repo.getRaid(customs.id)).toMatchObject({ state: "completed", outcome: "helped" });
    const deletedUrls = outbound
      .filter((request) => request.method === "DELETE")
      .map((request) => request.url);
    expect(deletedUrls.some((url) => url.endsWith(`/${recoveredCustoms.staffMessageId}`))).toBe(
      true,
    );
    expect(deletedUrls.some((url) => url.endsWith(`/${reviewedWoodsAgain.staffMessageId}`))).toBe(
      true,
    );
    expect(deletedUrls.some((url) => url.endsWith(`/${recoveredShoreline.staffMessageId}`))).toBe(
      true,
    );
  });

  it("retains an active message identity on a temporary Discord update failure", async () => {
    const { repo, raid } = await seedActiveRaid({
      interactionId: "retain-temporary",
      staffMessageId: "temporary-detail",
    });
    messagePatchStatuses.set("temporary-detail", 500);

    await refreshBoard("refresh-temporary");

    expect((await repo.getRaid(raid.id))?.staffMessageId).toBe("temporary-detail");
    expect(outbound.filter((request) => request.method === "POST")).toHaveLength(0);
    const canonicalUpdate = outbound.findLast(
      (request) => request.method === "PATCH" && request.url.endsWith("/canonical-board"),
    );
    expect(JSON.stringify(canonicalUpdate?.body)).toContain("/temporary-detail");
  });

  it("retains a confirmed dead link so replacement creation can retry", async () => {
    const { repo, raid } = await seedActiveRaid({
      interactionId: "failed-replacement",
      staffMessageId: "dead-detail",
    });
    messagePatchStatuses.set("dead-detail", 404);
    createResponseStatus = 500;

    await refreshBoard("refresh-failed-replacement");

    expect((await repo.getRaid(raid.id))?.staffMessageId).toBe("dead-detail");
  });

  it("coalesces overlapping refresh reconciliation before replacing a missing raid message", async () => {
    const { repo, raid } = await seedActiveRaid({ interactionId: "concurrent-repair" });

    await Promise.all([refreshBoard("refresh-one"), refreshBoard("refresh-two")]);

    const creates = outbound.filter((request) => request.method === "POST");
    const deletes = outbound.filter((request) => request.method === "DELETE");
    expect(creates).toHaveLength(1);
    expect(deletes).toHaveLength(0);
    const retainedMessageId = (await repo.getRaid(raid.id))?.staffMessageId;
    expect(retainedMessageId).toBe("message-1");
  });

  it("deletes a newly created canonical board when D1 cannot record it", async () => {
    const repo = new D1MvpRepository(env.DB);
    await repo.markBoardDirty(changedAt);
    await env.DB.prepare(
      `CREATE TRIGGER reject_canonical_board_record
       BEFORE UPDATE OF staff_board_message_id ON community_state
       WHEN NEW.staff_board_message_id IS NOT NULL
       BEGIN SELECT RAISE(ABORT, 'forced board record failure'); END`,
    ).run();
    outbound = [];

    try {
      await expect(
        synchronizeCanonicalBoard({
          environment: testEnvironment,
          communityConfig: config,
          changedAt,
          createIfMissing: true,
        }),
      ).rejects.toThrow("forced board record failure");
    } finally {
      await env.DB.prepare(`DROP TRIGGER reject_canonical_board_record`).run();
    }

    expect(outbound.map((request) => request.method)).toEqual(["POST", "DELETE"]);
    await expect(repo.getCanonicalBoardMessageId()).resolves.toBeUndefined();
  });

  it("deletes an empty raid message after postponing its last requester", async () => {
    await worker.fetch(
      await signedRequest(requestModal("postpone-last-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await activateRaid({
      repo,
      raid,
      leaderDiscordUserId: "volunteer",
      staffMessageId: "postpone-last-message",
    });
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          id: "postpone-last",
          type: 3,
          data: {
            custom_id: `raid:v1:postpone:${raid.id}`,
            values: [String(raid.members[0]?.requestId)],
          },
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);

    expect(await deferredCompletion(response, "postpone-last")).toMatchObject({
      content: expect.stringContaining("empty raid was closed"),
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        url: expect.stringContaining("/messages/postpone-last-message"),
      }),
    );
    expect(await repo.getRaid(raid.id)).toMatchObject({ state: "canceled", outcome: "not_run" });
    expect((await repo.getBoardSnapshot(changedAt)).raids[0]).toMatchObject({
      state: "planned",
      automaticFill: true,
    });
  });

  it("keeps a permanent removal when the empty raid message cannot be deleted", async () => {
    await worker.fetch(
      await signedRequest(requestModal("remove-last-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await activateRaid({
      repo,
      raid,
      leaderDiscordUserId: "volunteer",
      staffMessageId: "remove-last-message",
    });
    deleteResponseStatus = 500;
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          id: "remove-last",
          type: 3,
          data: {
            custom_id: `raid:v1:remove:${raid.id}`,
            values: [String(raid.members[0]?.requestId)],
          },
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);

    expect(await deferredCompletion(response, "remove-last")).toMatchObject({
      content: expect.stringContaining("old details message could not be deleted"),
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        url: expect.stringContaining("/messages/remove-last-message"),
      }),
    );
    const request = await env.DB.prepare(
      `SELECT CASE state WHEN 3 THEN 'canceled' ELSE 'other' END AS state
       FROM help_requests WHERE id = ?`,
    )
      .bind(raid.members[0]?.requestId)
      .first<{ state: string }>();
    expect(request?.state).toBe("canceled");
    expect((await repo.getBoardSnapshot(changedAt)).raids).toEqual([]);
  });

  it("postpones a whole raid to the unified tail and deletes its old message", async () => {
    await worker.fetch(
      await signedRequest(requestModal("postpone-whole-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raid = (await repo.getBoardSnapshot(changedAt)).raids[0] as StaffBoardRaid;
    await activateRaid({
      repo,
      raid,
      leaderDiscordUserId: "volunteer",
      staffMessageId: "postpone-whole-message",
    });
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "volunteer", username: "Volunteer" },
            roles: [config.discord.volunteerRoleId],
          },
          id: "postpone-whole",
          type: 3,
          data: {
            custom_id: `raid:v1:result:${raid.id}`,
            values: ["postpone_raid"],
          },
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);

    expect(await deferredCompletion(response, "postpone-whole")).toMatchObject({
      content: "Raid postponed to the end of the raid list.",
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "DELETE",
        url: expect.stringContaining("/messages/postpone-whole-message"),
      }),
    );
    expect(await repo.getRaid(raid.id)).toMatchObject({
      state: "planned",
      leaderDiscordUserId: "volunteer",
      automaticFill: false,
      discordCallStatus: "not_requested",
      twitchCallStatus: "not_requested",
    });
  });

  it("denies raid controls to a volunteer who is not the assigned leader", async () => {
    await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    const repo = new D1MvpRepository(env.DB);
    const raidId = (await repo.getBoardSnapshot(changedAt)).raids[0]?.id ?? 0;
    const raid = (await repo.getRaid(raidId)) as StaffBoardRaid;
    await activateRaid({
      repo,
      raid,
      leaderDiscordUserId: "assigned-leader",
      staffMessageId: "assigned-detail",
    });
    const response = await worker.fetch(
      await signedRequest(
        context({
          channel_id: config.discord.staffChannelId,
          member: {
            user: { id: "other-volunteer", username: "Other" },
            roles: [config.discord.volunteerRoleId],
          },
          id: "unauthorized-result",
          type: 3,
          data: { custom_id: `raid:v1:result:${raidId}`, values: ["helped"] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      data: { content: expect.stringContaining("Only this raid's leader") },
    });
    expect((await repo.getRaid(raidId))?.state).toBe("active");
  });
});

describe("Discord requester pull-up workflow", () => {
  function pullInteraction(input: {
    id: string;
    customId: string;
    values?: string[];
    discordUserId?: string;
    roleIds?: string[];
  }) {
    return context({
      channel_id: config.discord.staffChannelId,
      member: {
        user: { id: input.discordUserId ?? config.discord.streamerUserId, username: "Staff" },
        roles: input.roleIds ?? [],
      },
      id: input.id,
      type: 3,
      data: { custom_id: input.customId, values: input.values ?? [] },
    });
  }

  async function reviewedDestinationWithSource(input: {
    requestCount?: number;
    messageId: string;
  }): Promise<{
    repo: D1MvpRepository;
    destination: StaffBoardRaid;
    source: StaffBoardRaid;
  }> {
    const repo = new D1MvpRepository(env.DB);
    for (let index = 1; index <= (input.requestCount ?? 5); index += 1) {
      await createRepositoryRequest(repo, index);
    }
    const [first, source] = (await repo.getBoardSnapshot()).raids;
    await repo.reviewRaid({ groupId: first?.id as number, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: first?.id as number,
      messageId: input.messageId,
      changedAt,
    });
    const reviewed = (await repo.getRaid(first?.id as number)) as StaffBoardRaid;
    await repo.removeRequester({
      groupId: reviewed.id,
      requestId: reviewed.members[0]?.requestId as number,
      actionKey: `${input.messageId}-open-seat`,
      changedAt,
    });
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-pull-board",
      renderedVersion: 0,
      changedAt,
    });
    return {
      repo,
      destination: (await repo.getRaid(reviewed.id)) as StaffBoardRaid,
      source: source as StaffBoardRaid,
    };
  }

  it("pulls between reserved raids after the source review is closed", async () => {
    const { repo, destination, source } = await reviewedDestinationWithSource({
      messageId: "reserved-pull-detail",
    });
    await env.DB.prepare(
      `UPDATE raid_groups SET leader_discord_user_id = ?, leader_type = 0, automatic_fill = 0 WHERE id IN (?, ?)`,
    )
      .bind(config.discord.streamerUserId, destination.id, source.id)
      .run();
    const pageContext = createExecutionContext();
    const page = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "reserved-pull-page",
          customId: `raid:v4:pull_page:${destination.id}:${source.id}`,
        }),
      ),
      testEnvironment,
      pageContext,
    );
    expect(JSON.stringify(await page.json())).toContain(
      `raid:v4:pull:${destination.id}:${source.id}`,
    );
    await waitOnExecutionContext(pageContext);
    const pullContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "reserved-pull-submit",
          customId: `raid:v4:pull:${destination.id}:${source.id}`,
          values: [String(source.members[0]?.requestId)],
        }),
      ),
      testEnvironment,
      pullContext,
    );
    expect(await response.json()).toMatchObject({
      data: { content: expect.stringContaining("Requester pulled up") },
    });
    await waitOnExecutionContext(pullContext);
    expect((await repo.getRaid(destination.id))?.members).toHaveLength(4);
    expect((await repo.getRaid(source.id))?.state).toBe("canceled");
    expect((await repo.getRaid(destination.id))?.leaderDiscordUserId).toBe(
      config.discord.streamerUserId,
    );
  });

  it.each(["streamer", "volunteer"] as const)(
    "lets the %s pull into an active raid after browsing sources",
    async (leaderType) => {
      const { repo, destination, source } = await reviewedDestinationWithSource({
        requestCount: 10,
        messageId: "active-browse-detail",
      });
      const discordUserId = leaderType === "streamer" ? config.discord.streamerUserId : "volunteer";
      const roleIds = leaderType === "volunteer" ? [config.discord.volunteerRoleId] : [];
      const callContext = createExecutionContext();
      const startedResponse = await worker.fetch(
        await signedRequest(
          pullInteraction({
            id: "active-browse-start",
            customId: `raid:v4:call:${destination.id}`,
            discordUserId,
            roleIds,
          }),
        ),
        testEnvironment,
        callContext,
      );
      expect(await startedResponse.json()).toMatchObject({ type: 7 });
      await waitOnExecutionContext(callContext);
      expect(
        JSON.stringify(
          outbound.find((c) => c.method === "PATCH" && c.url.endsWith("/active-browse-detail"))
            ?.body,
        ),
      ).toContain("Pull requester up");
      const active = await repo.getRaid(destination.id);
      const candidates = await repo.getPullRequesterCandidates(destination.id);
      const nextId = candidates?.source.nextSourceId as number;
      expect(nextId).toBeGreaterThan(source.id);
      const next = (await repo.getRaid(nextId)) as StaffBoardRaid;
      outbound = [];
      const pageContext = createExecutionContext();
      const pageResponse = await worker.fetch(
        await signedRequest(
          pullInteraction({
            id: "active-browse-page",
            customId: `raid:v4:pull_page:${destination.id}:${nextId}`,
            discordUserId,
            roleIds,
          }),
        ),
        testEnvironment,
        pageContext,
      );
      expect(JSON.stringify(await pageResponse.json())).toContain(
        `raid:v4:pull:${destination.id}:${nextId}`,
      );
      await waitOnExecutionContext(pageContext);
      const pullContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          pullInteraction({
            id: "active-browse-pull",
            customId: `raid:v4:pull:${destination.id}:${nextId}`,
            values: [String(next.members[0]?.requestId)],
            discordUserId,
            roleIds,
          }),
        ),
        testEnvironment,
        pullContext,
      );
      expect(await response.json()).toMatchObject({
        data: { content: expect.stringContaining("Requester pulled up") },
      });
      await waitOnExecutionContext(pullContext);
      expect(await repo.getRaid(destination.id)).toMatchObject({
        state: "active",
        startedAt: active?.startedAt,
        leaderDiscordUserId: discordUserId,
        discordCallStatus: active?.discordCallStatus,
        twitchCallStatus: active?.twitchCallStatus,
      });
      expect(
        (await repo.getRaid(destination.id))?.members.map((member) => member.requestId),
      ).toContain(next.members[0]?.requestId);
      expect(
        outbound.some(
          (request) =>
            request.method === "POST" &&
            request.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
        ),
      ).toBe(false);
    },
  );

  it("rejects a planned pull if another volunteer starts the raid before the mutation", async () => {
    const { repo, destination, source } = await reviewedDestinationWithSource({
      messageId: "concurrent-start-detail",
    });
    const originalPull = repo.pullRequester.bind(repo);
    const pull = vi
      .spyOn(D1MvpRepository.prototype, "pullRequester")
      .mockImplementationOnce(async (input) => {
        await activateRaid({
          repo,
          raid: destination,
          leaderDiscordUserId: "new-leader",
          staffMessageId: "concurrent-start-detail",
        });
        return originalPull(input);
      });
    const executionContext = createExecutionContext();
    try {
      const response = await worker.fetch(
        await signedRequest(
          pullInteraction({
            id: "concurrent-start-pull",
            customId: `raid:v4:pull:${destination.id}:${source.id}`,
            values: [String(source.members[0]?.requestId)],
            discordUserId: "other-volunteer",
            roleIds: [config.discord.volunteerRoleId],
          }),
        ),
        testEnvironment,
        executionContext,
      );
      expect(await response.json()).toMatchObject({
        data: { content: expect.stringContaining("out of date") },
      });
      await waitOnExecutionContext(executionContext);
      expect((await repo.getRaid(destination.id))?.members).toEqual(destination.members);
      expect((await repo.getRaid(source.id))?.members).toEqual(source.members);
    } finally {
      pull.mockRestore();
    }
  });

  it.each(["pull", "pull_page", "pull_candidates"] as const)(
    "denies active %s controls to another volunteer",
    async (action) => {
      const { repo, destination, source } = await reviewedDestinationWithSource({
        messageId: "protected-active-detail",
      });
      await activateRaid({
        repo,
        raid: destination,
        leaderDiscordUserId: "assigned-leader",
        staffMessageId: "protected-active-detail",
      });
      const executionContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          pullInteraction({
            id: `unauthorized-${action}`,
            customId:
              action === "pull_candidates"
                ? `raid:v4:${action}:${destination.id}`
                : `raid:v4:${action}:${destination.id}:${source.id}`,
            values: [String(source.members[0]?.requestId)],
            discordUserId: "other-volunteer",
            roleIds: [config.discord.volunteerRoleId],
          }),
        ),
        testEnvironment,
        executionContext,
      );
      expect(await response.json()).toMatchObject({
        data: { content: expect.stringContaining("Only this raid's leader") },
      });
      await waitOnExecutionContext(executionContext);
      expect((await repo.getRaid(destination.id))?.members).toEqual(destination.members);
      expect((await repo.getRaid(source.id))?.members).toEqual(source.members);
    },
  );

  it("shows Twitch nicknames with goals and pulls without starting or calling", async () => {
    const { repo, destination, source } = await reviewedDestinationWithSource({
      messageId: "pull-detail",
    });
    outbound = [];
    const reviewContext = createExecutionContext();
    const reviewResponse = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "refresh-pull-selector",
          customId: "board:v7:review",
          values: [String(destination.id)],
          discordUserId: "volunteer",
          roleIds: [config.discord.volunteerRoleId],
        }),
      ),
      testEnvironment,
      reviewContext,
    );
    await waitOnExecutionContext(reviewContext);
    expect(await deferredCompletion(reviewResponse, "refresh-pull-selector")).toMatchObject({
      content: expect.stringContaining("/pull-detail"),
    });
    const detailUpdate = outbound.find(
      (request) => request.method === "PATCH" && request.url.endsWith("/pull-detail"),
    );
    expect(detailUpdate).toBeDefined();
    const rows = (detailUpdate?.body.components ?? []) as Array<{
      components: Array<Record<string, unknown>>;
    }>;
    const selector = rows
      .flatMap((row) => row.components)
      .find((component) => component.custom_id === `raid:v4:pull:${destination.id}:${source.id}`);
    expect(selector).toMatchObject({
      placeholder: "Pull requester up",
      options: [
        {
          label: `@${source.members[0]?.twitchLogin}`,
          description: source.members[0]?.objective,
          value: String(source.members[0]?.requestId),
        },
      ],
    });

    outbound = [];
    const executionContext = createExecutionContext();
    const pullResponse = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "pull-selected",
          customId: `raid:v4:pull:${destination.id}:${source.id}`,
          values: [String(source.members[0]?.requestId)],
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);
    expect(await pullResponse.json()).toMatchObject({
      type: 4,
      data: {
        content: "Requester pulled up. The empty source raid was closed.",
        flags: 64,
      },
    });
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "PATCH",
        url: expect.stringContaining("/messages/pull-detail"),
      }),
    );
    expect(outbound).toContainEqual(
      expect.objectContaining({
        method: "PATCH",
        url: expect.stringContaining("/messages/canonical-pull-board"),
      }),
    );
    expect(
      outbound.some(
        (request) =>
          request.method === "POST" &&
          request.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
      ),
    ).toBe(false);
    expect(await repo.getRaid(destination.id)).toMatchObject({
      state: "planned",
      discordCallStatus: "not_requested",
      twitchCallStatus: "not_requested",
    });

    const duplicate = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "pull-selected",
          customId: `raid:v4:pull:${destination.id}:${source.id}`,
          values: [String(source.members[0]?.requestId)],
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await duplicate.json()).toMatchObject({
      type: 4,
      data: { content: "That action was already received." },
    });
  });

  it("does not offer or move members of a concurrent volunteer-led active raid", async () => {
    const repo = new D1MvpRepository(env.DB);
    for (let index = 1; index <= 9; index += 1) await createRepositoryRequest(repo, index);
    const [first, volunteerPlanned, later] = (await repo.getBoardSnapshot()).raids;
    const active = await activateRaid({
      repo,
      raid: volunteerPlanned as StaffBoardRaid,
      leaderDiscordUserId: "volunteer",
      staffMessageId: "volunteer-active-detail",
    });
    const activeRequestIds = active.members.map((member) => member.requestId);
    await repo.reviewRaid({ groupId: first?.id as number, changedAt });
    await repo.compareAndSetRaidStaffMessage({
      groupId: first?.id as number,
      messageId: "streamer-review-detail",
      changedAt,
    });
    const destination = (await repo.getRaid(first?.id as number)) as StaffBoardRaid;
    await repo.removeRequester({
      groupId: destination.id,
      requestId: destination.members[0]?.requestId as number,
      actionKey: "streamer-review-open-seat",
      changedAt,
    });

    const response = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "active-source-excluded",
          customId: `raid:v4:pull_candidates:${destination.id}`,
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    const body = JSON.stringify(await response.json());
    expect(body).toContain(`raid:v4:pull:${destination.id}:${later?.id}`);
    for (const requestId of activeRequestIds) expect(body).not.toContain(`"value":"${requestId}"`);

    await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "pull-past-active-source",
          customId: `raid:v4:pull:${destination.id}:${later?.id}`,
          values: [String(later?.members[0]?.requestId)],
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect((await repo.getRaid(active.id))?.members.map((member) => member.requestId)).toEqual(
      activeRequestIds,
    );
    expect((await repo.getRaid(active.id))?.state).toBe("active");
    expect(
      outbound.some((request) => request.url.includes("/messages/volunteer-active-detail")),
    ).toBe(false);
  });

  it("reports when a non-fitting source remainder stays in place", async () => {
    const { repo, destination, source } = await reviewedDestinationWithSource({
      requestCount: 10,
      messageId: "retained-pull-detail",
    });
    const sourceRemainder = source.members.slice(1).map((member) => member.requestId);
    const response = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "retained-pull",
          customId: `raid:v4:pull:${destination.id}:${source.id}`,
          values: [String(source.members[0]?.requestId)],
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: {
        content: "Requester pulled up. The remaining source raid stayed in place.",
        flags: 64,
      },
    });
    expect((await repo.getRaid(source.id))?.members.map((member) => member.requestId)).toEqual(
      sourceRemainder,
    );
  });

  it("returns a short response when no safe source is available", async () => {
    const { repo, destination, source } = await reviewedDestinationWithSource({
      messageId: "no-source-pull-detail",
    });
    await repo.reviewRaid({ groupId: source.id, changedAt });
    outbound = [];
    const reviewContext = createExecutionContext();
    await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "render-no-pull-source",
          customId: "board:v7:review",
          values: [String(destination.id)],
        }),
      ),
      testEnvironment,
      reviewContext,
    );
    await waitOnExecutionContext(reviewContext);
    const detailUpdate = outbound.find(
      (request) => request.method === "PATCH" && request.url.endsWith("/no-source-pull-detail"),
    );
    const rows = (detailUpdate?.body.components ?? []) as Array<{
      components: Array<Record<string, unknown>>;
    }>;
    const unavailable = rows
      .flatMap((row) => row.components)
      .find((component) => component.placeholder === "Pull requester up");
    expect(unavailable).toMatchObject({
      disabled: true,
      options: [{ label: "No compatible requester available", value: "unavailable" }],
    });
    const response = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "no-pull-source",
          customId: `raid:v4:pull_candidates:${destination.id}`,
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: {
        content:
          "No compatible requester is available for this raid. Refresh the board to update the list.",
      },
    });
  });

  it.each(["planned", "active"] as const)(
    "handles a deleted %s destination detail once after a pull",
    async (state) => {
      const { repo, destination, source } = await reviewedDestinationWithSource({
        messageId: "deleted-pull-detail",
      });
      if (state === "active") {
        await repo.startRaid({
          groupId: destination.id,
          leaderDiscordUserId: config.discord.streamerUserId,
          leaderType: "streamer",
          requestTwitchCall: true,
          changedAt,
        });
      }
      messagePatchStatuses.set("deleted-pull-detail", 404);
      const executionContext = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          pullInteraction({
            id: "pull-deleted-detail",
            customId: `raid:v4:pull:${destination.id}:${source.id}`,
            values: [String(source.members[0]?.requestId)],
          }),
        ),
        testEnvironment,
        executionContext,
      );
      await waitOnExecutionContext(executionContext);
      expect(await response.json()).toMatchObject({
        type: 4,
        data: { content: expect.stringContaining("Requester pulled up"), flags: 64 },
      });
      const current = await repo.getRaid(destination.id);
      expect(current?.state).toBe(state);
      expect(current).not.toHaveProperty("attemptCount");
      if (state === "planned") expect(current?.staffMessageId).toBeUndefined();
      else expect(current?.staffMessageId).toMatch(/^message-/);
      expect(
        outbound.filter(
          (request) => request.method === "PATCH" && request.url.endsWith("/deleted-pull-detail"),
        ),
      ).toHaveLength(1);
      expect(outbound.filter((request) => request.method === "POST")).toHaveLength(
        state === "active" ? 1 : 0,
      );
      expect(
        outbound.some((request) =>
          request.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
        ),
      ).toBe(false);
    },
  );

  it("denies pull controls to a non-staff user", async () => {
    const { destination } = await reviewedDestinationWithSource({
      messageId: "denied-pull-detail",
    });
    const response = await worker.fetch(
      await signedRequest(
        pullInteraction({
          id: "denied-pull",
          customId: `raid:v4:pull_candidates:${destination.id}`,
          discordUserId: "viewer",
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { content: "Only the streamer or a volunteer sherpa can use these controls." },
    });
  });
});

describe("Discord output limits", () => {
  it("reviews maximum escaped details without exceeding embed field limits", async () => {
    const repo = new D1MvpRepository(env.DB);
    for (const index of [1, 2, 3, 4]) {
      await repo.createRequest({
        sourcePlatform: "discord",
        sourceDeliveryId: `max-${index}`,
        discordUserId: `100000000000000000${index}`,
        twitchLogin: "_".repeat(24) + index,
        gameMode: "pve",
        inGameName: "*".repeat(64),
        mapId: "customs",
        objective: "*".repeat(150),
        notes: "*".repeat(250),
        recipientLimit: 4,
        observedAt: changedAt,
      });
    }
    const raid = (await repo.getBoardSnapshot()).raids[0];
    const execution = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id: "maximum-review",
          type: 3,
          channel_id: config.discord.staffChannelId,
          member: { user: { id: "volunteer" }, roles: [config.discord.volunteerRoleId] },
          data: { custom_id: "board:v7:review", values: [String(raid?.id)] },
        }),
      ),
      testEnvironment,
      execution,
    );
    await waitOnExecutionContext(execution);
    expect(response.status).toBe(200);
    const message = outbound.find(
      (item) =>
        item.method === "POST" && JSON.stringify(item.body).includes("review this proposed raid"),
    );
    const embeds = message?.body.embeds as Array<{
      title?: string;
      description?: string;
      fields: Array<{ name: string; value: string }>;
    }>;
    expect(embeds).toHaveLength(1);
    let total = 0;
    for (const embed of embeds) {
      total += (embed.title?.length ?? 0) + (embed.description?.length ?? 0);
      expect(embed.fields.length).toBeLessThanOrEqual(25);
      for (const field of embed.fields) {
        expect(field.value.length).toBeLessThanOrEqual(1024);
        total += field.name.length + field.value.length;
      }
      const contents = embed.fields.map((field) => field.value).join("\n");
      expect(contents.split(`Goal: ${"\\*".repeat(150)}`)).toHaveLength(5);
      expect(contents.split(`Notes: ${"\\*".repeat(250)}`)).toHaveLength(5);
    }
    expect(total).toBeLessThanOrEqual(6000);
  });
});

it.each(["request", "link-twitch"])(
  "requires authorization despite a manual mapping for %s",
  async (name) => {
    await new D1MvpRepository(env.DB).upsertUserMapping({
      twitchLogin: "manual",
      discordUserId: "requester",
      observedAt: changedAt,
    });
    const response = await worker.fetch(
      await signedRequest(
        context({
          type: 2,
          data: {
            name,
            type: 1,
            options: [
              { name: "mode", type: 3, value: "pve" },
              { name: "name", type: 3, value: "other" },
            ],
          },
        }),
      ),
      {
        ...testEnvironment,
        DISCORD_CLIENT_SECRET: "test",
        TWITCH_CLIENT_SECRET: "test",
        OAUTH_ORIGIN: "https://example.com",
      },
      createExecutionContext(),
    );
    expect(JSON.stringify(await response.json())).toContain("Connect Twitch");
    expect(
      await env.DB.prepare("SELECT twitch_login FROM user_mappings").first("twitch_login"),
    ).toBe("manual");
  },
);

describe("Discord mutation receipt lifecycle", () => {
  const actions = ["eft", "raid"] as const;

  async function mutationInteraction(action: (typeof actions)[number]) {
    const repo = new D1MvpRepository(env.DB);
    await repo.observeTwitchIdentity({
      twitchLogin: "receipt_viewer",
      twitchUserId: "receipt-twitch",
      observedAt: changedAt,
    });
    const staff = {
      channel_id: config.discord.staffChannelId,
      member: {
        user: { id: "volunteer", username: "Volunteer" },
        roles: [config.discord.volunteerRoleId],
      },
      id: `receipt-${action}`,
    };
    if (action === "eft") {
      return context({
        ...staff,
        type: 5,
        data: {
          custom_id: "users:v1:add_eft:receipt_viewer:receipt_viewer:receipt-twitch:0",
          components: [
            { type: 18, component: { type: 4, custom_id: "users:eft-name", value: "Receipt PMC" } },
          ],
        },
      });
    }
    await createRepositoryRequest(repo, 989);
    const raid = (await repo.getBoardSnapshot(changedAt)).raids[0];
    return context({
      ...staff,
      type: 3,
      data: { custom_id: "board:v7:review", values: [String(raid?.id)] },
    });
  }

  it("announces a committed start once even if receipt completion fails", async () => {
    const repo = new D1MvpRepository(env.DB);
    await createRepositoryRequest(repo, 1);
    await repo.reviewRaid({ groupId: 1, changedAt });
    await repo.setRaidStaffMessage(1, "start-detail", changedAt);
    const body = context({
      id: "commit-then-fail",
      type: 3,
      channel_id: config.discord.staffChannelId,
      member: { user: { id: config.discord.streamerUserId, username: "Streamer" }, roles: [] },
      data: { custom_id: "raid:v4:call:1", values: [] },
    });
    const calls = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ data: [{ message_id: "sent", is_sent: true }] }));
    const completion = vi
      .spyOn(D1MvpRepository.prototype, "completeDiscordMutation")
      .mockRejectedValueOnce(new Error("storage failed"));
    const execution = createExecutionContext();
    await expect(
      worker.fetch(await signedRequest(body), testEnvironment, execution),
    ).rejects.toThrow("storage failed");
    await waitOnExecutionContext(execution);
    completion.mockRestore();
    const repeat = createExecutionContext();
    const replay = await worker.fetch(await signedRequest(body), testEnvironment, repeat);
    await waitOnExecutionContext(repeat);
    expect(await replay.text()).toContain("already received");
    expect(calls).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(outbound.find((c) => c.url.endsWith("/start-detail"))?.body)).toContain(
      "Status: Active",
    );
    calls.mockRestore();
  });

  it.each(actions)("keeps the %s claim pending when completion storage fails", async (action) => {
    const body = await mutationInteraction(action);
    const completion = vi
      .spyOn(D1MvpRepository.prototype, "completeDiscordMutation")
      .mockRejectedValue(new Error("completion storage failed"));
    const executionContext = createExecutionContext();
    await expect(
      worker.fetch(await signedRequest(body), testEnvironment, executionContext),
    ).rejects.toThrow("completion storage failed");
    await waitOnExecutionContext(executionContext);
    const receipt = await env.DB.prepare(
      "SELECT discord_mutation_status AS status, discord_claim_until AS claimUntil, discord_claim_token AS token FROM event_receipts WHERE platform = 0 AND delivery_id = ?",
    )
      .bind(body.id)
      .first();
    expect(receipt).toMatchObject({
      status: 0,
      claimUntil: expect.any(Number),
      token: expect.any(String),
    });
    const mapping = await new D1MvpRepository(env.DB).findUserMappingByTwitchLogin(
      "receipt_viewer",
    );
    if (action === "eft") expect(mapping?.inGameName).toBe("Receipt PMC");
    if (action === "raid") {
      expect(
        (await new D1MvpRepository(env.DB).getBoardSnapshot(changedAt)).raids[0],
      ).toMatchObject({ automaticFill: false, staffMessageId: expect.any(String) });
    }
    const callsAfterMutation = outbound.length;
    completion.mockRestore();
    const repeatedContext = createExecutionContext();
    const repeated = await worker.fetch(
      await signedRequest(body),
      testEnvironment,
      repeatedContext,
    );
    await waitOnExecutionContext(repeatedContext);
    expect(JSON.stringify(await repeated.json())).toContain("already received");
    expect(outbound).toHaveLength(callsAfterMutation);
    expect(
      await env.DB.prepare(
        "SELECT discord_mutation_status AS status, discord_claim_until AS claimUntil, discord_claim_token AS token FROM event_receipts WHERE platform = 0 AND delivery_id = ?",
      )
        .bind(body.id)
        .first(),
    ).toEqual(receipt);
  });

  it.each(actions)(
    "releases a failed %s action and permits one successful retry",
    async (action) => {
      const body = await mutationInteraction(action);
      const methods = {
        eft: "completeMissingInGameNameAndGet",
        raid: "reviewRaid",
      } as const;
      vi.spyOn(D1MvpRepository.prototype, methods[action]).mockRejectedValueOnce(
        new Error("action storage failed"),
      );
      const failedContext = createExecutionContext();
      await expect(
        worker.fetch(await signedRequest(body), testEnvironment, failedContext),
      ).rejects.toThrow("action storage failed");
      await waitOnExecutionContext(failedContext);
      expect(
        await env.DB.prepare(
          "SELECT delivery_id FROM event_receipts WHERE platform = 0 AND delivery_id = ?",
        )
          .bind(body.id)
          .first(),
      ).toBeNull();

      const retryContext = createExecutionContext();
      const retry = await worker.fetch(await signedRequest(body), testEnvironment, retryContext);
      await waitOnExecutionContext(retryContext);
      expect(retry.status).toBe(200);
      expect(
        await env.DB.prepare(
          "SELECT discord_mutation_status AS status, discord_claim_token AS token FROM event_receipts WHERE platform = 0 AND delivery_id = ?",
        )
          .bind(body.id)
          .first(),
      ).toEqual({ status: 1, token: null });
      const outboundAfterRetry = outbound.length;
      const duplicateContext = createExecutionContext();
      const duplicate = await worker.fetch(
        await signedRequest(body),
        testEnvironment,
        duplicateContext,
      );
      await waitOnExecutionContext(duplicateContext);
      expect(JSON.stringify(await duplicate.json())).toContain("already received");
      expect(outbound).toHaveLength(outboundAfterRetry);
    },
  );

  it.each(actions)("keeps the %s result successful when tracked cleanup fails", async (action) => {
    const body = await mutationInteraction(action);
    const logs = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(D1MvpRepository.prototype, "maintainExpiredReceipts").mockRejectedValueOnce(
      new Error("cleanup failed"),
    );
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(body),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);
    expect(response.status).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT discord_mutation_status AS status FROM event_receipts WHERE platform = 0 AND delivery_id = ?",
      )
        .bind(body.id)
        .first(),
    ).toEqual({ status: 1 });
    expect(logs.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual(
      expect.objectContaining({
        code: "worker_background_task",
        task: "discord.receipt_cleanup",
        outcome: "exception",
      }),
    );
  });

  it("completes a rejected staff action without applying it or repeating it", async () => {
    const body = {
      ...(await mutationInteraction("raid")),
      data: { custom_id: "board:v7:review", values: ["999999"] },
    };
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(body),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);
    expect(await response.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    expect(
      await env.DB.prepare(
        "SELECT discord_mutation_status AS status FROM event_receipts WHERE platform = 0 AND delivery_id = ?",
      )
        .bind(body.id)
        .first(),
    ).toEqual({ status: 1 });
    expect(outbound).toHaveLength(0);
    const repeatedContext = createExecutionContext();
    const repeated = await worker.fetch(
      await signedRequest(body),
      testEnvironment,
      repeatedContext,
    );
    await waitOnExecutionContext(repeatedContext);
    expect(JSON.stringify(await repeated.json())).toContain("already received");
  });
});

describe("Discord staff insights workflow", () => {
  function staffCommand(name: "stats" | "users", staff = true) {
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

  function staffInsightsInteraction(overrides: Record<string, unknown>) {
    return context({
      channel_id: config.discord.staffChannelId,
      member: {
        user: { id: "volunteer", username: "Volunteer" },
        roles: [config.discord.volunteerRoleId],
      },
      ...overrides,
    });
  }

  it.each(["stats", "users"] as const)("denies /%s without revealing data", async (name) => {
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

  it.each(["stats", "users"] as const)("denies /%s outside the staff channel", async (name) => {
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

  it("distinguishes verified and unverified Discord links in /users", async () => {
    await env.DB.exec(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_link_verified_at) VALUES('manual','one','111',1,1,NULL),('linked','two','222',1,1,1)",
    );
    const response = await worker.fetch(
      await signedRequest(staffCommand("users")),
      testEnvironment,
      createExecutionContext(),
    );
    const directory = JSON.stringify(await response.json());
    expect(directory).toContain("<@111> (unverified)");
    expect(directory).toContain("<@222> (verified)");
  });

  it("pages users and fills missing EFT details without notifications", async () => {
    const repo = new D1MvpRepository(env.DB);
    for (let index = 0; index < 12; index += 1) {
      await repo.observeTwitchIdentity({
        twitchLogin: `staff_viewer_${String(index).padStart(2, "0")}`,
        twitchUserId: `staff-twitch-${index}`,
        observedAt: changedAt,
      });
    }
    const command = await worker.fetch(
      await signedRequest(staffCommand("users")),
      testEnvironment,
      createExecutionContext(),
    );
    const commandBody = (await command.json()) as {
      data: { components: Array<{ components: Array<{ custom_id?: string }> }> };
    };
    expect(commandBody).toMatchObject({
      data: { flags: 64, allowed_mentions: { parse: [] }, embeds: [{ title: "Sherpa users" }] },
    });
    const nextId = commandBody.data.components
      .flatMap((row) => row.components)
      .find((component) => component.custom_id?.includes(":next:"))?.custom_id;
    expect(nextId).toBeDefined();
    const next = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          id: "users-next",
          type: 3,
          data: { custom_id: nextId, values: [] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await next.json()).toMatchObject({ type: 7, data: { allowed_mentions: { parse: [] } } });

    const detail = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          id: "users-detail",
          type: 3,
          data: {
            custom_id: "users:v1:detail:staff_viewer_00",
            values: ["staff_viewer_00"],
          },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await detail.json()).toMatchObject({ type: 7 });

    const addDiscord = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          id: "users-add-discord",
          type: 3,
          data: {
            custom_id: "users:v1:add_discord:staff_viewer_00:staff_viewer_00",
            values: ["selected-member"],
            resolved: {
              users: { "selected-member": { id: "selected-member", username: "Selected" } },
              members: { "selected-member": { roles: [] } },
            },
          },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await addDiscord.json()).toMatchObject({
      type: 4,
      data: { allowed_mentions: { parse: [] } },
    });

    const eftModal = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          id: "users-eft-button",
          type: 3,
          data: {
            custom_id: "users:v1:add_eft:staff_viewer_00:staff_viewer_00:staff-twitch-0:0",
            values: [],
          },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await eftModal.json()).toMatchObject({ type: 9 });
    const eftResult = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          id: "users-eft-submit",
          type: 5,
          data: {
            custom_id: "users:v1:add_eft:staff_viewer_00:staff_viewer_00:staff-twitch-0:0",
            components: [
              {
                type: 18,
                component: { type: 4, custom_id: "users:eft-name", value: "Helpful PMC" },
              },
            ],
          },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await eftResult.json()).toMatchObject({
      type: 7,
      data: { allowed_mentions: { parse: [] } },
    });
    expect(await repo.findUserMappingByTwitchLogin("staff_viewer_00")).toMatchObject({
      inGameName: "Helpful PMC",
    });
    expect(outbound).toEqual([]);
  });

  it("returns restart guidance for a malformed user-page boundary", async () => {
    const response = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          id: "users-malformed",
          type: 3,
          data: { custom_id: "users:v1:next:BAD-NAME", values: [] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { content: "Open `/users` again and use a current control.", flags: 64 },
    });
  });

  it("denies a user-directory control outside the staff channel", async () => {
    const response = await worker.fetch(
      await signedRequest(
        staffInsightsInteraction({
          channel_id: config.discord.requestChannelId,
          id: "users-control-wrong-channel",
          type: 3,
          data: { custom_id: "users:v1:next:viewer_001", values: [] },
        }),
      ),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await response.json()).toMatchObject({
      type: 4,
      data: { content: expect.stringContaining("in the staff channel"), flags: 64 },
    });
  });
});

describe("Discord unified raid board", () => {
  async function seedBoard(count = 23) {
    const repo = new D1MvpRepository(env.DB);
    for (let index = 1; index <= count; index++) {
      await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: `board-order-${index}`,
        twitchUserId: `board-user-${index}`,
        twitchLogin: `board_user_${index}`,
        gameMode: "pve",
        inGameName: `Player ${index}`,
        mapId: "customs",
        objective: `Goal ${index}`,
        recipientLimit: 1,
        observedAt: changedAt,
      });
    }
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-board",
      renderedVersion: 0,
      changedAt,
    });
    outbound = [];
    return repo;
  }

  async function action(
    id: string,
    customId: string,
    values: string[] = [],
    userId = config.discord.streamerUserId,
    messageId = "canonical-board",
    channelId = config.discord.staffChannelId,
  ) {
    const executionContext = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id,
          type: 3,
          channel_id: channelId,
          message: { id: messageId },
          member: { user: { id: userId }, roles: [config.discord.volunteerRoleId] },
          data: { custom_id: customId, values },
        }),
      ),
      testEnvironment,
      executionContext,
    );
    await waitOnExecutionContext(executionContext);
    return response;
  }

  function pageId(snapshot: Awaited<ReturnType<D1MvpRepository["getBoardSnapshot"]>>) {
    const target = snapshot.nextPage;
    if (target === undefined) throw new Error("Missing next page");
    return `board:v7:page:${snapshot.boardVersion}:next:${target.boundary.lane}:${target.boundary.key}:${target.boundary.id}:${target.pageNumber}`;
  }

  it("allows only the streamer to navigate and reorder from the canonical staff board", async () => {
    const repo = await seedBoard();
    const initial = await repo.getBoardSnapshot();
    for (const customId of [
      pageId(initial),
      `board:v7:move:${initial.boardVersion}`,
      `board:v7:unmove:${initial.boardVersion}`,
    ]) {
      const denied = await action(`denied-${customId}`, customId, ["2"], "volunteer");
      expect(await denied.json()).toMatchObject({
        type: 4,
        data: { flags: 64, content: "Only the streamer can change pages or raid order." },
      });
    }
    expect(outbound).toEqual([]);
    expect((await repo.getBoardSnapshot()).boardVersion).toBe(initial.boardVersion);
    await action(
      "wrong-board",
      pageId(initial),
      [],
      config.discord.streamerUserId,
      "obsolete-board",
    );
    await action(
      "wrong-channel",
      pageId(initial),
      [],
      config.discord.streamerUserId,
      "canonical-board",
      config.discord.requestChannelId,
    );
    expect((await repo.getBoardSnapshot()).pageNumber).toBe(1);
    expect(outbound).toEqual([]);
    const next = await action("next-page", pageId(initial));
    expect(await next.json()).toMatchObject({ type: 4, data: { flags: 64 } });
    expect((await repo.getBoardSnapshot()).pageNumber).toBe(2);
    const writes = outbound.filter(
      (call) => call.method === "PATCH" && call.url.endsWith("/canonical-board"),
    );
    expect(writes).toHaveLength(1);
    expect(JSON.stringify(writes[0]?.body)).toContain("Page 2");
    expect(writes[0]?.body.allowed_mentions).toEqual({ parse: [] });
  });

  it("deduplicates moves, rejects stale pages, and reverses placement with page-one resets", async () => {
    const repo = await seedBoard();
    const first = await repo.getBoardSnapshot();
    await action("browse", pageId(first));
    let snapshot = await repo.getBoardSnapshot();
    const customId = `board:v7:move:${snapshot.boardVersion}`;
    const pinResponse = await action("move-raid", customId, ["12"]);
    expect(await pinResponse.json()).toMatchObject({
      type: 4,
      data: { flags: 64, content: "Raid pinned to the top." },
    });
    const boardWrite = outbound.findLast(
      (call) => call.method === "PATCH" && call.url.endsWith("/canonical-board"),
    );
    expect(JSON.stringify(boardWrite?.body)).toContain(" · Pinned");
    expect(JSON.stringify(boardWrite?.body)).toContain("Unpin · Streamer only");
    expect(boardWrite?.body).toMatchObject({
      components: expect.arrayContaining([
        expect.objectContaining({
          components: [
            expect.objectContaining({
              placeholder: "Pin to top · Streamer only",
              options: expect.not.arrayContaining([expect.objectContaining({ value: "12" })]),
            }),
          ],
        }),
      ]),
    });
    snapshot = await repo.getBoardSnapshot();
    expect(snapshot.pageNumber).toBe(1);
    expect(snapshot.raids[0]?.id).toBe(12);
    outbound = [];
    expect(JSON.stringify(await (await action("move-raid", customId, ["12"])).json())).toContain(
      "already received",
    );
    await action("stale-page", pageId(first));
    expect((await repo.getBoardSnapshot()).boardVersion).toBe(snapshot.boardVersion);
    expect(outbound).toEqual([]);
    const unpinResponse = await action("reverse-move", `board:v7:unmove:${snapshot.boardVersion}`, [
      "12",
    ]);
    expect(await unpinResponse.json()).toMatchObject({
      type: 4,
      data: { flags: 64, content: "Raid unpinned." },
    });
    expect((await repo.getRaid(12))?.manualOrder).toBe(0);
    expect((await repo.getBoardSnapshot()).raids.map((raid) => raid.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
  });

  it("keeps Discord and Twitch queue replies aligned across modes after pinning and unpinning", async () => {
    const repo = new D1MvpRepository(env.DB);
    await repo.upsertUserMapping({
      twitchLogin: "viewer",
      twitchUserId: "queue-viewer",
      discordUserId: "requester",
      observedAt: changedAt,
    });
    await env.DB.prepare(
      "UPDATE user_mappings SET twitch_link_verified_at=1 WHERE twitch_login='viewer'",
    ).run();
    const requests = [
      ["other_pve", "other-pve", "pve", "woods"],
      ["viewer", "queue-viewer", "pve", "customs"],
      ["viewer", "queue-viewer", "pvp", "shoreline"],
      ["other_pvp", "other-pvp", "pvp", "customs"],
    ] as const;
    for (const [index, [twitchLogin, twitchUserId, gameMode, mapId]] of requests.entries()) {
      await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: `mixed-queue-${index}`,
        twitchLogin,
        twitchUserId,
        gameMode,
        mapId,
        inGameName: "Test PMC",
        objective: "Queue ordering test",
        recipientLimit: 1,
        observedAt: changedAt,
      });
    }
    await repo.setCanonicalBoardMessage({
      messageId: "canonical-board",
      renderedVersion: 0,
      changedAt,
    });
    const twitchFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(Response.json({ data: [{ message_id: "queue-reply", is_sent: true }] })),
      );
    let replyCount = 0;
    for (const [step, placementAction, groupId, expected] of [
      [
        "initial",
        undefined,
        undefined,
        "PvE · Customs: 2nd in the PvE queue, 1 raid ahead. Also queued: PvP · Shoreline.",
      ],
      [
        "pin-caller",
        "move",
        "3",
        "PvP · Shoreline: 1st in the PvP queue, no raids ahead. Also queued: PvE · Customs.",
      ],
      [
        "pin-other",
        "move",
        "4",
        "PvP · Shoreline: 2nd in the PvP queue, 1 raid ahead. Also queued: PvE · Customs.",
      ],
      [
        "unpin-caller",
        "unmove",
        "3",
        "PvE · Customs: 2nd in the PvE queue, 2 raids ahead. Also queued: PvP · Shoreline.",
      ],
      [
        "unpin-other",
        "unmove",
        "4",
        "PvE · Customs: 2nd in the PvE queue, 1 raid ahead. Also queued: PvP · Shoreline.",
      ],
    ] as const) {
      if (placementAction !== undefined) {
        const snapshot = await repo.getBoardSnapshot();
        await action(step, `board:v7:${placementAction}:${snapshot.boardVersion}`, [groupId]);
      }
      const discordContext = createExecutionContext();
      const discord = await worker.fetch(
        await signedRequest(
          context({ id: `discord-${step}`, type: 2, data: { type: 1, name: "queue" } }),
        ),
        testEnvironment,
        discordContext,
      );
      await waitOnExecutionContext(discordContext);
      expect(await discord.json()).toMatchObject({
        type: 4,
        data: { flags: 64, content: expected },
      });
      const deliveryId = `twitch-${step}`;
      const observedAt = new Date().toISOString();
      const body = JSON.stringify({
        subscription: { type: "channel.chat.message" },
        event: {
          broadcaster_user_id: config.twitch.broadcasterUserId,
          broadcaster_user_login: "test_broadcaster",
          chatter_user_id: "queue-viewer",
          chatter_user_login: "viewer",
          message_id: `chat-${step}`,
          message: { text: "!queue" },
        },
      });
      const signature = await createTwitchEventSubSignature(
        "test-eventsub-secret-is-long-enough",
        deliveryId,
        observedAt,
        body,
      );
      const twitchContext = createExecutionContext();
      const twitch = await worker.fetch(
        new Request("https://example.com/webhooks/twitch/eventsub", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Twitch-Eventsub-Message-Id": deliveryId,
            "Twitch-Eventsub-Message-Timestamp": observedAt,
            "Twitch-Eventsub-Message-Signature": signature,
            "Twitch-Eventsub-Message-Type": "notification",
            "Twitch-Eventsub-Subscription-Type": "channel.chat.message",
          },
          body,
        }),
        testEnvironment,
        twitchContext,
      );
      expect(twitch.status).toBe(204);
      await waitOnExecutionContext(twitchContext);
      replyCount++;
      expect(twitchFetch).toHaveBeenCalledTimes(replyCount);
      const sent = twitchFetch.mock.calls.at(-1)?.[1]?.body;
      if (typeof sent !== "string") throw new Error("Missing Twitch queue reply");
      expect(JSON.parse(sent)).toMatchObject({ message: expected });
    }
  });

  it("permits only one guarded move when current controls overlap", async () => {
    const repo = await seedBoard();
    const version = (await repo.getBoardSnapshot()).boardVersion;
    await Promise.all([
      action("race-move-2", `board:v7:move:${version}`, ["2"]),
      action("race-move-3", `board:v7:move:${version}`, ["3"]),
    ]);
    const moved = await env.DB.prepare("SELECT id FROM raid_groups WHERE manual_order > 0").all<{
      id: number;
    }>();
    expect(moved.results).toHaveLength(1);
    expect((await repo.getBoardSnapshot()).raids[0]?.id).toBe(moved.results[0]?.id);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS count FROM raid_group_members WHERE state=0",
      ).first(),
    ).toEqual({ count: 23 });
  });

  it("keeps one active run when moving overlaps a volunteer start", async () => {
    const repo = await seedBoard(3);
    await repo.reviewRaid({ groupId: 2, changedAt });
    await repo.setRaidStaffMessage(2, "details-two", changedAt);
    const version = (await repo.getBoardSnapshot()).boardVersion;
    await Promise.all([
      action("move-versus-start", `board:v7:move:${version}`, ["2"]),
      action("start-versus-move", "raid:v4:call:2", [], "volunteer", "details-two"),
    ]);
    expect(await repo.getRaid(2)).toMatchObject({
      state: "active",
      manualOrder: 0,
      leaderDiscordUserId: "volunteer",
      members: [{ requestId: 2 }],
    });
    expect((await repo.getBoardSnapshot()).pageNumber).toBe(1);
    const calls = outbound.filter(
      (call) =>
        call.method === "POST" &&
        call.url.includes(`/channels/${config.discord.requestChannelId}/messages`),
    );
    expect(calls).toHaveLength(1);
  });

  it("converges to page one when navigation overlaps request intake and refresh", async () => {
    await seedVerifiedViewer();
    const repo = await seedBoard();
    const customId = pageId(await repo.getBoardSnapshot());
    const intakeContext = createExecutionContext();
    await Promise.all([
      action("page-versus-intake", customId),
      worker.fetch(
        await signedRequest(requestModal("request-versus-page")),
        testEnvironment,
        intakeContext,
      ),
    ]);
    await waitOnExecutionContext(intakeContext);
    expect((await repo.getBoardSnapshot()).pageNumber).toBe(1);
    expect((await repo.getBoardSnapshot()).raidCount).toBe(24);
    const current = await repo.getBoardSnapshot();
    await action("next-before-refresh", pageId(current));
    expect((await repo.getBoardSnapshot()).pageNumber).toBe(2);
    await refreshBoard("reset-every-refresh");
    expect((await repo.getBoardSnapshot()).pageNumber).toBe(1);
    const lastWrite = outbound.findLast(
      (call) => call.method === "PATCH" && call.url.endsWith("/canonical-board"),
    );
    expect(JSON.stringify(lastWrite?.body)).toContain("Page 1");
  });

  it("rolls back placement when the dirty-version write fails", async () => {
    const repo = await seedBoard(3);
    const snapshot = await repo.getBoardSnapshot();
    await env.DB.prepare(`CREATE TRIGGER reject_order_dirty BEFORE UPDATE OF board_dirty_version ON community_state
      BEGIN SELECT RAISE(ABORT, 'injected board failure'); END`).run();
    try {
      await expect(
        action("failing-order", `board:v7:move:${snapshot.boardVersion}`, ["2"]),
      ).rejects.toThrow();
      expect((await repo.getRaid(2))?.manualOrder).toBe(0);
      expect((await repo.getBoardSnapshot()).boardVersion).toBe(snapshot.boardVersion);
      expect(outbound).toEqual([]);
    } finally {
      await env.DB.prepare("DROP TRIGGER reject_order_dirty").run();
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
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 11; i++)
    await createRepositoryRequest(repo, i, i === 1 ? "woods" : "customs");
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
  const sent = outbound.length;
  await activityInteraction("open");
  expect(outbound).toHaveLength(sent);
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
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 12; i++) await createRepositoryRequest(repo, i);
  await activityInteraction("open");
  const boardId =
    (await env.DB.prepare(
      "SELECT message_id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("message_id")) ?? "";
  const first = outbound.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  const next = activityButton(first, "Next");
  const latest = () => outbound.findLast((call) => call.url.endsWith("/" + boardId))?.body;
  await env.DB.exec(
    "UPDATE recent_activity SET last_active_at=last_active_at+1000 WHERE user_id='pull-twitch-1'",
  );
  await activityInteraction("next", next, "volunteer", boardId);
  expect(JSON.stringify(latest())).toContain("Pull goal 11");
  const prev = activityButton(latest(), "Previous");
  await activityInteraction("stale", next, "volunteer", boardId);
  expect(activityButton(latest(), "Previous")).toBe(prev);
  await createRepositoryRequest(repo, 13);
  await worker.scheduled({ scheduledTime: changedAt.getTime() + 1000 }, testEnvironment);
  expect(JSON.stringify(latest())).toContain("Pull goal 13");
  await env.DB.exec(
    "UPDATE recent_activity SET last_active_at=last_active_at+1000 WHERE user_id='pull-twitch-11'",
  );
  await activityInteraction("prev", activityButton(latest(), "Previous"), "volunteer", boardId);
  expect(JSON.stringify(latest())).not.toContain("Pull goal 11");
  await activityInteraction("again", activityButton(latest(), "Next"), "volunteer", boardId);
  expect(JSON.stringify(latest())).toContain("Pull goal 11");
  await env.DB.exec(
    "UPDATE recent_activity SET last_active_at=last_active_at+1000 WHERE user_id='pull-twitch-11'",
  );
  await activityInteraction("refresh", activityButton(latest(), "Refresh"), "volunteer", boardId);
  expect(JSON.stringify(latest())).not.toContain("Pull goal 11");
});

it("keeps navigation consumed when an older chat redraw finishes before the new page", async () => {
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 21; i++) await createRepositoryRequest(repo, i);
  await activityInteraction("open");
  const next = activityButton(outbound.find((c) => c.method === "POST")?.body, "Next");
  await env.DB.exec(
    "UPDATE recent_activity SET last_active_at=last_active_at+1000 WHERE user_id='pull-twitch-1'",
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
    await createRepositoryRequest(repo, id);
    if (id < 5)
      expect(
        await repo.changeAssignment({
          action: "take",
          requestId: id,
          actor,
          streamer: true,
          revision: 0,
          now: changedAt.getTime(),
          recipientLimit: 4,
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
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  await env.DB.exec("UPDATE user_mappings SET in_game_name='UpdatedPMC'");
  expect((await new D1MvpRepository(env.DB).getRaid(1))?.members[0]?.inGameName).toBe("UpdatedPMC");
  await env.DB.prepare(
    "UPDATE user_mappings SET discord_user_id='12345678',twitch_link_verified_at=1",
  ).run();
  await activityInteraction("open");
  const boardId =
    (await env.DB.prepare(
      "SELECT message_id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("message_id")) ?? "";
  const first = outbound.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  const take = activityButton(first, "Take");
  const latest = () => outbound.findLast((call) => call.url.endsWith("/" + boardId))?.body;
  await activityInteraction("take", take, "volunteer", boardId);
  expect(outbound.filter((call) => call.method === "POST")).toHaveLength(3);
  const manage = activityButton(latest(), "Manage");
  expect(JSON.stringify(latest())).toContain("<@volunteer>");
  const header =
    "**pull\\_viewer\\_1** · **<@12345678>** · <t:" +
    timestamp +
    ":R> · Last active <t:" +
    timestamp +
    ":R>";
  for (const payload of [first, latest(), await staffRequests("headers")]) {
    expect(JSON.stringify(payload)).toContain(JSON.stringify(header).slice(1, -1));
  }
  expect(JSON.stringify(latest())).toContain(`<t:${timestamp}:R> · Last active <t:${timestamp}:R>`);
  await env.DB.prepare("UPDATE recent_activity SET last_active_at=last_active_at+5000").run();
  await worker.scheduled({ scheduledTime: changedAt.getTime() + 60000 }, testEnvironment);
  expect(JSON.stringify(latest())).toContain(
    `<t:${timestamp}:R> · Last active <t:${Number(timestamp) + 5}:R>`,
  );
  const privatePanel = await (
    await activityInteraction("manage", manage, "volunteer", boardId)
  ).json();
  expect(privatePanel).toMatchObject({ type: 4, data: { flags: 64 } });
  expect(JSON.stringify(privatePanel)).toContain("EFT UpdatedPMC");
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
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  await env.DB.prepare(
    "UPDATE user_mappings SET discord_user_id='12345678',twitch_link_verified_at=1",
  ).run();
  await activityInteraction("open");
  const boardId =
    (await env.DB.prepare(
      "SELECT message_id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("message_id")) ?? "";
  const first = outbound.find((call) => JSON.stringify(call.body).includes("PvE"))?.body;
  await activityInteraction("take", activityButton(first, "Take"), "volunteer", boardId);
  const manage = activityButton(
    outbound.findLast((call) => call.url.endsWith("/" + boardId))?.body,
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
  expect(calls()[0]?.body).toMatchObject({ allowed_mentions: { parse: [], users: ["12345678"] } });
  expect(calls()[0]?.body.content).toContain("<@volunteer>");
  const second = await (await activityInteraction("reopen", manage, "volunteer", boardId)).json();
  await activityInteraction("second", activityButton(second, "Ping"));
  expect(calls()).toHaveLength(2);
  expect(
    await env.DB.prepare("SELECT last_active_at FROM recent_activity").first("last_active_at"),
  ).toBe(changedAt.getTime() + 1);
});

it.each(["queue", "cancel"])(
  "refreshes idle verified requests immediately on /%s without replaying older activity",
  async (name) => {
    const repo = new D1MvpRepository(env.DB);
    await createRepositoryRequest(repo, 1);
    await env.DB.prepare(
      "UPDATE user_mappings SET discord_user_id='requester',twitch_link_verified_at=1",
    ).run();
    await env.DB.prepare("DELETE FROM recent_activity").run();
    await env.DB.prepare("UPDATE help_requests SET created_at=created_at-7200000").run();
    await activityInteraction("open");
    const invoke = async (id: string, age: number) => {
      const execution = createExecutionContext();
      const response = await worker.fetch(
        await signedRequest(
          context({ id, type: 2, data: { name, type: 1 } }),
          String(Number(timestamp) - age),
        ),
        testEnvironment,
        execution,
      );
      expect(await response.json()).toMatchObject({ type: 4, data: { flags: 64 } });
      await waitOnExecutionContext(execution);
    };
    await invoke("fresh", 2);
    const patches = () =>
      outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/message-1"));
    expect(JSON.stringify(patches().at(-1)?.body ?? {})).toContain(
      `<t:${Number(timestamp) - 2}:R>`,
    );
    await invoke("older", 20);
    expect(patches()).toHaveLength(1);
    expect(
      await env.DB.prepare("SELECT last_active_at FROM recent_activity WHERE platform=0").first(
        "last_active_at",
      ),
    ).toBe(changedAt.getTime() - 2000);
  },
);

it("refreshes remaining bookings at cancellation confirmation and forgets the final activity", async () => {
  const repo = new D1MvpRepository(env.DB);
  await seedVerifiedViewer();
  for (const mapId of ["woods", "customs"])
    await repo.createRequest({
      sourcePlatform: "discord",
      sourceDeliveryId: mapId,
      discordUserId: "requester",
      twitchLogin: "twitchviewer",
      inGameName: "Player",
      gameMode: "pve",
      mapId,
      objective: "Help",
      recipientLimit: 4,
      observedAt: new Date(changedAt.getTime() - 3_000_000),
    });
  await activityInteraction("open");
  const cancel = async (id: string, age: number, customId?: string) => {
    const execution = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id,
          ...(customId
            ? { type: 3, data: { custom_id: customId, values: [] } }
            : { type: 2, data: { name: "cancel", type: 1 } }),
        }),
        String(Number(timestamp) - age),
      ),
      testEnvironment,
      execution,
    );
    await waitOnExecutionContext(execution);
    return response.json();
  };
  const lastActive = () =>
    env.DB.prepare("SELECT last_active_at FROM recent_activity WHERE platform=0").first(
      "last_active_at",
    );
  const menu = await cancel("choose", 30);
  expect(await lastActive()).toBe(changedAt.getTime() - 30000);
  const panel = await cancel("select", 20, activityButton(menu, "PvE · Woods"));
  await cancel("confirm", 10, activityButton(panel, "Confirm"));
  expect(await lastActive()).toBe(changedAt.getTime() - 10000);
  const edit = JSON.stringify(outbound.findLast((c) => c.url.endsWith("/message-1"))?.body);
  expect(edit).toContain(`<t:${Number(timestamp) - 10}:R>`);
  expect(edit).toContain("Customs");
  expect(edit).not.toContain("Woods");
  const final = await cancel("last", 5);
  await cancel("end", 0, activityButton(final, "Confirm"));
  expect(await lastActive()).toBeNull();
  await cancel("empty", 0);
  expect(await lastActive()).toBeNull();
  const execution = createExecutionContext();
  await worker.fetch(
    await signedRequest(context({ id: "empty-queue", type: 2, data: { name: "queue", type: 1 } })),
    testEnvironment,
    execution,
  );
  await waitOnExecutionContext(execution);
  expect(await lastActive()).toBeNull();
});

it("keeps /cancel private and deletes the final review even when the board edit fails", async () => {
  const repo = new D1MvpRepository(env.DB);
  await createRepositoryRequest(repo, 1);
  await env.DB.prepare(
    "UPDATE user_mappings SET discord_user_id='requester',twitch_link_verified_at=1",
  ).run();
  async function withdraw(id: string, customId?: string, user = "requester") {
    const execution = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(
        context({
          id,
          member: { user: { id: user, username: user }, roles: [] },
          ...(customId
            ? { type: 3, data: { custom_id: customId, values: [] } }
            : { type: 2, data: { name: "cancel", type: 1 } }),
        }),
      ),
      testEnvironment,
      execution,
    );
    await waitOnExecutionContext(execution);
    return response.json();
  }
  const choices = await withdraw("choose");
  expect(choices).toMatchObject({ type: 4, data: { flags: 64 } });
  expect(JSON.stringify(choices)).not.toContain("Take");
  const confirm = choices;
  expect(JSON.stringify(confirm)).toContain("Pull goal 1");
  const button = activityButton(confirm, "Confirm");
  await withdraw("wrong", button, "other");
  expect(await env.DB.prepare("SELECT state FROM help_requests").first("state")).toBe(1);
  await repo.reviewRaid({ groupId: 1, changedAt });
  await repo.setRaidStaffMessage(1, "review", changedAt);
  await repo.setCanonicalBoardMessage({ messageId: "canonical", renderedVersion: 0, changedAt });
  messagePatchStatuses.set("canonical", 503);
  const updated = await withdraw("reopen");
  await withdraw("confirm", activityButton(updated, "Confirm"));
  expect(await env.DB.prepare("SELECT state FROM help_requests").first("state")).toBe(3);
  expect(outbound.some((c) => c.method === "PATCH" && c.url.endsWith("/canonical"))).toBe(true);
  expect(outbound.some((c) => c.method === "DELETE" && c.url.endsWith("/review"))).toBe(true);
  messagePatchStatuses.delete("canonical");
  outbound.length = 0;
  for (const minutes of [1, 2])
    await worker.scheduled(
      { scheduledTime: changedAt.getTime() + minutes * 60000 },
      testEnvironment,
    );
  expect(outbound.filter((c) => c.method === "PATCH" && c.url.endsWith("/canonical"))).toHaveLength(
    1,
  );
  expect(outbound.some((c) => c.method === "POST")).toBe(false);
});

it.each(["new", "retired", "conflict", "occupied"])(
  "activity list booking verifies Discord before Twitch and handles a %s login",
  async (scenario) => {
    if (scenario === "occupied")
      await env.DB.exec(
        "INSERT INTO user_mappings(twitch_login,twitch_user_id,created_at,updated_at) VALUES('occupied','third',1,1)",
      );
    if (scenario !== "new")
      await env.DB.exec(
        "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,in_game_name,created_at,updated_at,twitch_link_verified_at) VALUES('twitchviewer','former','other','Old PMC',1,1,1)",
      );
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
            data: { name: "request", type: 1, options: [{ type: 3, name: "mode", value: "pve" }] },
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
      return params.get("redirect_uri") + "?code=example&state=" + params.get("state");
    };
    expect(start.headers.get("location")).toContain("discord.com/oauth2/authorize");
    expect(cookie).toBeTruthy();
    const replies = [
      { access_token: "discord-token" },
      { id: "requester" },
      { access_token: "twitch-token" },
      { data: [{ id: "stable-twitch", login: "twitchviewer" }] },
      {
        data:
          scenario === "occupied"
            ? [
                { id: "stable-twitch", login: "twitchviewer" },
                { id: "former", login: "occupied" },
              ]
            : scenario === "retired"
              ? [{ id: "stable-twitch", login: "twitchviewer" }]
              : [],
      },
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
    if (scenario === "conflict" || scenario === "occupied") {
      expect(result.status).toBe(409);
      expect(await result.text()).toContain("separate");
      expect(
        await env.DB.prepare(
          "SELECT twitch_user_id FROM user_mappings WHERE twitch_login='twitchviewer'",
        ).raw(),
      ).toEqual([["former"]]);
      return;
    }
    expect(result.status).toBe(200);
    if (scenario === "retired") {
      expect(
        await env.DB.prepare(
          "SELECT discord_user_id,in_game_name FROM user_mappings WHERE twitch_login GLOB 'retired-*'",
        ).raw(),
      ).toEqual([["other", "Old PMC"]]);
      expect(
        await env.DB.prepare(
          "SELECT discord_user_id,in_game_name FROM user_mappings WHERE twitch_login='twitchviewer'",
        ).raw(),
      ).toEqual([["requester", null]]);
    }
    expect(requests.map((request) => request.redirect)).toEqual([
      ...(scenario === "new" ? [] : ["manual"]),
      "manual",
      "manual",
      "manual",
      "manual",
    ]);
    expect(
      requests
        .filter((request) => request.method === "POST")
        .map((request) => request.headers.get("content-type")),
    ).toEqual([
      expect.stringContaining("application/x-www-form-urlencoded"),
      expect.stringContaining("application/x-www-form-urlencoded"),
    ]);
    expect(await env.DB.prepare("SELECT 1 FROM help_requests").first()).toBeNull();
    const modal = await worker.fetch(
      await signedRequest(
        context({ type: 3, data: { custom_id: activityButton(prompt, "Continue"), values: [] } }),
      ),
      runtime,
      createExecutionContext(),
    );
    expect(await modal.json()).toMatchObject({
      type: 9,
      data: { custom_id: "request:create:v2:pve" },
    });
    const next = await (await request()).json();
    expect(next).toMatchObject({ type: 9 });
    expect(JSON.stringify(next)).not.toContain("request:twitch-name");
  },
);

it("activity list booking ignores typed logins and blocks stale submission after reset", async () => {
  await env.DB.prepare(
    "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_link_verified_at) VALUES('verified','stable','requester',1,1,1)",
  ).run();
  const submit = async (id: string, map: string) => {
    const execution = createExecutionContext();
    const response = await worker.fetch(
      await signedRequest(requestModal(id, "pve", false, map)),
      testEnvironment,
      execution,
    );
    await waitOnExecutionContext(execution);
    return response.json();
  };
  await submit("once", "woods");
  expect(
    await env.DB.prepare("SELECT twitch_login,twitch_user_id FROM help_requests").first(),
  ).toEqual({ twitch_login: "verified", twitch_user_id: "stable" });
  await env.DB.prepare("UPDATE user_mappings SET twitch_link_verified_at=NULL").run();
  expect(await submit("again", "customs")).toMatchObject({
    type: 4,
    data: { content: expect.stringContaining("/request") },
  });
  expect(await env.DB.prepare("SELECT count(*) AS n FROM help_requests").first("n")).toBe(1);
});

it("activity list reset requires streamer confirmation and revokes pending callbacks but preserves bookings", async () => {
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  await env.DB.prepare(
    "UPDATE user_mappings SET discord_user_id='12345678',twitch_link_verified_at=1",
  ).run();
  await env.DB.prepare(
    "INSERT INTO twitch_link_attempts VALUES('12345678','digest','cookie','exchange',9999999999999)",
  ).run();
  const streamer = config.discord.streamerUserId;
  const directory = await worker.fetch(
    await signedRequest(
      context({
        type: 2,
        channel_id: config.discord.staffChannelId,
        member: { user: { id: streamer, username: "Streamer" }, roles: [] },
        data: { name: "users", type: 1 },
      }),
    ),
    testEnvironment,
    createExecutionContext(),
  );
  expect(JSON.stringify(await directory.json())).toContain('"value":"pull_viewer_1"');
  const detail = await worker.fetch(
    await signedRequest(
      context({
        type: 3,
        channel_id: config.discord.staffChannelId,
        member: { user: { id: streamer, username: "Streamer" }, roles: [] },
        data: { custom_id: "users:v1:detail:pull_viewer_1", values: ["pull_viewer_1"] },
      }),
    ),
    testEnvironment,
    createExecutionContext(),
  );
  const reset = activityButton(await detail.json(), "Reset Twitch link");
  const confirm = activityButton(
    await (await activityInteraction("reset", reset, streamer)).json(),
    "Confirm",
  );
  await activityInteraction("denied", confirm);
  expect(
    await env.DB.prepare("SELECT twitch_link_verified_at FROM user_mappings").first(
      "twitch_link_verified_at",
    ),
  ).toBe(1);
  await activityInteraction("confirm", confirm, streamer);
  expect(
    await env.DB.prepare(
      "SELECT discord_mutation_status status FROM event_receipts WHERE delivery_id='confirm'",
    ).first("status"),
  ).toBe(1);
  expect(
    await env.DB.prepare(
      "SELECT twitch_link_verified_at,discord_user_id FROM user_mappings",
    ).first(),
  ).toEqual({ twitch_link_verified_at: null, discord_user_id: null });
  expect(await env.DB.prepare("SELECT 1 FROM twitch_link_attempts").first()).toBeNull();
  expect(await env.DB.prepare("SELECT state FROM help_requests").first("state")).toBe(1);
});

it.each([200, 429, 503])(
  "updates Seasonal after a PvE Take without waiting for cron (first edit %i)",
  async (status) => {
    const repo = new D1MvpRepository(env.DB);
    await seedVerifiedViewer();
    for (const gameMode of ["pve", "pvp-seasonal"] as const) {
      await repo.createRequest({
        sourcePlatform: "discord",
        sourceDeliveryId: gameMode,
        discordUserId: "requester",
        twitchLogin: "twitchviewer",
        gameMode,
        mapId: "customs",
        objective: "Help",
        inGameName: "Player",
        recipientLimit: 4,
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
        outbound.findLast((c) => c.method === "PATCH" && c.url.endsWith("/" + id))?.body ?? {},
      );
    expect(edited("message-1")).toContain("Manage");
    expect(edited("message-2")).toContain("All requesters are currently occupied or reserved.");
    expect(edits).toBe(status === 200 ? 1 : 2);
  },
);

it.each([4, 5, 10])(
  "keeps the first button with the requester and pages across %i maps",
  async (groups) => {
    const repo = new D1MvpRepository(env.DB);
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
    for (const i of maps.keys()) await createRepositoryRequest(repo, i + 1, maps[i % groups]);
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
        sourcePlatform: "discord",
        sourceDeliveryId: gameMode + mapId,
        discordUserId: "requester",
        twitchLogin: "twitchviewer",
        gameMode,
        mapId,
        objective: "Help",
        inGameName: "Player",
        recipientLimit: 4,
        observedAt: changedAt,
      });
    }
    await activityInteraction("open");
    const actor = config.discord.streamerUserId;
    const pvp = outbound.filter((c) => c.method === "POST")[2]?.body;
    await activityInteraction("take", activityButton(pvp, "Take"), actor, "message-3");
    const latest = (id: number) =>
      outbound.findLast((c) => c.method === "PATCH" && c.url.endsWith("/message-" + id))?.body;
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

it.each([200, 500])(
  "hides activity on review and refreshes siblings without waiting for cron (post %i)",
  async (status) => {
    const repo = new D1MvpRepository(env.DB);
    for (const gameMode of ["pve", "pvp-seasonal", "pvp"] as const)
      await repo.createRequest({
        sourcePlatform: "twitch",
        sourceDeliveryId: gameMode,
        twitchUserId: "owner",
        twitchLogin: "viewer",
        gameMode,
        mapId: "customs",
        objective: "Help",
        recipientLimit: 4,
        observedAt: changedAt,
      });
    await activityInteraction("open");
    createResponseStatus = status;
    const actor = config.discord.streamerUserId;
    const execution = createExecutionContext();
    await worker.fetch(
      await signedRequest(
        context({
          id: "review",
          type: 3,
          channel_id: config.discord.staffChannelId,
          member: { user: { id: actor, username: "Streamer" }, roles: [] },
          data: { custom_id: "board:v7:review", values: ["1"] },
        }),
      ),
      testEnvironment,
      execution,
    );
    await waitOnExecutionContext(execution);
    const edits = () =>
      outbound.filter((c) => c.method === "PATCH" && c.url.includes("/messages/message-"));
    if (status === 500) {
      expect((await repo.getRaid(1))?.staffMessageId).toBeUndefined();
      expect(edits()).toHaveLength(1);
      expect(JSON.stringify(edits())).not.toContain("Take");
      return;
    }
    expect(edits()).toHaveLength(3);
    expect(JSON.stringify(edits())).not.toContain("Take");
    const message = (await repo.getRaid(1))?.staffMessageId;
    expect(message).toBeTruthy();
    expect(outbound.some((c) => c.method === "DELETE" && c.url.endsWith("/" + message))).toBe(
      false,
    );
    const closed = await activityInteraction("close", "raid:v4:cancel:1", actor, message);
    expect(await closed.json()).toMatchObject({ type: 5 });
    expect((await repo.getRaid(1))?.staffMessageId).toBeUndefined();
    expect(edits()).toHaveLength(5);
    for (const id of [2, 3])
      expect(
        JSON.stringify(edits().findLast((c) => c.url.endsWith("/message-" + id))?.body),
      ).toContain("Take");
  },
);

it("drains a Seasonal refresh that was already publishing when PvE was taken", async () => {
  const repo = new D1MvpRepository(env.DB);
  await createRepositoryRequest(repo, 1);
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "seasonal",
    twitchUserId: "pull-twitch-1",
    twitchLogin: "pull_viewer_1",
    gameMode: "pvp-seasonal",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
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
  expect(JSON.stringify(edits.at(-1)?.body)).toContain(
    "All requesters are currently occupied or reserved.",
  );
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
  const repo = new D1MvpRepository(env.DB);
  await createRepositoryRequest(repo, 1);
  await env.DB.prepare("UPDATE help_requests SET source_platform=0,discord_user_id='viewer'").run();
  await env.DB.prepare(
    "INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'viewer',?)",
  )
    .bind(Date.now())
    .run();
  await env.DB.prepare(
    "UPDATE user_mappings SET discord_user_id='viewer',twitch_link_verified_at=1",
  ).run();
  await env.DB.prepare("UPDATE user_mappings SET discord_user_id=NULL").run();
  expect((await repo.getRaid(1))?.members[0]?.skipTwitchCall).toBe(true);
  await activityInteraction("open");
  const board =
    (await env.DB.prepare(
      "SELECT message_id id FROM activity_board_messages WHERE game_mode=2",
    ).first<string>("id")) ?? "";
  const first = outbound.find((c) => JSON.stringify(c.body).includes("PvE"))?.body;
  const actor = config.discord.streamerUserId;
  await activityInteraction("take", activityButton(first, "Take"), actor, board);
  const manage = activityButton(
    outbound.findLast((c) => c.url.endsWith("/" + board))?.body,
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
  const edit = outbound.find((call) => call.method === "PATCH" && call.url.endsWith("/" + board));
  expect(JSON.stringify(edit?.body ?? {})).toContain("activity:take:");
});

const staffRequests = async (
  id: string,
  customId?: string,
  actor = config.discord.streamerUserId,
  mode?: string,
) => (await activityInteraction(id, customId, actor, "private", "requests", mode)).json();

it("keeps Last active on private requests after the one-hour sweep", async () => {
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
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
  const repo = new D1MvpRepository(env.DB);
  await createRepositoryRequest(repo, 1);
  await createRepositoryRequest(repo, 2);
  await env.DB.exec("DELETE FROM recent_activity");
  await activityInteraction("idle");
  expect(JSON.stringify(outbound)).toContain("2 open sherpa requests · 0 ready to take");
  expect(JSON.stringify(outbound)).toContain(
    "No activity detected from available requesters in the last hour.",
  );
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
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 11; i++) await createRepositoryRequest(repo, i);
  await env.DB.exec("UPDATE help_requests SET created_at=10000");
  const first = await staffRequests("first");
  expect(JSON.stringify(first)).toContain("11 open sherpa requests · 0 reserved or in progress");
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

it("rejects a stale confirmation and lets the streamer review and remove a newly reserved request", async () => {
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  const first = await staffRequests("first");
  const confirmation = await staffRequests("confirm", activityButton(first, "Remove"));
  await env.DB.exec("UPDATE raid_groups SET automatic_fill=0");
  const stale = await staffRequests("stale", activityButton(confirmation, "Remove"));
  expect(JSON.stringify(stale)).toContain("changed");
  const page = await staffRequests("review");
  expect(JSON.stringify(page)).toContain("1 open sherpa request · 1 reserved or in progress");
  expect(JSON.stringify(page)).toContain("Pull goal");
  expect(JSON.stringify(page)).toContain("Reserved");
  const again = await staffRequests("again", activityButton(page, "Remove"));
  expect(JSON.stringify(again)).toContain("Reserved");
  const result = await staffRequests("cancel-reserved", activityButton(again, "Remove"));
  expect(JSON.stringify(result)).toContain("0 open sherpa requests · 0 reserved or in progress");
  expect(await env.DB.prepare("SELECT state,current_member_count FROM raid_groups").raw()).toEqual([
    [3, 0],
  ]);
});

it("removes individual assignments without credit and releases the viewer's other request", async () => {
  const repo = new D1MvpRepository(env.DB);
  const requestId = await createRepositoryRequest(repo, 1);
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "sibling",
    twitchUserId: "pull-twitch-1",
    twitchLogin: "pull_viewer_1",
    gameMode: "pve",
    inGameName: "PMC",
    mapId: "woods",
    objective: "Sibling",
    recipientLimit: 4,
    observedAt: new Date(changedAt.getTime() + 2),
  });
  expect(
    await repo.changeAssignment({
      action: "take",
      actor: "guide",
      streamer: true,
      requestId,
      revision: 0,
      recipientLimit: 4,
      now: changedAt.getTime(),
    }),
  ).toBe(true);
  const volunteer = JSON.stringify(await staffRequests("restricted", undefined, "volunteer"));
  expect(volunteer).toContain("With <@guide>");
  expect(volunteer).toContain("Busy elsewhere");
  expect(volunteer).not.toContain("Remove");
  const page = await staffRequests("assigned");
  const confirm = await staffRequests("confirm-assigned", activityButton(page, "Remove"));
  expect(JSON.stringify(confirm)).toContain("With <@guide>");
  const button = activityButton(confirm, "Remove");
  await staffRequests("forged", button, "volunteer");
  const result = await staffRequests("unassign", button);
  expect(JSON.stringify(result)).toContain("1 open sherpa request · 0 reserved or in progress");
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

it("updates an active raid on streamer removal and deletes its details after the final member leaves", async () => {
  const repo = new D1MvpRepository(env.DB);
  await createRepositoryRequest(repo, 1);
  await createRepositoryRequest(repo, 2);
  const group = { groupId: 1, changedAt };
  await repo.reviewRaid(group);
  await repo.setRaidStaffMessage(1, "raid-details", changedAt);
  const reserved = await staffRequests("reviewed");
  expect(JSON.stringify(reserved)).toContain("In review");
  const pending = await staffRequests("pending", activityButton(reserved, "Remove"));
  await repo.startRaid({
    ...group,
    leaderDiscordUserId: "staff",
    leaderType: "streamer",
    requestTwitchCall: false,
  });
  const stale = await staffRequests("changed", activityButton(pending, "Remove"));
  expect(JSON.stringify(stale)).toContain("Nothing was removed");
  expect(JSON.stringify(stale)).toContain("In raid");
  const remove = async (id: string, page: unknown) => {
    const ask = await staffRequests("ask" + id, activityButton(page, "Remove"));
    return staffRequests("remove" + id, activityButton(ask, "Remove"));
  };
  const remaining = await remove("first", stale);
  expect(JSON.stringify(remaining)).toContain("1 open sherpa request · 1 reserved or in progress");
  expect((await repo.getRaid(1))?.members.map((m) => m.requestId)).toEqual([2]);
  expect(outbound.some((c) => c.method === "PATCH" && c.url.endsWith("/raid-details"))).toBe(true);
  await remove("last", remaining);
  expect(outbound.some((c) => c.method === "DELETE" && c.url.endsWith("/raid-details"))).toBe(true);
  expect(await env.DB.prepare("SELECT state,current_member_count FROM raid_groups").raw()).toEqual([
    [3, 0],
  ]);
  expect(
    await env.DB.prepare("SELECT helped_requests FROM staff_statistics_summary").first(
      "helped_requests",
    ),
  ).toBe(0);
});

it("rejects incomplete or malformed private review controls before a removal", async () => {
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  for (const control of [
    "requests:2:remove:0:0:1:",
    "requests:2:remove::0:1:0",
    "requests:2:remove:0:0:1:0",
    "requests:2:remove:0:0:1:0:6",
    "requests:2:ask:0:0:1:0:0",
    "requests:2:next",
    "requests:2:prev:1:1:1",
    "requests:2:first:1:1",
  ]) {
    const response = await staffRequests("malformed-" + control, control);
    expect(response).toMatchObject({ type: 4, data: { content: "Open /requests again." } });
  }
  expect(await env.DB.prepare("SELECT state FROM help_requests").first("state")).toBe(1);
});

it("keeps the previous page's last request when Next becomes empty concurrently", async () => {
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 11; i++) await createRepositoryRequest(repo, i);
  const first = await staffRequests("nav");
  await env.DB.prepare("UPDATE help_requests SET state=3 WHERE id=11").run();
  const current = await staffRequests("next-empty", activityButton(first, "Next"));
  expect(JSON.stringify(current)).toContain("Pull goal 10");
  expect(JSON.stringify(current).match(/"label":"Remove"/g)).toHaveLength(10);
});

it("fits ten escaped goals, pages both ways, and lets activity change during confirmation", async () => {
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 12; i++) await createRepositoryRequest(repo, i);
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
  await env.DB.exec("UPDATE recent_activity SET last_active_at=last_active_at+1000");
  const result = await staffRequests("remove", activityButton(confirmation, "Remove"));
  expect(JSON.stringify(result)).toContain("Request removed.");
  expect(JSON.stringify(result).match(/"label":"Remove"/g)).toHaveLength(1);
  expect(await env.DB.prepare("SELECT id FROM help_requests WHERE state=3").raw()).toEqual([[11]]);
});
