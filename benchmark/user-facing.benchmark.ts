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
  prepareUserDirectorySeed,
  queueRequestId,
  resetOperationFixture,
  runWorkerRequest,
  type SeedState,
  seedDatabase,
  seedExpiredReceiptBacklog,
  seedOperationMapping,
  seedOperationRaid,
  seedRemovedMembershipHistory,
  signedDiscordRequest,
  signedTwitchRequest,
} from "./support";

interface ExternalCall {
  method: string;
  url: string;
  body: string;
}

interface PreparedOperation {
  request: Request;
  execute?(
    worker: ReturnType<typeof createWorker>,
    environment: CloudflareEnvironment,
  ): Promise<{ response: Response; wallMs: number }>;
  verify(response: Response): Promise<void> | void;
}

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
    const body =
      request.method === "POST" || request.method === "PATCH" ? await request.text() : "";
    this.calls.push({ method: request.method, url: request.url, body });
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    const pathMessageId = /\/messages\/([^/]+)$/.exec(url.pathname)?.[1];
    const id = pathMessageId ?? `${OPERATION_PREFIX}message-${++this.#sequence}`;
    return Response.json({ id });
  }
}

function ordinal(value: number): string {
  const remainder100 = value % 100;
  const suffix =
    remainder100 >= 11 && remainder100 <= 13
      ? "th"
      : value % 10 === 1
        ? "st"
        : value % 10 === 2
          ? "nd"
          : value % 10 === 3
            ? "rd"
            : "th";
  return `${value}${suffix}`;
}

async function responseText(response: Response): Promise<string> {
  return JSON.stringify(await response.json());
}

