import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { type CommunityConfig, validateCommunityConfig } from "../../src/config/community";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import type { CloudflareEnvironment } from "../../src/infrastructure/cloudflare/environment";
import { testCommunityConfig } from "../fixtures/community";
import { seedUserMapping } from "../fixtures/user-mapping";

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
    observedAt: new Date(changedAt.getTime() + index),
  });
  return created.request.id;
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
    "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_link_verified_at) VALUES('twitchviewer','stable-viewer','requester',1,1,1)",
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
        content: "Your help request for PvE · Customs is open. Use `/queue` to check it.",
      },
    });
    const duplicate = await worker.fetch(
      await signedRequest(requestModal("create-request")),
      testEnvironment,
      createExecutionContext(),
    );
    expect(await duplicate.json()).toMatchObject({
      data: {
        content: "Your help request for PvE · Customs is open. Use `/queue` to check it.",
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
        expect.stringContaining("is open"),
        expect.stringContaining("No new request was created"),
      ]),
    );
    expect(
      await env.DB.prepare("SELECT count(*) AS total FROM help_requests WHERE state=1").first(
        "total",
      ),
    ).toBe(1);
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
        content: "Open request: PvE · Customs.",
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
it.each(["request", "link-twitch"])(
  "requires authorization despite a manual mapping for %s",
  async (name) => {
    await seedUserMapping({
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
  const actions = ["eft"] as const;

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
  const latest = () => outbound.findLast((call) => call.url.endsWith(`/${boardId}`))?.body;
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

it("rejects stale Take and Ping controls after a Twitch-only account retires", async () => {
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  await activityInteraction("open");
  const actor = config.discord.streamerUserId;
  const take = activityButton(outbound.find((call) => call.method === "POST")?.body, "Take");
  await env.DB.prepare("UPDATE user_mappings SET twitch_login='retired-0123456789abcdef'").run();
  const refused = await activityInteraction("retired-take", take, actor);
  expect(JSON.stringify(await refused.json())).toContain("Twitch account is retired");
  expect(
    await env.DB.prepare("SELECT taken_by_discord_user_id FROM help_requests").first(
      "taken_by_discord_user_id",
    ),
  ).toBeNull();

  // An older assignment can still be managed after its account or map leaves the catalog.
  await env.DB.prepare(
    "UPDATE help_requests SET taken_by_discord_user_id=?,action_revision=1,map_id='past-map'",
  )
    .bind(actor)
    .run();
  const manage = await activityInteraction("retired-manage", "activity:manage:1:1", actor);
  const panel = JSON.stringify(await manage.json());
  expect(panel).toContain("Retired account");
  expect(panel).toContain("Unknown map");
  const ping = await activityInteraction("retired-ping", "activity:ping:1:1:confirm:old", actor);
  expect(JSON.stringify(await ping.json())).toContain("Twitch account is retired");
});

it("refuses a volunteer Take for Twitch-only bookings and explains lost assignment races", async ({
  onTestFinished,
}) => {
  onTestFinished(async () => {
    await env.DB.exec("DROP TRIGGER IF EXISTS lost_update");
  });
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  await activityInteraction("open");
  const latest = () =>
    outbound.findLast(
      (call) =>
        call.url.endsWith("/message-1") ||
        (call.method === "POST" && JSON.stringify(call.body).includes("PvE")),
    )?.body;
  const take = activityButton(latest(), "Take");
  const refused = await activityInteraction("refused", take);
  expect(JSON.stringify(await refused.json())).toContain("Only the streamer");
  const actor = config.discord.streamerUserId;
  await activityInteraction("claim", take, actor);
  const manage = activityButton(latest(), "Manage");
  const panel = await (await activityInteraction("panel", manage, actor)).json();
  await env.DB.prepare(
    "CREATE TRIGGER lost_update BEFORE UPDATE ON help_requests BEGIN SELECT RAISE(IGNORE); END",
  ).run();
  const unknown = await activityInteraction(
    "unknown",
    manage.replace(":manage:", ":unknown:"),
    actor,
  );
  expect(JSON.stringify(await unknown.json())).toContain("Use the current activity board");
  const staleTake = await activityInteraction("taken", manage.replace(":manage:", ":take:"), actor);
  expect(JSON.stringify(await staleTake.json())).toContain("Use the current activity board");
  const release = await activityInteraction("lost", activityButton(panel, "Release"), actor);
  expect(JSON.stringify(await release.json())).toContain("Use the current activity board");
  expect(
    await env.DB.prepare("SELECT taken_by_discord_user_id FROM help_requests").first(
      "taken_by_discord_user_id",
    ),
  ).toBe(actor);
});

it("activity list takes silently and allows only the leader to manage without an override", async () => {
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
  await env.DB.exec("UPDATE user_mappings SET in_game_name='UpdatedPMC'");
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
  expect(calls()[0]?.body).toMatchObject({ allowed_mentions: { parse: [], users: ["12345678"] } });
  expect(calls()[0]?.body.content).toContain("<@volunteer>");
  expect(calls()[0]?.body.content).toContain(
    "PvE · The Lab. Bring: Each player: TerraGroup Labs access keycard.",
  );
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

it("keeps /cancel private and checks the owner", async () => {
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
  await env.DB.prepare(
    "CREATE TRIGGER lost_withdraw BEFORE UPDATE ON help_requests BEGIN SELECT RAISE(IGNORE); END",
  ).run();
  expect(JSON.stringify(await withdraw("lost", button))).toContain("Your requests changed");
  await env.DB.exec("DROP TRIGGER lost_withdraw");
  const updated = await withdraw("reopen");
  await withdraw("confirm", activityButton(updated, "Confirm"));
  expect(await env.DB.prepare("SELECT state FROM help_requests").first("state")).toBe(3);
});

it.each(["new", "retired", "conflict", "occupied", "assigned"])(
  "activity list booking verifies Discord before Twitch and handles the %s login case",
  async (scenario) => {
    if (scenario === "occupied")
      await env.DB.exec(
        "INSERT INTO user_mappings(twitch_login,twitch_user_id,created_at,updated_at) VALUES('occupied','third',1,1)",
      );
    if (scenario === "assigned") {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at)
            VALUES('manual',NULL,'requester',1,1),('twitchviewer','stable-twitch',NULL,1,1)`),
        env.DB.prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,discord_user_id,twitch_user_id,twitch_login,in_game_name,map_id,objective,state,created_at,updated_at,taken_by_discord_user_id)
            VALUES(0,'first','requester',NULL,'manual','PMC','woods','Help',1,1,1,'lead'),
                  (1,'second',NULL,'stable-twitch','twitchviewer','PMC','customs','Help',1,1,1,'other')`),
      ]);
    } else if (scenario !== "new")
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
      return `${params.get("redirect_uri")}?code=example&state=${params.get("state")}`;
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
    if (scenario === "assigned") {
      expect(result.status).toBe(409);
      expect(await result.text()).toContain(
        "Both accounts have assigned requests. Ask the streamer to release one",
      );
      expect(
        await env.DB.prepare(
          "SELECT taken_by_discord_user_id FROM help_requests ORDER BY id",
        ).raw(),
      ).toEqual([["lead"], ["other"]]);
      return;
    }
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
  await env.DB.prepare("DELETE FROM recent_activity").run();
  expect(await submit("again", "customs")).toMatchObject({
    type: 4,
    data: { content: expect.stringContaining("/request") },
  });
  expect(await env.DB.prepare("SELECT count(*) FROM recent_activity").first("count(*)")).toBe(0);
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
  const repo = new D1MvpRepository(env.DB);
  for (let i = 1; i <= 11; i++) await createRepositoryRequest(repo, i);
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
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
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
  await createRepositoryRequest(new D1MvpRepository(env.DB), 1);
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
