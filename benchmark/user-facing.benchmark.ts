import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { createWorker } from "../src";
import type { CommunityConfig } from "../src/config/community";
import { TARKOV_MAPS } from "../src/domain/maps/catalog";
import {
  D1Metrics,
  type D1StatementUsage,
  instrumentD1Database,
} from "../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../src/infrastructure/cloudflare/d1-mvp-repository";
import type { CloudflareEnvironment } from "../src/infrastructure/cloudflare/environment";
import { testCommunityConfig } from "../test/fixtures/community";
import {
  BENCHMARK_SAMPLE_OVERRIDE,
  BENCHMARK_SAMPLES,
  BENCHMARK_SCALES,
  BENCHMARK_SCALES_BY_OPERATION,
  BENCHMARK_WARMUPS,
  FOCUSED_D1_OPERATION_IDS,
  type UserOperationId,
} from "./contract";
import { aggregateMeasurements, assertStableCost, type OperationMeasurement } from "./statistics";
import {
  discordContext,
  discordRequestModal,
  encodeHex,
  OPERATION_PREFIX,
  prepareStatisticsSeed,
  queueRequestId,
  resetOperationFixture,
  runWorkerRequest,
  type SeedState,
  seedDatabase,
  seedExpiredReceiptBacklog,
  seedOperationBookings,
  seedOperationMapping,
  signedDiscordRequest,
  signedTwitchRequest,
} from "./support";

interface ExternalCall {
  method: string;
  url: string;
  body: string;
}

type PreparedOperation = (
  | { request: Request; execute?: never }
  | {
      execute(
        worker: ReturnType<typeof createWorker>,
        environment: CloudflareEnvironment,
      ): Promise<{ response: Response; wallMs: number }>;
    }
) & {
  verify(response: Response): Promise<void> | void;
};

function groupStatementUsage(
  statements: readonly Readonly<D1StatementUsage>[],
): NonNullable<OperationMeasurement["statementGroups"]> {
  const groups: NonNullable<OperationMeasurement["statementGroups"]> = {};
  for (const statement of statements) {
    const key = statement.queryId;
    const group = groups[key] ?? { statements: 0, rowsRead: 0, rowsWritten: 0 };
    group.statements += statement.statements;
    group.rowsRead += statement.rowsRead;
    group.rowsWritten += statement.rowsWritten;
    groups[key] = group;
  }
  return groups;
}

function withoutStatementGroups(measurement: OperationMeasurement): OperationMeasurement {
  return {
    wallMs: measurement.wallMs,
    d1DurationMs: measurement.d1DurationMs,
    bindingCalls: measurement.bindingCalls,
    statements: measurement.statements,
    rowsRead: measurement.rowsRead,
    rowsWritten: measurement.rowsWritten,
  };
}

interface OperationDefinition {
  id: UserOperationId;
  label: string;
  prepare(seed: SeedState, sample: number): Promise<PreparedOperation>;
}

class DiscordMock implements Pick<Fetcher, "fetch"> {
  readonly calls: ExternalCall[] = [];
  #sequence = 0;

  reset(): void {
    this.calls.length = 0;
    this.#sequence = 0;
  }

  async fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "discord.benchmark.invalid") {
      throw new Error(`Unexpected Discord network request: ${request.url}`);
    }
    if (url.pathname.endsWith("/threads/active")) return Response.json({ threads: [] });
    if (url.pathname.endsWith("/channels")) return Response.json([]);
    const body =
      request.method === "POST" || request.method === "PATCH" ? await request.text() : "";
    this.calls.push({ method: request.method, url: request.url, body });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const pathMessageId = /\/messages\/([^/]+)$/.exec(url.pathname)?.[1];
    const id = pathMessageId ?? `${OPERATION_PREFIX}message-${++this.#sequence}`;
    return Response.json({ id });
  }
}

async function responseText(response: Response): Promise<string> {
  return JSON.stringify(await response.json());
}