function completedInteractionText(discordMock: DiscordMock, interactionId: string): string {
  return (
    discordMock.calls.findLast(
      (call) =>
        call.method === "PATCH" && call.url.includes(`/token-${interactionId}/messages/@original`),
    )?.body ?? ""
  );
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
  const component = async (details: {
    id: string;
    customId: string;
    values?: string[];
    messageId?: string;
  }) =>
    signedDiscordRequest(
      privateKey,
      discordContext(config, {
        id: details.id,
        type: 3,
        userId: streamerId,
        staff: true,
        ...(details.messageId === undefined ? {} : { messageId: details.messageId }),
        data: { custom_id: details.customId, values: details.values ?? [] },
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
  const seedPullFixture = async (seed: SeedState) => {
    const destination = await seedOperationRaid({
      seed,
      suffix: "pull_destination",
      fixtureOrdinal: 1,
      memberCount: 2,
      state: "planned",
      streamerDiscordUserId: streamerId,
      manualOrder: 1,
      staffMessageId: `${OPERATION_PREFIX}detail-pull`,
    });
    const source = await seedOperationRaid({
      seed,
      suffix: "pull_source",
      fixtureOrdinal: 2,
      memberCount: 3,
      state: "planned",
      streamerDiscordUserId: streamerId,
      automaticFill: true,
      visibleFirst: true,
    });
    const pushTarget = await seedOperationRaid({
      seed,
      suffix: "pull_target",
      fixtureOrdinal: 3,
      memberCount: 1,
      state: "planned",
      streamerDiscordUserId: streamerId,
      automaticFill: true,
      visibleFirst: true,
    });
    return { destination, source, pushTarget };
  };
  const queueDefinitions = (platform: "discord" | "twitch") =>
    ([10, 50, 90] as const).map<OperationDefinition>((percentile) => ({
      id: `${platform}.queue.p${percentile}`,
      label: `${platform === "discord" ? "Discord /queue" : "Twitch !queue"} at p${percentile}`,
      async prepare(seed, sample) {
        const requestId = queueRequestId(seed.scale, percentile);
        const queuePosition = await env.DB.prepare(
          `WITH target AS (
             SELECT raid.game_mode, raid.service_lane, raid.service_key, raid.id, member.position
             FROM raid_group_members AS member JOIN raid_groups AS raid ON raid.id = member.group_id
             WHERE member.request_id = ? AND member.state = 0
           )
           SELECT count(*) AS ordinal
           FROM raid_group_members AS member JOIN raid_groups AS raid ON raid.id = member.group_id, target
           WHERE member.state = 0 AND raid.state IN (0, 1) AND raid.game_mode = target.game_mode
             AND ((raid.service_lane, raid.service_key, raid.id) < (target.service_lane, target.service_key, target.id)
                  OR (raid.id = target.id AND member.position <= target.position))`,
        )
          .bind(requestId)
          .first<{ ordinal: number }>();
        const expectedOrdinal = Number(queuePosition?.ordinal ?? 0);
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
            const expectedQueueText =
              expectedOrdinal <= 101
                ? `${ordinal(expectedOrdinal)} in the`
                : "More than 100 requests ahead";
            if (platform === "discord") {
              expect(await responseText(response)).toContain(expectedQueueText);
              expect(
                await env.DB.prepare(
                  "SELECT 1 AS active FROM recent_activity WHERE platform=0 AND user_id=?",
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
      id: "discord.request.form.prefilled",
      label: "Discord /request prefilled form",
      async prepare(_seed, sample) {
        const userId = `${OPERATION_PREFIX}discord-prefilled`;
        await seedOperationMapping({ suffix: "prefilled", discordUserId: userId });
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
            expect(await responseText(response)).toContain("is in the queue");
            const row = await env.DB.prepare(
              `SELECT request.state, count(member.id) AS memberships
               FROM help_requests AS request
               LEFT JOIN raid_group_members AS member
                 ON member.request_id = request.id AND member.state = 0
               WHERE request.twitch_login = 'op_discord_created'
               GROUP BY request.id`,
            ).first<{ state: number; memberships: number }>();
            expect(row).toEqual({ state: 1, memberships: 1 });
          },
        };
      },
    },
    {
      id: "discord.request.submit.already-active",
      label: "Discord request submission (already active)",
      async prepare(seed, sample) {
        await seedOperationRaid({
          seed,
          suffix: "discord_already",
          memberCount: 1,
          state: "planned",
          streamerDiscordUserId: streamerId,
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
            expect(await responseText(response)).toContain("No new request was created");
          },
        };
      },
    },
    {
      id: "discord.request.submit.exact-replay",
      label: "Discord request submission (exact delivery replay)",
      async prepare(seed) {
        await seedOperationRaid({
          seed,
          suffix: "discord_replay",
          memberCount: 1,
          state: "planned",
          streamerDiscordUserId: streamerId,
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
            expect(await responseText(response)).toContain("is in the queue");
          },
        };
      },
    },
    ...queueDefinitions("discord"),
    {
      id: "discord.activity.open",
      label: "Discord /activity with ten visible requests",
      async prepare(_seed, sample) {
        await env.DB.prepare("UPDATE help_requests SET board_visible=1 WHERE id<=10").run();
        return {
          request: await command({
            id: OPERATION_PREFIX + "activity-" + sample,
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
      label: "Discord /requests deep reserved page with tied creation times",
      async prepare(seed, sample) {
        const anchor = Math.floor(seed.scale * 0.7);
        const frozen =
          await env.DB.prepare(`UPDATE raid_groups SET automatic_fill=0 WHERE automatic_fill=1 AND id IN (
          SELECT group_id FROM raid_group_members WHERE state=0 AND request_id IN (
          SELECT id FROM help_requests WHERE game_mode=2 AND state IN(0,1) AND id>? ORDER BY id LIMIT 11)) RETURNING id`)
            .bind(anchor)
            .raw();
        const time = await env.DB.prepare(
          "SELECT created_at FROM help_requests WHERE id=1",
        ).first<number>("created_at");
        return {
          request: await component({
            id: OPERATION_PREFIX + "requests-" + sample,
            customId: "requests:2:next:" + time + ":" + anchor,
          }),
          async verify(response) {
            const text = await responseText(response);
            expect(text.match(/requests:2:ask:/g)).toHaveLength(10);
            expect(text.match(/Reserved/g)).toHaveLength(10);
            await env.DB.prepare(
              "UPDATE raid_groups SET automatic_fill=1 WHERE id IN (SELECT value FROM json_each(?))",
            )
              .bind(JSON.stringify(frozen.flat()))
              .run();
          },
        };
      },
    },
    {
      id: "discord.requests.remove",
      label: "Streamer confirms removal and refills /requests",
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "remove",
          memberCount: 1,
          state: "planned",
          streamerDiscordUserId: streamerId,
          automaticFill: true,
        });
        return {
          request: await component({
            id: OPERATION_PREFIX + "remove-" + sample,
            customId: "requests:2:remove:0:0:" + raid.requestIds[0] + ":0:0",
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("Request removed.");
          },
        };
      },
    },
    {
      id: "discord.activity.take",
      label: "Discord Take from an automatic group",
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "take",
          memberCount: 3,
          state: "planned",
          streamerDiscordUserId: streamerId,
          automaticFill: true,
        });
        const id = raid.requestIds[0] as number;
        await env.DB.prepare(
          "UPDATE activity_board_messages SET message_id='activity',version=1,rendered=1 WHERE game_mode=2",
        ).run();
        return {
          request: await component({
            id: OPERATION_PREFIX + "take-" + sample,
            customId: "activity:take:" + id + ":0",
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
          },
        };
      },
    },
    {
      id: "discord.cancel",
      label: "Discord /cancel confirmation for a verified owner",
      async prepare(seed, sample) {
        // The last group can be frozen at some scales. Use a full automatic group at every scale.
        const userId = "bench-discord-" + (seed.scale - 3);
        return {
          request: await command({
            id: OPERATION_PREFIX + "cancel-" + sample,
            name: "cancel",
            userId,
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("withdraw:confirm:");
            expect(
              await env.DB.prepare(
                "SELECT 1 AS active FROM recent_activity WHERE platform=0 AND user_id=?",
              )
                .bind(userId)
                .first("active"),
            ).toBe(1);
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
            deliveryId: OPERATION_PREFIX + "chat-" + sample,
            twitchUserId: "bench-twitch-1",
            twitchLogin: "bench_000001",
          }),
          async verify(response) {
            expect(response.status).toBe(204);
            expect(
              await env.DB.prepare(
                "SELECT board_visible visible FROM help_requests WHERE id=1",
              ).first("visible"),
            ).toBe(1);
          },
        };
      },
    },
    {
      id: "discord.link.self",
      label: "Discord /link-twitch self-link",
      async prepare(_seed, sample) {
        const userId = `${OPERATION_PREFIX}discord-link-self`;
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
      id: "twitch.request.created",
      label: "Twitch !request (created)",
      async prepare(_seed, sample) {
        return {
          request: await twitch({
            text: "!request pve customs benchmark objective",
            deliveryId: `${OPERATION_PREFIX}twitch-created-${sample}`,
            twitchUserId: `${OPERATION_PREFIX}twitch-created`,
            twitchLogin: "op_twitch_created",
          }),
          async verify(response) {
            expect(response.status).toBe(204);
            expect(twitchCalls.at(-1)?.body).toContain("queued for PvE · Customs");
            const row = await env.DB.prepare(
              `SELECT request.state, count(member.id) AS memberships
               FROM help_requests AS request
               LEFT JOIN raid_group_members AS member
                 ON member.request_id = request.id AND member.state = 0
               WHERE request.twitch_login = 'op_twitch_created'
               GROUP BY request.id`,
            ).first<{ state: number; memberships: number }>();
            expect(row).toEqual({ state: 1, memberships: 1 });
          },
        };
      },
    },
    {
      id: "twitch.request.exact-replay",
      label: "Twitch !request (exact completed delivery replay)",
      async prepare(_seed, sample) {
        const deliveryId = `${OPERATION_PREFIX}twitch-replay-${sample}`;
        await env.DB.prepare(
          `INSERT INTO event_receipts
             (platform, delivery_id, event_type, received_at, twitch_reply_text,
              twitch_reply_to_message_id, reply_status, reply_attempts)
           VALUES (1, ?, 'command:request', ?, 'Stored reply', NULL, 1, 1)`,
        )
          .bind(deliveryId, Date.now())
          .run();
        return {
          request: await twitch({
            text: "!request pve customs benchmark objective",
            deliveryId,
            twitchUserId: `${OPERATION_PREFIX}twitch-replay`,
            twitchLogin: "op_twitch_replay",
          }),
          verify(response) {
            expect(response.status).toBe(204);
            expect(twitchCalls).toHaveLength(0);
          },
        };
      },
    },
    {
      id: "twitch.request.concurrent-exact-10",
      label: "Ten overlapping copies of one Twitch request delivery",
      async prepare(_seed, sample) {
        const request = await twitch({
          text: "!request pve customs overlapping objective",
          deliveryId: `${OPERATION_PREFIX}twitch-overlap-${sample}`,
          twitchUserId: `${OPERATION_PREFIX}twitch-overlap`,
          twitchLogin: "op_twitch_overlap",
        });
        const requests = Array.from({ length: 10 }, () => request.clone());
        return {
          request,
          execute: (worker, environment) =>
            runConcurrentWorkerRequests(worker, environment, requests),
          async verify(response) {
            expect(response.status).toBe(204);
            await expect(
              env.DB.prepare(
                `SELECT count(*) AS count FROM help_requests
                 WHERE twitch_user_id = ? AND state IN (0, 1)`,
              )
                .bind(`${OPERATION_PREFIX}twitch-overlap`)
                .first(),
            ).resolves.toEqual({ count: 1 });
            expect(twitchCalls.filter((call) => call.url.includes("/chat/messages"))).toHaveLength(
              1,
            );
          },
        };
      },
    },
    {
      id: "twitch.request.already-active",
      label: "Twitch !request (already active)",
      async prepare(seed, sample) {
        await seedOperationRaid({
          seed,
          suffix: "twitch_already",
          memberCount: 1,
          state: "planned",
          streamerDiscordUserId: streamerId,
        });
        return {
          request: await twitch({
            text: "!request pve customs another objective",
            deliveryId: `${OPERATION_PREFIX}twitch-already-${sample}`,
            twitchUserId: `${OPERATION_PREFIX}twitch-twitch_already-1`,
            twitchLogin: "op_twitch_already_1",
          }),
          verify(response) {
            expect(response.status).toBe(204);
            expect(twitchCalls.at(-1)?.body).toContain("No new request was created");
          },
        };
      },
    },
    {
      id: "twitch.request.invalid",
      label: "Twitch !request (invalid guidance)",
      async prepare(_seed, sample) {
        return {
          request: await twitch({
            text: "!request pve",
            deliveryId: `${OPERATION_PREFIX}twitch-invalid-${sample}`,
            twitchUserId: `${OPERATION_PREFIX}twitch-invalid`,
            twitchLogin: "op_twitch_invalid",
          }),
          async verify(response) {
            expect(response.status).toBe(204);
            expect(twitchCalls.at(-1)?.body).toContain("Use !request [mode] [map] [goal]");
            const row = await env.DB.prepare(
              "SELECT id FROM help_requests WHERE twitch_login = 'op_twitch_invalid'",
            ).first();
            expect(row).toBeNull();
          },
        };
      },
    },
    {
      id: "twitch.request.invalid.expired-receipts",
      label: "Twitch invalid request with expired-receipt backlog",
      async prepare(_seed, sample) {
        await seedExpiredReceiptBacklog(600);
        return {
          request: await twitch({
            text: "!request pve",
            deliveryId: `${OPERATION_PREFIX}twitch-expired-${sample}`,
            twitchUserId: `${OPERATION_PREFIX}twitch-expired`,
            twitchLogin: "op_twitch_expired",
          }),
          async verify(response) {
            expect(response.status).toBe(204);
            const remaining = await env.DB.prepare(
              `SELECT count(*) AS count FROM event_receipts
               WHERE delivery_id LIKE 'bench-op-expired-%'`,
            ).first<{ count: number }>();
            expect(remaining?.count).toBe(600);
            const receipt = await env.DB.prepare(
              `SELECT delivery_id FROM event_receipts
               WHERE platform = 1 AND delivery_id = ?`,
            )
              .bind(`${OPERATION_PREFIX}twitch-expired-${sample}`)
              .first();
            expect(receipt).toBeNull();
          },
        };
      },
    },
    {
      id: "twitch.queue.expired-receipts",
      label: "Twitch !queue with expired-receipt cleanup",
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
            expect(remaining?.count).toBe(500);
          },
        };
      },
    },
    ...queueDefinitions("twitch"),
    {
      id: "discord.board.create",
      label: "Discord /board create",
      async prepare(_seed, sample) {
        const interactionId = `${OPERATION_PREFIX}board-create-${sample}`;
        await env.DB.prepare(
          "UPDATE community_state SET staff_board_message_id = NULL WHERE community_id = 'butcoffee'",
        ).run();
        return {
          request: await command({
            id: interactionId,
            name: "board",
            userId: streamerId,
            staff: true,
          }),
          verify(response) {
            expect(response.status).toBe(200);
            expect(completedInteractionText(discordMock, interactionId)).toContain(
              "Open the sherpa board",
            );
            expect(discordMock.calls.some((call) => call.method === "POST")).toBe(true);
          },
        };
      },
    },
    {
      id: "discord.board.open",
      label: "Discord /board open existing",
      async prepare(_seed, sample) {
        return {
          request: await command({
            id: `${OPERATION_PREFIX}board-open-${sample}`,
            name: "board",
            userId: streamerId,
            staff: true,
          }),
          verify(response) {
            expect(response.status).toBe(200);
            expect(
              discordMock.calls.some(
                (call) => call.method === "PATCH" && call.url.endsWith("benchmark-canonical-board"),
              ),
            ).toBe(false);
          },
        };
      },
    },
    ...(["first", "middle", "deep", "previous"] as const).map<OperationDefinition>((position) => ({
      id: `discord.board.page.${position}`,
      label: `Discord board navigation ${position}`,
      async prepare(seed, sample) {
        const currentPage =
          position === "first"
            ? 1
            : position === "middle"
              ? Math.max(2, Math.floor(seed.groupCount / 20))
              : Math.max(2, Math.floor(seed.groupCount / 10));
        const previous = position === "previous";
        const boundaryId = previous ? (currentPage - 1) * 10 + 1 : currentPage * 10;
        const boundary = await env.DB.prepare(
          "SELECT service_key AS key FROM raid_groups WHERE id = ?",
        )
          .bind(boundaryId)
          .first<{ key: number }>();
        if (boundary === null) throw new Error("Missing benchmark page boundary");
        await env.DB.prepare(
          "UPDATE community_state SET board_page_number = ? WHERE community_id='butcoffee'",
        )
          .bind(currentPage)
          .run();
        const snapshot = await new D1MvpRepository(env.DB).getBoardSnapshot();
        const pageNumber = currentPage + (previous ? -1 : 1);
        return {
          request: await component({
            id: `${OPERATION_PREFIX}page-${position}-${sample}`,
            messageId: "benchmark-canonical-board",
            customId: `board:v7:page:${snapshot.boardVersion}:${previous ? "previous" : "next"}:1:${boundary.key}:${boundaryId}:${pageNumber}`,
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const current = await new D1MvpRepository(env.DB).getBoardSnapshot();
            expect(current.pageNumber).toBe(pageNumber);
            expect(current.raids[0]?.id).toBe((pageNumber - 1) * 10 + 1);
            expect(
              discordMock.calls.some(
                (call) => call.method === "PATCH" && call.url.endsWith("benchmark-canonical-board"),
              ),
            ).toBe(true);
          },
        };
      },
    })),
    ...(["move", "unmove", "move.no-op", "move.stale"] as const).map<OperationDefinition>(
      (action) => ({
        id: `discord.board.${action}`,
        label: `Discord raid ordering ${action}`,
        async prepare(seed, sample) {
          const raid = await seedOperationRaid({
            seed,
            suffix: "ordering",
            memberCount: 3,
            state: "planned",
            streamerDiscordUserId: streamerId,
            ...(action === "unmove" || action === "move.no-op" ? { manualOrder: 1 } : {}),
          });
          const repo = new D1MvpRepository(env.DB);
          const snapshot = await repo.getBoardSnapshot();
          const version = (snapshot.boardVersion ?? 0) + (action === "move.stale" ? 1 : 0);
          return {
            request: await component({
              id: `${OPERATION_PREFIX}ordering-${action}-${sample}`,
              messageId: "benchmark-canonical-board",
              customId: `board:v7:${action === "unmove" ? "unmove" : "move"}:${version}`,
              values: [String(raid.groupId)],
            }),
            async verify(response) {
              expect(response.status).toBe(200);
              const current = await repo.getRaid(raid.groupId);
              expect(current?.members).toHaveLength(3);
              expect(current?.manualOrder).toBe(
                action === "move" ? version + 1 : action === "move.no-op" ? 1 : 0,
              );
              expect(
                discordMock.calls.some(
                  (call) =>
                    call.method === "PATCH" && call.url.endsWith("benchmark-canonical-board"),
                ),
              ).toBe(action === "move" || action === "unmove");
            },
          };
        },
      }),
    ),
    {
      id: "discord.raid.postpone.whole",
      label: "Discord whole raid postponement",
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "whole_postpone",
          memberCount: 3,
          state: "active",
          streamerDiscordUserId: streamerId,
          visibleFirst: true,
        });
        const messageId = `${OPERATION_PREFIX}detail-whole_postpone`;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}whole-postpone-${sample}`,
            customId: `raid:v4:result:${raid.groupId}`,
            messageId,
            values: ["postpone_raid"],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(await new D1MvpRepository(env.DB).getRaid(raid.groupId)).toMatchObject({
              state: "planned",
              manualOrder: 0,
              leaderDiscordUserId: streamerId,
              discordCallStatus: "not_requested",
              twitchCallStatus: "not_requested",
            });
          },
        };
      },
    },
    {
      id: "discord.board.refresh",
      label: "Discord board Refresh",
      async prepare(seed, sample) {
        await seedOperationRaid({
          seed,
          suffix: "refresh",
          memberCount: 2,
          state: "active",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
        });
        return {
          request: await component({
            id: `${OPERATION_PREFIX}board-refresh-${sample}`,
            customId: "board:v6:refresh",
          }),
          verify(response) {
            expect(response.status).toBe(200);
            expect(discordMock.calls.some((call) => call.method === "GET")).toBe(false);
            expect(discordMock.calls.some((call) => call.method === "PATCH")).toBe(true);
          },
        };
      },
    },
    {
      id: "discord.board.refresh.removed-history",
      label: "Discord board Refresh with removed membership history",
      async prepare(seed, sample) {
        await seedRemovedMembershipHistory(seed, seed.scale);
        return {
          request: await component({
            id: `${OPERATION_PREFIX}board-history-${sample}`,
            customId: "board:v6:refresh",
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const remaining = await env.DB.prepare(
              `SELECT count(*) AS count FROM raid_group_members
               WHERE group_id = 1 AND state = 2`,
            ).first<{ count: number }>();
            expect(remaining?.count).toBe(seed.scale);
          },
        };
      },
    },
    ...([10, 100] as const).map<OperationDefinition>((count) => ({
      id: `discord.board.refresh.concurrent-${count}`,
      label: `${count} concurrent Discord board Refresh interactions`,
      async prepare(_seed, sample) {
        const requests = await Promise.all(
          Array.from({ length: count }, (_, index) =>
            component({
              id: `${OPERATION_PREFIX}board-burst-${count}-${sample}-${index}`,
              customId: "board:v6:refresh",
            }),
          ),
        );
        return {
          request: requests[0] as Request,
          execute: (worker, environment) =>
            runConcurrentWorkerRequests(worker, environment, requests),
          async verify(response) {
            expect(response.status).toBe(200);
            const state = await env.DB.prepare(
              `SELECT board_dirty_version AS dirtyVersion,
                      board_rendered_version AS renderedVersion
               FROM community_state WHERE community_id = 'butcoffee'`,
            ).first<{ dirtyVersion: number; renderedVersion: number }>();
            expect(state?.renderedVersion).toBe(state?.dirtyVersion);
            expect(
              discordMock.calls.filter(
                (call) => call.method === "PATCH" && call.url.endsWith("benchmark-canonical-board"),
              ).length,
            ).toBeLessThan(count);
          },
        };
      },
    })),
    {
      id: "discord.raid.review",
      label: "Discord planned raid review",
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "review",
          memberCount: 3,
          state: "planned",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
        });
        return {
          request: await component({
            id: `${OPERATION_PREFIX}raid-review-${sample}`,
            customId: "board:v7:review",
            values: [String(raid.groupId)],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const row = await env.DB.prepare(
              `SELECT state, automatic_fill AS automaticFill,                       leader_discord_user_id AS leaderId,
                      discord_call_status AS discordCallStatus,
                      twitch_call_status AS twitchCallStatus, staff_message_id AS staffMessageId
               FROM raid_groups WHERE id = ?`,
            )
              .bind(raid.groupId)
              .first<Record<string, number | string | null>>();
            expect(row).toEqual({
              state: 0,
              automaticFill: 0,
              leaderId: null,
              discordCallStatus: 3,
              twitchCallStatus: 3,
              staffMessageId: `${OPERATION_PREFIX}message-1`,
            });
            expect(twitchCalls.some((call) => call.url.includes("/chat/messages"))).toBe(false);
          },
        };
      },
    },
    {
      id: "discord.raid.review.expired-leases-10",
      label: "Ten concurrent Discord reviews reclaiming expired leases",
      async prepare(seed, sample) {
        const raids = await Promise.all(
          Array.from({ length: 10 }, (_, index) =>
            seedOperationRaid({
              seed,
              suffix: `expired_review_${index}`,
              fixtureOrdinal: index + 1,
              memberCount: 1,
              state: "planned",
              streamerDiscordUserId: streamerId,
              manualOrder: 1,
              visibleFirst: true,
            }),
          ),
        );
        const deliveryIds = raids.map(
          (_raid, index) => `${OPERATION_PREFIX}expired-review-${sample}-${index}`,
        );
        await env.DB.prepare(
          `INSERT INTO event_receipts
             (platform, delivery_id, event_type, received_at,
              discord_mutation_status, discord_claim_until, discord_claim_token)
           SELECT 0, value, 'raid:review', ?, 0, 0, 'abandoned'
           FROM json_each(?)`,
        )
          .bind(Date.now() - 60_000, JSON.stringify(deliveryIds))
          .run();
        const requests = await Promise.all(
          raids.map((raid, index) =>
            component({
              id: deliveryIds[index] as string,
              customId: "board:v7:review",
              values: [String(raid.groupId)],
            }),
          ),
        );
        return {
          request: requests[0] as Request,
          execute: (worker, environment) =>
            runConcurrentWorkerRequests(worker, environment, requests),
          async verify(response) {
            expect(response.status).toBe(200);
            const reviewed = await env.DB.prepare(
              `SELECT count(*) AS count FROM raid_groups
               WHERE id > ? AND automatic_fill = 0 AND staff_message_id IS NOT NULL`,
            )
              .bind(seed.groupCount)
              .first<{ count: number }>();
            expect(reviewed?.count).toBe(10);
          },
        };
      },
    },
    {
      id: "discord.raid.review.cancel",
      label: "Discord planned raid review Cancel",
      async prepare(seed, sample) {
        const interactionId = `${OPERATION_PREFIX}raid-cancel-review-${sample}`;
        const messageId = `${OPERATION_PREFIX}detail-cancel-review`;
        const raid = await seedOperationRaid({
          seed,
          suffix: "cancel_review",
          memberCount: 3,
          state: "planned",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
          staffMessageId: messageId,
        });
        return {
          request: await component({
            id: interactionId,
            customId: `raid:v4:cancel:${raid.groupId}`,
            messageId,
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(completedInteractionText(discordMock, interactionId)).toContain("Review closed");
            const row = await env.DB.prepare(
              `SELECT state, automatic_fill AS automaticFill,
                      staff_message_id AS staffMessageId
               FROM raid_groups WHERE id = ?`,
            )
              .bind(raid.groupId)
              .first<Record<string, number | string | null>>();
            expect(row).toEqual({
              state: 0,
              automaticFill: 0,
              staffMessageId: null,
            });
            expect(
              discordMock.calls.some(
                (call) => call.method === "DELETE" && call.url.endsWith(`/${messageId}`),
              ),
            ).toBe(true);
            expect(twitchCalls.some((call) => call.url.includes("/chat/messages"))).toBe(false);
          },
        };
      },
    },
    {
      id: "discord.raid.call-start.streamer",
      label: "Discord streamer-led Call and start raid",
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "call_start",
          memberCount: 3,
          state: "planned",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
          staffMessageId: `${OPERATION_PREFIX}detail-call-start`,
        });
        return {
          request: await component({
            id: `${OPERATION_PREFIX}raid-call-start-${sample}`,
            customId: `raid:v2:call:${raid.groupId}`,
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const row = await env.DB.prepare(
              "SELECT state, leader_discord_user_id AS leaderId FROM raid_groups WHERE id = ?",
            )
              .bind(raid.groupId)
              .first<{ state: number; leaderId: string }>();
            expect(row).toEqual({ state: 1, leaderId: streamerId });
            expect(twitchCalls.some((call) => call.url.includes("/chat/messages"))).toBe(true);
          },
        };
      },
    },
    {
      id: "discord.requester.pull.candidates",
      label: "Discord direct pull requester selector",
      async prepare(seed, sample) {
        const fixture = await seedPullFixture(seed);
        const initialSource = (
          await new D1MvpRepository(env.DB).getPullRequesterCandidates(fixture.destination.groupId)
        )?.source;
        if (initialSource === undefined) throw new Error("Pull benchmark has no eligible source");
        return {
          request: await component({
            id: `${OPERATION_PREFIX}pull-candidates-${sample}`,
            customId: "board:v7:review",
            values: [String(fixture.destination.groupId)],
          }),
          verify(response) {
            expect(response.status).toBe(200);
            const detailUpdate = discordMock.calls.find(
              (call) =>
                call.method === "PATCH" && call.url.endsWith(`/${OPERATION_PREFIX}detail-pull`),
            );
            expect(detailUpdate?.body).toContain(
              `raid:v4:pull:${fixture.destination.groupId}:${initialSource.id}`,
            );
            expect(detailUpdate?.body).toContain(`@${initialSource.members[0]?.twitchLogin}`);
            expect(detailUpdate?.body).toContain(initialSource.members[0]?.objective);
          },
        };
      },
    },
    {
      id: "discord.requester.pull.with-push",
      label: "Discord pull requester with bounded push-down",
      async prepare(seed, sample) {
        const fixture = await seedPullFixture(seed);
        const selectedRequestId = fixture.source.requestIds[0] as number;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}pull-with-push-${sample}`,
            customId: `raid:v4:pull:${fixture.destination.groupId}:${fixture.source.groupId}`,
            values: [String(selectedRequestId)],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            expect(await responseText(response)).toContain("remaining source requesters moved");
            const groups = await env.DB.prepare(
              `SELECT id, state, current_member_count AS memberCount
               FROM raid_groups WHERE id IN (?, ?, ?) ORDER BY id`,
            )
              .bind(fixture.destination.groupId, fixture.source.groupId, fixture.pushTarget.groupId)
              .all<{ id: number; state: number; memberCount: number }>();
            expect(groups.results).toEqual([
              { id: fixture.destination.groupId, state: 0, memberCount: 3 },
              { id: fixture.source.groupId, state: 3, memberCount: 0 },
              { id: fixture.pushTarget.groupId, state: 0, memberCount: 3 },
            ]);
            const selected = await env.DB.prepare(
              "SELECT is_priority AS isPriority FROM help_requests WHERE id = ?",
            )
              .bind(selectedRequestId)
              .first<{ isPriority: number }>();
            expect(selected?.isPriority).toBe(0);
            expect(twitchCalls.some((call) => call.url.includes("/chat/messages"))).toBe(false);
          },
        };
      },
    },
    {
      id: "discord.requester.pull.active",
      label: "Discord pull requester into an active raid",
      async prepare(seed, sample) {
        const fixture = await seedPullFixture(seed);
        const repository = new D1MvpRepository(env.DB);
        const active = await repository.startRaid({
          groupId: fixture.destination.groupId,
          leaderDiscordUserId: streamerId,
          leaderType: "streamer",
          requestTwitchCall: false,
          changedAt: new Date("2096-08-15T21:00:00.000Z"),
        });
        const selected = fixture.source.requestIds[0] as number;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}active-pull-${sample}`,
            customId: `raid:v4:pull:${fixture.destination.groupId}:${fixture.source.groupId}`,
            values: [String(selected)],
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("Requester pulled up");
            const updated = await repository.getRaid(active.id);
            expect(updated).toMatchObject({
              state: "active",
              startedAt: active.startedAt,
              leaderDiscordUserId: streamerId,
            });
            expect(updated?.members.map((member) => member.requestId)).toContain(selected);
            expect(twitchCalls.some((call) => call.url.includes("/chat/messages"))).toBe(false);
          },
        };
      },
    },
    {
      id: "discord.requester.pull.reserved-source",
      label: "Discord pull requester from a frozen reserved raid",
      async prepare(seed, sample) {
        const fixture = await seedPullFixture(seed);
        await env.DB.prepare(`UPDATE raid_groups SET automatic_fill = 0,
          leader_discord_user_id = ?, leader_type = 0 WHERE id = ?`)
          .bind(streamerId, fixture.source.groupId)
          .run();
        return {
          request: await component({
            id: `${OPERATION_PREFIX}reserved-source-pull-${sample}`,
            customId: `raid:v4:pull:${fixture.destination.groupId}:${fixture.source.groupId}`,
            values: [String(fixture.source.requestIds[0])],
          }),
          async verify(response) {
            expect(await responseText(response)).toContain("Requester pulled up");
            const source = await new D1MvpRepository(env.DB).getRaid(fixture.source.groupId);
            expect(source).toMatchObject({
              state: "canceled",
              leaderDiscordUserId: streamerId,
              automaticFill: false,
            });
            expect(twitchCalls.some((call) => call.url.includes("/chat/messages"))).toBe(false);
          },
        };
      },
    },
    {
      id: "discord.requester.pull.navigate",
      label: "Discord browse a different compatible source raid",
      async prepare(seed, sample) {
        const fixture = await seedPullFixture(seed);
        return {
          request: await component({
            id: `${OPERATION_PREFIX}navigate-pull-${sample}`,
            customId: `raid:v4:pull_page:${fixture.destination.groupId}:${fixture.pushTarget.groupId}`,
          }),
          async verify(response) {
            const body = await responseText(response);
            expect(body).toContain(
              `raid:v4:pull:${fixture.destination.groupId}:${fixture.pushTarget.groupId}`,
            );
            expect(body).toContain("@op_pull_target_1");
            expect(body).toContain("Benchmark goal 1");
            expect(body).toContain("Previous source");
          },
        };
      },
    },
    {
      id: "discord.requester.pull.removed-history",
      label: "Discord pull requester with 10,000 removed source memberships",
      async prepare(seed, sample) {
        const fixture = await seedPullFixture(seed);
        await seedRemovedMembershipHistory(seed, 10_000, fixture.source.groupId);
        const selectedRequestId = fixture.source.requestIds[0] as number;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}pull-history-${sample}`,
            customId: `raid:v4:pull:${fixture.destination.groupId}:${fixture.source.groupId}`,
            values: [String(selectedRequestId)],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const current = await env.DB.prepare(
              `SELECT count(*) AS count FROM raid_group_members
               WHERE request_id = ? AND state = 0`,
            )
              .bind(selectedRequestId)
              .first<{ count: number }>();
            expect(current?.count).toBe(1);
          },
        };
      },
    },
    {
      id: "discord.raid.result.helped",
      label: "Discord raid result Helped",
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "helped",
          memberCount: 3,
          state: "active",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
        });
        return {
          request: await component({
            id: `${OPERATION_PREFIX}raid-helped-${sample}`,
            customId: `raid:v2:result:${raid.groupId}`,
            values: ["helped"],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const row = await env.DB.prepare("SELECT state, outcome FROM raid_groups WHERE id = ?")
              .bind(raid.groupId)
              .first<{ state: number; outcome: number }>();
            expect(row).toEqual({ state: 2, outcome: 0 });
          },
        };
      },
    },
    ...(["reviewed", "no-destination", "stale"] as const).map<OperationDefinition>((kind) => ({
      id: `discord.requester.move.${kind}`,
      label: `Discord reviewed requester move (${kind})`,
      async prepare(seed, sample) {
        const source = await seedOperationRaid({
          seed,
          suffix: "reviewed_move_source",
          fixtureOrdinal: 1,
          memberCount: 2,
          state: "planned",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
          staffMessageId: `${OPERATION_PREFIX}detail-reviewed-move`,
        });
        let destinationId: number | undefined;
        if (kind !== "no-destination") {
          const destination = await seedOperationRaid({
            seed,
            suffix: "reviewed_move_destination",
            fixtureOrdinal: 2,
            memberCount: 1,
            state: "planned",
            streamerDiscordUserId: streamerId,
            automaticFill: true,
          });
          destinationId = destination.groupId;
          if (kind === "stale")
            await env.DB.prepare("UPDATE raid_groups SET automatic_fill=0 WHERE id=?")
              .bind(destinationId)
              .run();
        }
        return {
          request: await component({
            id: `${OPERATION_PREFIX}reviewed-move-${kind}-${sample}`,
            customId: `raid:v4:move:${source.groupId}:${destinationId ?? seed.groupCount + 2}`,
            values: [String(source.requestIds[0])],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            if (kind === "reviewed") {
              expect(
                await env.DB.prepare(
                  "SELECT group_id AS id FROM raid_group_members WHERE request_id=? AND state=0",
                )
                  .bind(source.requestIds[0])
                  .first(),
              ).toEqual({ id: destinationId });
              expect(
                await env.DB.prepare("SELECT count(*) AS count FROM raid_groups WHERE id>?")
                  .bind(seed.groupCount)
                  .first(),
              ).toEqual({ count: 2 });
            } else {
              expect(await responseText(response)).toContain("No later compatible raid has room");
              expect(
                await env.DB.prepare(
                  "SELECT group_id AS id FROM raid_group_members WHERE request_id=? AND state=0",
                )
                  .bind(source.requestIds[0])
                  .first(),
              ).toEqual({ id: source.groupId });
            }
          },
        };
      },
    })),
    ...([false, true] as const).map<OperationDefinition>((last) => ({
      id: last ? "discord.requester.postpone.last" : "discord.requester.postpone.remaining",
      label: `Discord postpone requester (${last ? "last requester" : "source remains"})`,
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: `postpone_${last ? "last" : "remaining"}`,
          memberCount: last ? 1 : 2,
          state: "active",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
        });
        const requestId = raid.requestIds[0] as number;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}postpone-${last ? "last" : "remaining"}-${sample}`,
            customId: `raid:v2:postpone:${raid.groupId}`,
            values: [String(requestId)],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const source = await env.DB.prepare("SELECT state FROM raid_groups WHERE id = ?")
              .bind(raid.groupId)
              .first<{ state: number }>();
            expect(source?.state).toBe(last ? 3 : 1);
            const membershipCount = await env.DB.prepare(
              "SELECT count(*) AS count FROM raid_group_members WHERE request_id = ? AND state = 0",
            )
              .bind(requestId)
              .first<{ count: number }>();
            expect(membershipCount?.count).toBe(1);
          },
        };
      },
    })),
    ...(["removed-members", "closed-follow-ups"] as const).map<OperationDefinition>((history) => ({
      id:
        history === "removed-members"
          ? "discord.requester.postpone.removed-history"
          : "discord.requester.postpone.closed-follow-ups",
      label: `Discord postpone requester with 10,000 ${history}`,
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: "postpone_history",
          memberCount: 2,
          state: "active",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
        });
        if (history === "removed-members") {
          await seedRemovedMembershipHistory(seed, 10_000, raid.groupId);
        } else {
          const ids = Array.from(
            { length: 10_000 },
            (_, index) => seed.groupCount + 100_000 + index,
          );
          await env.DB.prepare(`INSERT INTO raid_groups
            (id, game_mode, sort_key, map_id, requester_capacity, created_at, updated_at)
            SELECT value, 2, value * 1000000, 'customs', 4, 10, 10 FROM json_each(?)`)
            .bind(JSON.stringify(ids))
            .run();
          await env.DB.prepare(`INSERT INTO raid_group_follow_ups
            SELECT ?, value, 10, 10 FROM json_each(?)`)
            .bind(raid.groupId, JSON.stringify(ids))
            .run();
          await env.DB.prepare(`UPDATE raid_groups SET state = 2, outcome = 1, completed_at = 20
            WHERE id >= ?`)
            .bind(seed.groupCount + 100_000)
            .run();
        }
        const requestId = raid.requestIds[0] as number;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}postpone-history-${sample}`,
            customId: `raid:v2:postpone:${raid.groupId}`,
            values: [String(requestId)],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const current = await env.DB.prepare(
              `SELECT count(*) AS count FROM raid_group_members
               WHERE request_id = ? AND state = 0`,
            )
              .bind(requestId)
              .first<{ count: number }>();
            expect(current?.count).toBe(1);
          },
        };
      },
    })),
    ...([false, true] as const).map<OperationDefinition>((last) => ({
      id: last ? "discord.requester.remove.last" : "discord.requester.remove.remaining",
      label: `Discord remove requester (${last ? "last requester" : "source remains"})`,
      async prepare(seed, sample) {
        const raid = await seedOperationRaid({
          seed,
          suffix: `remove_${last ? "last" : "remaining"}`,
          memberCount: last ? 1 : 2,
          state: "active",
          streamerDiscordUserId: streamerId,
          manualOrder: 1,
          visibleFirst: true,
        });
        const requestId = raid.requestIds[0] as number;
        return {
          request: await component({
            id: `${OPERATION_PREFIX}remove-${last ? "last" : "remaining"}-${sample}`,
            customId: `raid:v2:remove:${raid.groupId}`,
            values: [String(requestId)],
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const request = await env.DB.prepare("SELECT state FROM help_requests WHERE id = ?")
              .bind(requestId)
              .first<{ state: number }>();
            expect(request?.state).toBe(3);
            const source = await env.DB.prepare("SELECT state FROM raid_groups WHERE id = ?")
              .bind(raid.groupId)
              .first<{ state: number }>();
            expect(source?.state).toBe(last ? 3 : 1);
          },
        };
      },
    })),
    {
      id: "discord.stats.all-time",
      label: "Discord /stats all-time snapshot",
      async prepare(seed, sample) {
        await prepareStatisticsSeed(seed);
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
            expect(body).toContain("bench-leader");
            expect(body).toContain("more leaders");
          },
        };
      },
    },
    ...(["first", "middle", "last"] as const).map<OperationDefinition>((position) => ({
      id: `discord.users.${position}`,
      label: `Discord /users ${position} keyset page`,
      async prepare(seed, sample) {
        await prepareUserDirectorySeed();
        const cursor =
          position === "middle"
            ? `bench_${String(Math.max(1, Math.floor(seed.scale / 2) - 5)).padStart(6, "0")}`
            : position === "last"
              ? `bench_${String(Math.max(1, seed.scale - 10)).padStart(6, "0")}`
              : undefined;
        return {
          request:
            position === "first"
              ? await command({
                  id: `${OPERATION_PREFIX}users-first-${sample}`,
                  name: "users",
                  userId: streamerId,
                  staff: true,
                })
              : await component({
                  id: `${OPERATION_PREFIX}users-${position}-${sample}`,
                  customId: `users:v1:next:${cursor as string}`,
                }),
          async verify(response) {
            expect(response.status).toBe(200);
            const body = await responseText(response);
            expect(body).toContain("Sherpa users");
            expect(body).toContain("allowed_mentions");
          },
        };
      },
    })),
    {
      id: "discord.users.complete-eft",
      label: "Discord /users add EFT name",
      async prepare(_seed, sample) {
        await prepareUserDirectorySeed();
        return {
          request: await signedDiscordRequest(
            privateKey,
            discordContext(config, {
              id: `${OPERATION_PREFIX}users-complete-${sample}`,
              type: 5,
              userId: streamerId,
              staff: true,
              data: {
                custom_id: "users:v1:add_eft:bench_000001:bench_000001:bench-twitch-1:0",
                components: [
                  {
                    type: 18,
                    component: { type: 4, custom_id: "users:eft-name", value: "Completed PMC" },
                  },
                ],
              },
            }),
          ),
          async verify(response) {
            expect(await responseText(response)).toContain("Completed PMC");
          },
        };
      },
    },
    {
      id: "operator.legacy-repair.max-buckets",
      label: "Operator legacy repair with all 39 mode/map demand buckets",
      async prepare(seed, sample) {
        // Statistics fixtures deliberately change request states. This recovery fixture starts from assigned seed members.
        await env.DB.prepare("UPDATE help_requests SET state = 1 WHERE id <= ? AND state = 0")
          .bind(seed.scale)
          .run();
        const buckets = [0, 1, 2].flatMap((gameMode) =>
          TARKOV_MAPS.map((map) => ({ gameMode, mapId: map.id })),
        );
        const rows = Array.from({ length: 81 }, (_, index) => {
          const bucket = buckets[index % buckets.length] as (typeof buckets)[number];
          return {
            gameMode: bucket.gameMode,
            mapId: bucket.mapId,
            index: index + 1,
          };
        });
        await env.DB.prepare(
          `UPDATE raid_groups
           SET state = 2, outcome = 0, completed_at = ?, updated_at = ?
           WHERE id <= ?`,
        )
          .bind(Date.now(), Date.now(), seed.groupCount)
          .run();
        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO user_mappings
               (twitch_login, twitch_user_id, in_game_name, created_at, updated_at)
             SELECT printf('op_repair_%d', json_extract(value, '$.index')),
                    printf('op-repair-twitch-%d', json_extract(value, '$.index')),
                    printf('Repair PMC %d', json_extract(value, '$.index')), ?, ?
             FROM json_each(?)`,
          ).bind(Date.now(), Date.now(), JSON.stringify(rows)),
          env.DB.prepare(
            `INSERT INTO help_requests
               (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
                game_mode, map_id, objective, state, created_at, updated_at)
             SELECT 1, printf('bench-op-repair-%d', json_extract(value, '$.index')),
                    printf('op-repair-twitch-%d', json_extract(value, '$.index')),
                    printf('op_repair_%d', json_extract(value, '$.index')),
                    printf('Repair PMC %d', json_extract(value, '$.index')),
                    json_extract(value, '$.gameMode'), json_extract(value, '$.mapId'),
                    printf('Repair goal %d', json_extract(value, '$.index')),
                    0, ?, ?
             FROM json_each(?)`,
          ).bind(Date.now(), Date.now(), JSON.stringify(rows)),
        ]);
        return {
          request: new Request("https://benchmark.invalid/internal/repair-unassigned-requests", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${String((env as CloudflareEnvironment).SPIKE_DIAGNOSTICS_TOKEN)}`,
              "X-Benchmark-Sample": String(sample),
            },
          }),
          async verify(response) {
            expect(response.status).toBe(200);
            const result = await response.json();
            await env.DB.prepare(
              `UPDATE raid_groups
               SET state = 0, outcome = NULL, completed_at = NULL, updated_at = ?
               WHERE id <= ?`,
            )
              .bind(Date.now(), seed.groupCount)
              .run();
            expect(result).toMatchObject({ hasMore: true });
            expect(result).toEqual({ repaired: 80, hasMore: true });
          },
        };
      },
    },
    {
      id: "operator.follow-up.close-history",
      label: "Follow-up source close with 10,000 unrelated relationships",
      async prepare(seed) {
        const sourceIds = Array.from({ length: 10_000 }, (_, index) => seed.groupCount + index + 1);
        const targetId = seed.groupCount + 10_001;
        const groupIds = [...sourceIds, targetId];
        await env.DB.prepare(
          `INSERT INTO raid_groups
             (id, game_mode, sort_key, map_id, requester_capacity,
              automatic_fill, state, created_at, updated_at)
           SELECT value, 2, ? + (key + 1) * 1000000, 'customs', 4, 0, 1, ?, ?
           FROM json_each(?)`,
        )
          .bind(seed.maxSortKey, Date.now(), Date.now(), JSON.stringify(groupIds))
          .run();
        await env.DB.prepare(
          `INSERT INTO raid_group_follow_ups
             (source_group_id, target_group_id, created_at, updated_at)
           SELECT value, ?, ?, ? FROM json_each(?)`,
        )
          .bind(targetId, Date.now(), Date.now(), JSON.stringify(sourceIds))
          .run();
        const sourceId = sourceIds[0] as number;
        return {
          request: new Request("https://benchmark.invalid/internal/follow-up-close"),
          async execute(_worker, environment) {
            const startedAt = performance.now();
            await environment.DB.prepare(
              `UPDATE raid_groups
               SET state = 2, outcome = 1, completed_at = ?, updated_at = ?
               WHERE id = ?`,
            )
              .bind(Date.now(), Date.now(), sourceId)
              .run();
            return {
              response: new Response(null, { status: 204 }),
              wallMs: Number(Math.max(0, performance.now() - startedAt).toFixed(3)),
            };
          },
          async verify(response) {
            expect(response.status).toBe(204);
            await expect(
              env.DB.prepare(`SELECT count(*) AS count FROM raid_group_follow_ups`).first(),
            ).resolves.toEqual({ count: 9_999 });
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
            expect(await responseText(response)).toContain("hasLegacyUnassignedRequests");
          },
        });
      },
    },
  ];
}

async function seedCounts(seed: SeedState) {
  const result = await env.DB.batch<Record<string, number>>([
    env.DB.prepare("SELECT count(*) AS count FROM user_mappings"),
    env.DB.prepare("SELECT count(*) AS count FROM help_requests WHERE state IN (0, 1)"),
    env.DB.prepare("SELECT count(*) AS count FROM raid_groups WHERE state IN (0, 1)"),
    env.DB.prepare("SELECT count(*) AS count FROM raid_group_members WHERE state = 0"),
    env.DB.prepare("SELECT count(*) AS count FROM event_receipts"),
  ]);
  const count = (index: number) => Number(result[index]?.results[0]?.count ?? 0);
  expect(count(0)).toBe(seed.scale);
  expect(count(1)).toBe(seed.scale);
  expect(count(3)).toBe(seed.scale);
  expect(count(4)).toBe(seed.scale);
  return {
    scale: seed.scale,
    userMappings: count(0),
    activeRequests: count(1),
    openRaids: count(2),
    openMemberships: count(3),
    receipts: count(4),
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