async function runConcurrentWorkerRequests(
  worker: ReturnType<typeof createWorker>,
  environment: CloudflareEnvironment,
  requests: readonly Request[],
): Promise<{ response: Response; wallMs: number }> {
  const startedAt = performance.now();
  const executions = await Promise.all(
    requests.map((request) => runWorkerRequest(worker, environment, request)),
  );
  const response = executions[0]?.response;
  if (response === undefined) throw new Error("Concurrent benchmark requires one request.");
  return {
    response,
    wallMs: Number(Math.max(0, performance.now() - startedAt).toFixed(3)),
  };
}

function operationDefinitions(input: {
  config: CommunityConfig;
  privateKey: CryptoKey;
  discordMock: DiscordMock;
  twitchCalls: ExternalCall[];
}): OperationDefinition[] {
  const { config, privateKey, discordMock, twitchCalls } = input;
  const streamerId = config.discord.streamerUserId;
  const command = async (details: {
    id: string;
    name: string;
    userId: string;
    staff?: boolean;
    options?: unknown[];
  }) =>
    signedDiscordRequest(
      privateKey,
      discordContext(config, {
        id: details.id,
        type: 2,
        userId: details.userId,
        ...(details.staff === undefined ? {} : { staff: details.staff }),
        data: {
          type: 1,
          name: details.name,
          ...(details.options === undefined ? {} : { options: details.options }),
        },
      }),
    );
  const component = async (details: { id: string; customId: string; messageId?: string }) =>
    signedDiscordRequest(
      privateKey,
      discordContext(config, {
        id: details.id,
        type: 3,
        userId: streamerId,
        staff: true,
        ...(details.messageId === undefined ? {} : { messageId: details.messageId }),
        data: { custom_id: details.customId },
      }),
    );
  const twitch = (details: {
    text: string;
    deliveryId: string;
    twitchUserId: string;
    twitchLogin: string;
  }) =>
    signedTwitchRequest({
      ...details,
      eventSubSecret: "benchmark-eventsub-secret-is-long-enough",
      broadcasterUserId: config.twitch.broadcasterUserId,
    });
  const allBookings = async (
    scenario: "busy" | "return" | "take" | "release",
    sample: number,
  ): Promise<PreparedOperation> => {
    await seedOperationMapping({
      suffix: "busy",
      discordUserId: "busy-discord",
      twitchUserId: "busy-twitch",
    });
    const bookings =
      await env.DB.prepare(`INSERT INTO help_requests(source_delivery_id,discord_user_id,in_game_name,game_mode,map_id,objective,state,created_at,updated_at)
      SELECT 'busy-'||m.value||'-'||modes.value,'busy-discord','Player',modes.value,m.value,'Extract',1,1,1
      FROM json_each(?) m CROSS JOIN json_each('[0,1,2]') modes RETURNING id,game_mode`)
        .bind(JSON.stringify(TARKOV_MAPS.map((map) => map.id)))
        .all<{ id: number; game_mode: number }>();
    const selected = bookings.results.at(-1);
    if (!selected) throw new Error("Missing bookings");
    const assigned = scenario === "busy" || scenario === "release";
    if (scenario === "take" || scenario === "release") {
      await env.DB.prepare("UPDATE users SET last_active_at=? WHERE twitch_user_id='busy-twitch'")
        .bind(Date.now() - (scenario === "release" ? 3_660_000 : 0))
        .run();
    }
    if (assigned) {
      expect(
        await new D1MvpRepository(env.DB).changeAssignment({
          action: "take",
          requestId: selected.id,
          revision: 0,
          actor: streamerId,
          streamer: true,
          now: Date.now(),
        }),
      ).toBe(true);
    }
    await env.DB.prepare(
      "UPDATE activity_board_messages SET message_id='staff'||game_mode,version=1,rendered=1",
    ).run();
    const chat = scenario === "busy" || scenario === "return";
    const deliveryId = `${OPERATION_PREFIX}all-${scenario}-${sample}`;
    return {
      request: chat
        ? await twitch({
            text: "hello",
            deliveryId,
            twitchUserId: "busy-twitch",
            twitchLogin: "op_busy",
          })
        : await component({
            id: deliveryId,
            customId: `activity:${scenario}:${selected.id}:${assigned ? 1 : 0}`,
            messageId: `staff${selected.game_mode}`,
          }),
      async verify(response) {
        expect(response.status).toBe(chat ? 204 : 200);
        const expected = {
          busy: [0, 1, 1],
          return: [TARKOV_MAPS.length * 3, 0, 3],
          take: [0, 1, 0],
          release: [0, 0, 0],
        };
        expect(
          await env.DB.prepare(`SELECT (SELECT sum(available_count) FROM activity_board_messages),count(taken_by_discord_user_id),
          (SELECT count(*) FROM activity_board_messages WHERE version>rendered)
          FROM help_requests WHERE discord_user_id='busy-discord'`).raw(),
        ).toEqual([expected[scenario]]);
      },
    };
  };
  const queueDefinitions = (platform: "discord" | "twitch") =>
    ([10, 50, 90] as const).map<OperationDefinition>((percentile) => ({
      id: `${platform}.queue.p${percentile}`,
      label: `${platform === "discord" ? "Discord /queue" : "Twitch !queue"} at p${percentile}`,
      async prepare(seed, sample) {
        const requestId = queueRequestId(seed.scale, percentile);
        const interactionId = `${OPERATION_PREFIX}${platform}-queue-p${percentile}-${sample}`;
        const request =
          platform === "discord"
            ? await command({
                id: interactionId,
                name: "queue",
                userId: `bench-discord-${requestId}`,
              })
            : await twitch({
                text: "!queue",
                deliveryId: interactionId,
                twitchUserId: `bench-twitch-${requestId}`,
                twitchLogin: `bench_${String(requestId).padStart(6, "0")}`,
              });
        return {
          request,
          async verify(response) {
            expect(response.status).toBe(platform === "discord" ? 200 : 204);
            const expectedQueueText = "Open request:";
            if (platform === "discord") {
              expect(await responseText(response)).toContain("Your open requests");
              expect(
                await env.DB.prepare(
                  "SELECT 1 AS active FROM users WHERE last_active_at IS NOT NULL AND discord_user_id=?",
                )
                  .bind(`bench-discord-${requestId}`)
                  .first("active"),
              ).toBe(1);
            } else {
              expect(twitchCalls.at(-1)?.body).toContain(expectedQueueText);
            }
          },
        };
      },
    }));

  return [
    {
      id: "discord.help",
      label: "Discord /help for an active requester",
      async prepare(_seed, sample) {
        return {
          request: await command({
            id: `${OPERATION_PREFIX}help-${sample}`,
            name: "help",
            userId: "bench-discord-1",
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("How to get help");
          },
        };
      },
    },
    {
      id: "discord.transfer.preview",
      label: "Staff /transfer search by EFT name and preview",
      async prepare(seed, sample) {
        await seedOperationBookings({ seed, suffix: "old", bookingCount: 1 });
        const data = {
          name: "transfer",
          type: 1,
          options: [
            { name: "from", type: 3, value: "Benchmark PMC 1" },
            { name: "to", type: 6, value: "200" },
          ],
          resolved: {
            users: { "200": { id: "200", username: "New" } },
            members: { "200": { roles: [] } },
          },
        };
        return {
          request: await signedDiscordRequest(
            privateKey,
            discordContext(config, {
              type: 2,
              staff: true,
              id: `${OPERATION_PREFIX}transfer-${sample}`,
              userId: streamerId,
              data,
            }),
          ),
          async verify(response) {
            expect(await responseText(response)).toContain("transfer:move:");
          },
        };
      },
    },
    {
      id: "discord.request.form.prefilled",
      label: "Discord /request prefilled form",
      async prepare(seed, sample) {
        const userId = `${OPERATION_PREFIX}discord-prefilled-1`;
        await seedOperationBookings({ seed, suffix: "prefilled", bookingCount: 1 });
        return {
          request: await command({
            id: `${OPERATION_PREFIX}discord-form-${sample}`,
            name: "request",
            userId,
            options: [{ name: "mode", type: 3, value: "pve" }],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const body = await responseText(response);
            expect(body).not.toContain("request:twitch-name");
            expect(body).toContain("Benchmark PMC");
          },
        };
      },
    },
    {
      id: "discord.request.submit.created",
      label: "Discord request submission (created)",
      async prepare(_seed, sample) {
        const userId = `${OPERATION_PREFIX}discord-created`;
        await seedOperationMapping({ suffix: "discord_created", discordUserId: userId });
        return {
          request: await signedDiscordRequest(
            privateKey,
            discordRequestModal(config, {
              id: `${OPERATION_PREFIX}discord-created-${sample}`,
              userId,
              twitchLogin: "op_discord_created",
            }),
          ),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(await responseText(response)).toContain("is open");
            const row = await env.DB.prepare(
              `SELECT state,taken_by_discord_user_id FROM help_requests WHERE discord_user_id='${userId}'`,
            ).first<{ state: number; taken_by_discord_user_id: string | null }>();
            expect(row).toEqual({ state: 1, taken_by_discord_user_id: null });
          },
        };
      },
    },
    {
      id: "discord.request.submit.repeat",
      label: "Discord request submission (repeat)",
      async prepare(seed, sample) {
        await seedOperationBookings({
          seed,
          suffix: "discord_already",
          bookingCount: 1,
        });
        return {
          request: await signedDiscordRequest(
            privateKey,
            discordRequestModal(config, {
              id: `${OPERATION_PREFIX}discord-already-${sample}`,
              userId: `${OPERATION_PREFIX}discord-discord_already-1`,
              twitchLogin: "op_discord_already_1",
            }),
          ),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(await responseText(response)).toContain("is open");
          },
        };
      },
    },
    {
      id: "discord.request.submit.exact-replay",
      label: "Discord request submission (exact delivery replay)",
      async prepare(seed) {
        await seedOperationBookings({
          seed,
          suffix: "discord_replay",
          bookingCount: 1,
        });
        return {
          request: await signedDiscordRequest(
            privateKey,
            discordRequestModal(config, {
              id: "bench-op-seed-discord_replay-1",
              userId: `${OPERATION_PREFIX}discord-discord_replay-1`,
              twitchLogin: "op_discord_replay_1",
            }),
          ),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(await responseText(response)).toContain("Already received");
          },
        };
      },
    },
    ...queueDefinitions("discord"),
    {
      id: "discord.activity.open",
      label: "Discord /activity with ten visible requests",
      async prepare(_seed, sample) {
        await env.DB.prepare(
          "UPDATE users SET last_active_at=? WHERE discord_user_id IN (SELECT discord_user_id FROM help_requests WHERE id<=10)",
        )
          .bind(Date.now())
          .run();
        return {
          request: await command({
            id: `${OPERATION_PREFIX}activity-${sample}`,
            name: "activity",
            staff: true,
            userId: streamerId,
          }),
          verify(response) {
            expect(response.status).toBe(200);
            expect(discordMock.calls.filter((c) => c.method === "POST")).toHaveLength(3);
            expect(JSON.stringify(discordMock.calls).match(/activity:take:/g)).toHaveLength(10);
          },
        };
      },
    },
    {
      id: "discord.requests.page",
      label: "Discord /requests deep page with tied creation times",
      async prepare(seed, sample) {
        const anchor = Math.floor(seed.scale * 0.7);
        const time = await env.DB.prepare(
          "SELECT created_at FROM help_requests WHERE id=1",
        ).first<number>("created_at");
        return {
          request: await component({
            id: `${OPERATION_PREFIX}requests-${sample}`,
            customId: `requests:2:next:${time}:${anchor}`,
          }),
          async verify(response) {
            const text = await responseText(response);
            expect(text.match(/requests:2:ask:/g)).toHaveLength(10);
          },
        };
      },
    },
    {
      id: "discord.requests.remove",
      label: "Streamer confirms removal and refills /requests",
      async prepare(seed, sample) {
        const id = await seedOperationBookings({
          seed,
          suffix: "remove",
          bookingCount: 1,
        });
        return {
          request: await component({
            id: `${OPERATION_PREFIX}remove-${sample}`,
            customId: `requests:2:remove:0:0:${id}:0`,
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("Request removed.");
          },
        };
      },
    },
    {
      id: "discord.activity.take",
      label: "Discord Take and publish the updated activity list",
      async prepare(seed, sample) {
        const id = await seedOperationBookings({
          seed,
          suffix: "take",
          bookingCount: 3,
        });
        await env.DB.prepare(
          "UPDATE users SET last_active_at=? WHERE discord_user_id LIKE 'bench-op-discord-take-%'",
        )
          .bind(Date.now())
          .run();
        await env.DB.prepare(
          "UPDATE activity_board_messages SET message_id='activity',version=1,rendered=1 WHERE game_mode=2",
        ).run();
        return {
          request: await component({
            id: `${OPERATION_PREFIX}take-${sample}`,
            customId: `activity:take:${id}:0`,
            messageId: "activity",
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(
              await env.DB.prepare(
                "SELECT taken_by_discord_user_id leader FROM help_requests WHERE id=?",
              )
                .bind(id)
                .first("leader"),
            ).toBe(streamerId);
            expect(
              await env.DB.prepare(
                "SELECT version=rendered AS published FROM activity_board_messages WHERE game_mode=2",
              ).first("published"),
            ).toBe(1);
          },
        };
      },
    },
    {
      id: "discord.queue.cancel",
      label: "Discord /queue cancellation confirmation",
      async prepare(seed, sample) {
        const id = await seedOperationBookings({ seed, suffix: "withdraw", bookingCount: 1 });
        return {
          request: await signedDiscordRequest(
            privateKey,
            discordContext(config, {
              id: `${OPERATION_PREFIX}cancel-${sample}`,
              type: 3,
              userId: `${OPERATION_PREFIX}discord-withdraw-1`,
              data: { custom_id: `queue:cancel:${id}:0` },
            }),
          ),
          async verify(response) {
            expect(await responseText(response)).toContain("Request canceled.");
          },
        };
      },
    },
    {
      id: "twitch.activity",
      label: "Twitch activity on an open booking",
      async prepare(_seed, sample) {
        return {
          request: await twitch({
            text: "hello",
            deliveryId: `${OPERATION_PREFIX}chat-${sample}`,
            twitchUserId: "bench-twitch-1",
            twitchLogin: "bench_000001",
          }),
          async verify(response) {
            expect(response.status).toBe(204);
            expect(
              await env.DB.prepare(
                "SELECT available_count visible FROM activity_board_messages WHERE game_mode=2",
              ).first("visible"),
            ).toBe(1);
          },
        };
      },
    },
    ...(
      [
        ["twitch.activity.busy", "busy"],
        ["twitch.activity.return", "return"],
        ["discord.activity.take.all", "take"],
        ["discord.activity.release.all", "release"],
      ] as const
    ).map<OperationDefinition>(([id, scenario]) => ({
      id,
      label: `All maps and modes · ${scenario}`,
      prepare: (_seed, sample) => allBookings(scenario, sample),
    })),
    {
      id: "discord.link.self",
      label: "Discord /link-twitch self-link",
      async prepare(_seed, sample) {
        const userId = `${OPERATION_PREFIX}discord-link-self`;
        await env.DB.prepare("INSERT INTO users(discord_user_id) VALUES(?)").bind(userId).run();
        return {
          request: await command({
            id: `${OPERATION_PREFIX}discord-link-${sample}`,
            name: "link-twitch",
            userId,
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("Connect Twitch");
            expect(
              await env.DB.prepare("SELECT discord_user_id FROM twitch_link_attempts").first(
                "discord_user_id",
              ),
            ).toBe(userId);
          },
        };
      },
    },
    {
      id: "twitch.queue.exact-replay",
      label: "Twitch !queue (exact completed delivery replay)",
      async prepare(_seed, sample) {
        const deliveryId = `${OPERATION_PREFIX}twitch-replay-${sample}`;
        const request = await twitch({
          text: "!queue",
          deliveryId,
          twitchUserId: `${OPERATION_PREFIX}twitch-replay`,
          twitchLogin: "op_twitch_replay",
        });
        return {
          async execute(worker, environment) {
            // Produce a real completed receipt outside the measured replay.
            const first = await runWorkerRequest(
              worker,
              { ...environment, DB: env.DB },
              request.clone(),
            );
            expect(first.response.status).toBe(204);
            expect(twitchCalls.filter((call) => call.url.includes("/chat/messages"))).toHaveLength(
              1,
            );
            twitchCalls.length = 0;
            return runWorkerRequest(worker, environment, request);
          },
          verify(response) {
            expect(response.status).toBe(204);
            expect(twitchCalls).toHaveLength(0);
          },
        };
      },
    },
    {
      id: "twitch.queue.concurrent-exact-10",
      label: "Ten overlapping copies of one Twitch queue delivery",
      async prepare(_seed, sample) {
        const request = await twitch({
          text: "!queue",
          deliveryId: `${OPERATION_PREFIX}twitch-overlap-${sample}`,
          twitchUserId: `${OPERATION_PREFIX}twitch-overlap`,
          twitchLogin: "op_twitch_overlap",
        });
        const requests = Array.from({ length: 10 }, () => request.clone());
        return {
          execute: (worker, environment) =>
            runConcurrentWorkerRequests(worker, environment, requests),
          async verify(response) {
            expect(response.status).toBe(204);
            await expect(
              env.DB.prepare(
                `SELECT count(*) AS count FROM help_requests
WHERE discord_user_id=(SELECT discord_user_id FROM users WHERE twitch_user_id=?) AND state=1`,
              )
                .bind(`${OPERATION_PREFIX}twitch-overlap`)
                .first(),
            ).resolves.toEqual({ count: 0 });
            expect(twitchCalls.filter((call) => call.url.includes("/chat/messages"))).toHaveLength(
              1,
            );
          },
        };
      },
    },
    {
      id: "twitch.queue.expired-receipts",
      label: "Twitch !queue leaves expired receipts for cron",
      async prepare(_seed, sample) {
        await seedExpiredReceiptBacklog(600);
        return {
          request: await twitch({
            text: "!queue",
            deliveryId: `${OPERATION_PREFIX}twitch-queue-expired-${sample}`,
            twitchUserId: `${OPERATION_PREFIX}twitch-queue-expired`,
            twitchLogin: "op_twitch_queue_expired",
          }),
          async verify(response) {
            expect(response.status).toBe(204);
            const remaining = await env.DB.prepare(
              `SELECT count(*) AS count FROM event_receipts
               WHERE delivery_id LIKE 'bench-op-expired-%'`,
            ).first<{ count: number }>();
            expect(remaining?.count).toBe(600);
          },
        };
      },
    },
    {
      id: "scheduled.receipts",
      label: "Scheduled cleanup with 600 expired receipts",
      async prepare() {
        await seedExpiredReceiptBacklog(600);
        return {
          async execute(worker, environment) {
            const start = performance.now();
            await worker.scheduled({ scheduledTime: Date.now() }, environment);
            return {
              response: new Response(null, { status: 204 }),
              wallMs: performance.now() - start,
            };
          },
          async verify() {
            expect(
              await env.DB.prepare(
                "SELECT count(*) FROM event_receipts WHERE delivery_id LIKE 'bench-op-expired-%'",
              ).first("count(*)"),
            ).toBe(500);
          },
        };
      },
    },
    ...queueDefinitions("twitch"),
    {
      id: "discord.stats.all-time",
      label: "Discord /stats all-time snapshot",
      async prepare(seed, sample) {
        if (sample === 0) await prepareStatisticsSeed(seed, streamerId);
        return {
          request: await command({
            id: `${OPERATION_PREFIX}stats-${sample}`,
            name: "stats",
            userId: streamerId,
            staff: true,
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const body = await responseText(response);
            expect(body).toContain("All-time sherpa statistics");
            expect(body).toContain(`Submitted: ${seed.scale}`);
            expect(body).toContain(streamerId);
            expect(body).toContain("bench-leader");
            expect(body).toContain("more leaders");
          },
        };
      },
    },
    {
      id: "operator.status",
      label: "Operator /internal/status",
      prepare() {
        return Promise.resolve({
          request: new Request("https://benchmark.invalid/internal/status", {
            headers: {
              Authorization: `Bearer ${String((env as CloudflareEnvironment).SPIKE_DIAGNOSTICS_TOKEN)}`,
            },
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(await responseText(response)).toContain("stableIdentityRepairCount");
          },
        });
      },
    },
  ];
}

async function seedCounts(seed: SeedState) {
  const result = await env.DB.batch<Record<string, number>>([
    env.DB.prepare("SELECT count(*) AS count FROM users"),
    env.DB.prepare("SELECT count(*) AS count FROM help_requests WHERE state IN (0, 1)"),
    env.DB.prepare("SELECT count(*) AS count FROM event_receipts"),
  ]);
  const count = (index: number) => Number(result[index]?.results[0]?.count ?? 0);
  expect(count(0)).toBe(seed.scale);
  expect(count(1)).toBe(seed.scale);
  expect(count(2)).toBe(seed.scale);
  return {
    scale: seed.scale,
    userMappings: count(0),
    activeRequests: count(1),
    receipts: count(2),
    databaseBytes: seed.databaseBytes,
  };
}

it("benchmarks every selected user-facing operation with fully local D1", async () => {
  const emitResult = console.log.bind(console);
  const diagnostics = [
    vi.spyOn(console, "log").mockImplementation(() => undefined),
    vi.spyOn(console, "info").mockImplementation(() => undefined),
    vi.spyOn(console, "warn").mockImplementation(() => undefined),
    vi.spyOn(console, "error").mockImplementation(() => undefined),
  ];
  const twitchCalls: ExternalCall[] = [];
  const twitchFetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "twitch.benchmark.invalid") {
      throw new Error(`Unexpected network request: ${request.url}`);
    }
    twitchCalls.push({ method: request.method, url: request.url, body: await request.text() });
    if (url.pathname.endsWith("/validate")) {
      return Response.json({
        client_id: testCommunityConfig.twitch.clientId,
        user_id: testCommunityConfig.twitch.botUserId,
        expires_in: 3600,
      });
    }
    return Response.json({
      data: [{ message_id: `${OPERATION_PREFIX}twitch-message`, is_sent: true }],
    });
  });
  try {
    const keyPair = (await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const config: CommunityConfig = {
      ...testCommunityConfig,
      discord: {
        ...testCommunityConfig.discord,
        publicKey: encodeHex(
          (await crypto.subtle.exportKey("raw", keyPair.publicKey)) as ArrayBuffer,
        ),
      },
    };
    const worker = createWorker(config);
    const discordMock = new DiscordMock();
    const definitions = operationDefinitions({
      config,
      privateKey: keyPair.privateKey,
      discordMock,
      twitchCalls,
    });
    const results: Array<{
      id: UserOperationId;
      label: string;
      scale: number;
      samples: OperationMeasurement[];
      aggregate: ReturnType<typeof aggregateMeasurements>;
      statementGroups?: OperationMeasurement["statementGroups"];
    }> = [];
    const benchmarkScale = Number(
      (env as typeof env & { BENCHMARK_SCALE: number }).BENCHMARK_SCALE,
    );
    expect(BENCHMARK_SCALES).toContain(benchmarkScale);
    const seeds: Awaited<ReturnType<typeof seedCounts>>[] = [];
    for (const scale of [benchmarkScale]) {
      const seed = await seedDatabase(scale);
      seeds.push(await seedCounts(seed));
      for (const definition of definitions) {
        const selectedScales = BENCHMARK_SCALES_BY_OPERATION[definition.id];
        if (selectedScales !== undefined && !selectedScales.includes(scale)) continue;
        const measurements: OperationMeasurement[] = [];
        const sampling = BENCHMARK_SAMPLE_OVERRIDE[definition.id] ?? {
          warmups: BENCHMARK_WARMUPS,
          samples: BENCHMARK_SAMPLES,
        };
        for (let sample = 0; sample < sampling.warmups + sampling.samples; sample += 1) {
          await resetOperationFixture(seed);
          discordMock.reset();
          twitchCalls.length = 0;
          const prepared = await definition.prepare(seed, sample);
          const capturesStatements = FOCUSED_D1_OPERATION_IDS.includes(
            definition.id as (typeof FOCUSED_D1_OPERATION_IDS)[number],
          );
          const metrics = new D1Metrics(capturesStatements);
          const environment = {
            ...(env as CloudflareEnvironment),
            DB: instrumentD1Database(env.DB, metrics),
            DISCORD_API_FETCHER: discordMock,
            DISCORD_CLIENT_SECRET: "test-discord",
            TWITCH_CLIENT_SECRET: "test-twitch",
            OAUTH_ORIGIN: "https://benchmark.invalid",
            DISCORD_API_BASE_URL: "https://discord.benchmark.invalid/api/v10",
            TWITCH_API_BASE_URL: "https://twitch.benchmark.invalid/helix",
            TWITCH_AUTH_BASE_URL: "https://twitch.benchmark.invalid/oauth2",
          } satisfies CloudflareEnvironment;
          const execution =
            prepared.execute === undefined
              ? await runWorkerRequest(worker, environment, prepared.request)
              : await prepared.execute(worker, environment);
          await prepared.verify(execution.response);
          if (sample >= sampling.warmups) {
            const usage = metrics.snapshot();
            measurements.push({
              wallMs: execution.wallMs,
              d1DurationMs: Number(usage.durationMs.toFixed(3)),
              bindingCalls: usage.bindingCalls,
              statements: usage.statements,
              rowsRead: usage.rowsRead,
              rowsWritten: usage.rowsWritten,
              ...(capturesStatements
                ? { statementGroups: groupStatementUsage(metrics.statementDetails()) }
                : {}),
            });
          }
        }
        try {
          assertStableCost(measurements);
        } catch (error) {
          const message = error instanceof Error ? error.message : "unknown cost instability";
          throw new Error(`${definition.id}: ${message}; samples=${JSON.stringify(measurements)}`);
        }
        results.push({
          id: definition.id,
          label: definition.label,
          scale,
          samples: measurements.map(withoutStatementGroups),
          aggregate: aggregateMeasurements(measurements),
          ...(measurements[0]?.statementGroups === undefined
            ? {}
            : { statementGroups: measurements[0].statementGroups }),
        });
      }
    }
    emitResult(
      `USER_FACING_BENCHMARK_RESULT=${JSON.stringify({
        schemaVersion: 1,
        localOnly: true,
        scales: [benchmarkScale],
        warmups: BENCHMARK_WARMUPS,
        samplesPerOperation: BENCHMARK_SAMPLES,
        queuePercentiles: [10, 50, 90],
        seeds,
        results,
      })}`,
    );
  } finally {
    twitchFetch.mockRestore();
    for (const diagnostic of diagnostics) diagnostic.mockRestore();
  }
});
