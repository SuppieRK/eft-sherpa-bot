import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { createWorker } from "../src";
import type { CommunityConfig } from "../src/config/community";
import { TARKOV_MAPS } from "../src/domain/maps/catalog";
import type { CloudflareEnvironment } from "../src/infrastructure/cloudflare/environment";
import { createTwitchEventSubSignature } from "../src/infrastructure/twitch/eventsub";

const SEED_CHUNK_SIZE = 1_000;
const RECEIPT_PREFIX = "seed-receipt-";
export const OPERATION_PREFIX = "bench-op-";
let lastTwitchTimestamp = 0;

export interface SeedState {
  scale: number;
  databaseBytes: number;
}

interface RequestSeed {
  gameMode: number;
  id: number;
  mapId: string;
}

function jsonRows<T>(rows: readonly T[]): string {
  return JSON.stringify(rows);
}

async function clearDatabase(): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM help_requests"),
    env.DB.prepare("DELETE FROM user_mappings"),
    env.DB.prepare("DELETE FROM community_state"),
    env.DB.prepare("DELETE FROM event_receipts"),
    env.DB.prepare("DELETE FROM staff_leader_statistics"),
    env.DB.prepare(
      `UPDATE staff_statistics_summary
       SET submitted_requests = 0, helped_requests = 0, open_requests = 0,
           canceled_requests = 0, credited_leader_count = 0
       WHERE singleton = 1`,
    ),
    env.DB.prepare("DELETE FROM sqlite_sequence WHERE name='help_requests'"),
  ]);
}

async function insertSeedChunk(
  requests: readonly RequestSeed[],
  timestamp: number,
): Promise<number> {
  const requestJson = jsonRows(requests);
  const results = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO user_mappings
       (twitch_login, twitch_user_id, discord_user_id, in_game_name, created_at, updated_at,twitch_link_verified_at)
       SELECT printf('bench_%06d', json_extract(value, '$.id')),
              printf('bench-twitch-%d', json_extract(value, '$.id')),
              printf('bench-discord-%d', json_extract(value, '$.id')),
              printf('PMC %d', json_extract(value, '$.id')), ?, ?,1
       FROM json_each(?)`,
    ).bind(timestamp, timestamp, requestJson),
    env.DB.prepare(
      `INSERT INTO help_requests
       (id, source_platform, source_delivery_id, discord_user_id, twitch_user_id,
        twitch_login, in_game_name, game_mode, map_id, objective, state,
        created_at, updated_at)
       SELECT json_extract(value, '$.id'), 1,
              printf('seed-request-%d', json_extract(value, '$.id')),
              printf('bench-discord-%d', json_extract(value, '$.id')),
              printf('bench-twitch-%d', json_extract(value, '$.id')),
              printf('bench_%06d', json_extract(value, '$.id')),
              printf('PMC %d', json_extract(value, '$.id')),
              json_extract(value, '$.gameMode'),
              json_extract(value, '$.mapId'),
              printf('Seeded goal %d', json_extract(value, '$.id')),
              1, ?, ?
       FROM json_each(?)`,
    ).bind(timestamp, timestamp, requestJson),
    env.DB.prepare(
      `INSERT INTO event_receipts (platform, delivery_id, event_type, received_at)
       SELECT json_extract(value, '$.id') % 2,
              printf('${RECEIPT_PREFIX}%d', json_extract(value, '$.id')), 'seed', ?
       FROM json_each(?)`,
    ).bind(timestamp, requestJson),
  ]);
  return Number(results.at(-1)?.meta.size_after ?? 0);
}

export async function seedDatabase(scale: number): Promise<SeedState> {
  await clearDatabase();
  const timestamp = Date.now();

  let databaseBytes = 0;
  for (let start = 0; start < scale; start += SEED_CHUNK_SIZE) {
    const rows = Array.from({ length: Math.min(SEED_CHUNK_SIZE, scale - start) }, (_, offset) => {
      const id = start + offset + 1;
      const map = TARKOV_MAPS[id % TARKOV_MAPS.length];
      if (!map) throw new Error("Missing benchmark map");
      return { id, gameMode: id % 10 < 7 ? 2 : id % 10 < 9 ? 1 : 0, mapId: map.id };
    });
    databaseBytes = await insertSeedChunk(rows, timestamp);
  }
  const communityResult = await env.DB.prepare(
    `INSERT INTO community_state
     (community_id, receipt_cleanup_after, created_at, updated_at)
     VALUES ('butcoffee', ?, ?, ?)`,
  )
    .bind(timestamp + 15 * 60 * 1_000, timestamp, timestamp)
    .run();
  databaseBytes = Number(communityResult.meta.size_after ?? databaseBytes);
  return {
    scale,
    databaseBytes,
  };
}

export async function resetOperationFixture(seed: SeedState): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM help_requests WHERE id > ?").bind(seed.scale),
    env.DB.prepare("DELETE FROM user_mappings WHERE twitch_login LIKE 'op\\_%' ESCAPE '\\'"),
    env.DB.prepare(
      "UPDATE activity_board_messages SET message_id=NULL,version=0,rendered=0,anchor_map=NULL,anchor_time=NULL,anchor_id=NULL,direction=1,lease_token=NULL,lease_until=NULL",
    ),
    env.DB.prepare(
      "UPDATE help_requests SET board_visible=NULL,updated_at=updated_at WHERE id<=10 AND board_visible=1",
    ),
    env.DB.prepare("DELETE FROM recent_activity"),
    env.DB.prepare("DELETE FROM twitch_link_attempts"),
    env.DB.prepare("DELETE FROM event_receipts WHERE delivery_id LIKE 'bench-op-%'"),
    env.DB.prepare(
      `UPDATE community_state

SET receipt_cleanup_after=?, updated_at=?
       WHERE community_id = 'butcoffee'`,
    ).bind(Date.now() + 15 * 60 * 1_000, Date.now()),
    env.DB.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'help_requests'").bind(
      seed.scale,
    ),
  ]);
}

export async function seedExpiredReceiptBacklog(count: number): Promise<void> {
  const expiredAt = Date.now() - 48 * 60 * 60 * 1_000;
  await env.DB.prepare(
    `UPDATE community_state SET receipt_cleanup_after = 0 WHERE community_id = 'butcoffee'`,
  ).run();
  for (let start = 0; start < count; start += SEED_CHUNK_SIZE) {
    const end = Math.min(count, start + SEED_CHUNK_SIZE);
    const rows = Array.from({ length: end - start }, (_, offset) => start + offset);
    // Benchmark setup is intentionally ordered and excluded from the measured request window.
    await env.DB.prepare(
      `INSERT INTO event_receipts (platform, delivery_id, event_type, received_at)
       SELECT 1, printf('bench-op-expired-%d', value), 'command:queue', ? + value
       FROM json_each(?)`,
    )
      .bind(expiredAt, JSON.stringify(rows))
      .run();
  }
}

export async function prepareStatisticsSeed(seed: SeedState, streamer: string) {
  // Retain a large open set and scale closed history with the fixture.
  await env.DB.prepare(
    `UPDATE help_requests SET
      taken_by_discord_user_id=CASE WHEN id%4=0 THEN NULL WHEN id%5=0 THEN ?
        ELSE printf('bench-leader-%02d',id%13) END,
      state=iif(id%4=0,3,2)
      WHERE id<=? AND state=1`,
  )
    .bind(streamer, seed.scale / 2)
    .run();
}

export async function prepareUserDirectorySeed(): Promise<void> {
  await env.DB.prepare(
    `UPDATE user_mappings
     SET twitch_user_id = CASE
           WHEN CAST(substr(twitch_login, 7) AS INTEGER) % 5 = 0 THEN NULL ELSE twitch_user_id END,
         discord_user_id = CASE
           WHEN CAST(substr(twitch_login, 7) AS INTEGER) % 3 = 1 THEN NULL ELSE discord_user_id END,
         in_game_name = CASE
           WHEN CAST(substr(twitch_login, 7) AS INTEGER) % 4 = 1 THEN NULL ELSE in_game_name END
     WHERE twitch_login GLOB 'bench_[0-9]*'`,
  ).run();
}

export async function seedOperationMapping(input: {
  suffix: string;
  discordUserId?: string;
  twitchUserId?: string;
}): Promise<void> {
  const timestamp = Date.now();
  await env.DB.prepare(
    `INSERT INTO user_mappings
     (twitch_login, twitch_user_id, discord_user_id, discord_display_name,
      in_game_name, created_at, updated_at,twitch_link_verified_at)
     VALUES (?, ?, ?, 'Benchmark Viewer', 'Benchmark PMC', ?, ?,1)`,
  )
    .bind(
      `op_${input.suffix}`,
      input.twitchUserId ?? `bench-op-${input.suffix}`,
      input.discordUserId ?? null,
      timestamp,
      timestamp,
    )
    .run();
}

export async function seedOperationBookings(input: {
  seed: SeedState;
  suffix: string;
  bookingCount: number;
}): Promise<number> {
  const timestamp = Date.now();
  const requestRows = Array.from({ length: input.bookingCount }, (_, index) => ({
    id: input.seed.scale + index + 1,
    position: index + 1,
  }));
  for (const row of requestRows) {
    await seedOperationMapping({
      suffix: `${input.suffix}_${row.position}`,
      discordUserId: `${OPERATION_PREFIX}discord-${input.suffix}-${row.position}`,
      twitchUserId: `${OPERATION_PREFIX}twitch-${input.suffix}-${row.position}`,
    });
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO help_requests
       (id, source_platform, source_delivery_id, discord_user_id, twitch_user_id,
        twitch_login, in_game_name, game_mode, map_id, objective, state,
        created_at, updated_at)
       SELECT json_extract(value, '$.id'), 0,
              printf('bench-op-seed-${input.suffix}-%d', json_extract(value, '$.position')),
              printf('${OPERATION_PREFIX}discord-${input.suffix}-%d', json_extract(value, '$.position')),
              printf('${OPERATION_PREFIX}twitch-${input.suffix}-%d', json_extract(value, '$.position')),
              printf('op_${input.suffix}_%d', json_extract(value, '$.position')),
              printf('Benchmark PMC %d', json_extract(value, '$.position')),
              ?, 'customs', printf('Benchmark goal %d', json_extract(value, '$.position')),
              1, ?, ? FROM json_each(?)`,
    ).bind(2, timestamp, timestamp, jsonRows(requestRows)),
  ]);

  return input.seed.scale + 1;
}
export function queueRequestId(scale: number, percentile: 10 | 50 | 90): number {
  return Math.max(1, Math.ceil((scale * percentile) / 100));
}

export function encodeHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function signedDiscordRequest(privateKey: CryptoKey, body: unknown): Promise<Request> {
  const timestamp = String(Math.floor(Date.now() / 1_000));
  const rawBody = JSON.stringify(body);
  const signature = encodeHex(
    await crypto.subtle.sign(
      "Ed25519",
      privateKey,
      new TextEncoder().encode(`${timestamp}${rawBody}`),
    ),
  );
  return new Request("https://benchmark.invalid/webhooks/discord/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": signature,
      "X-Signature-Timestamp": timestamp,
    },
    body: rawBody,
  });
}

export function discordContext(
  config: CommunityConfig,
  input: {
    id: string;
    type: 2 | 3 | 5;
    data: Record<string, unknown>;
    userId: string;
    staff?: boolean;
    messageId?: string;
  },
): Record<string, unknown> {
  return {
    id: input.id,
    token: `token-${input.id}`,
    application_id: config.discord.applicationId,
    guild_id: config.discord.guildId,
    channel_id: input.staff ? config.discord.staffChannelId : config.discord.requestChannelId,
    member: {
      user: { id: input.userId, username: "BenchmarkViewer" },
      roles: input.staff ? [config.discord.volunteerRoleId] : [],
    },
    ...(input.messageId === undefined ? {} : { message: { id: input.messageId } }),
    type: input.type,
    data: input.data,
  };
}

export function discordRequestModal(
  config: CommunityConfig,
  input: {
    id: string;
    userId: string;
    twitchLogin: string;
    gameMode?: "pvp-seasonal" | "pvp" | "pve";
  },
): Record<string, unknown> {
  const text = (customId: string, value: string) => ({
    type: 18,
    component: { type: 4, custom_id: customId, value },
  });
  return discordContext(config, {
    id: input.id,
    type: 5,
    userId: input.userId,
    data: {
      custom_id: `request:create:v2:${input.gameMode ?? "pve"}`,
      components: [
        text("request:in-game-name", "Benchmark PMC"),
        { type: 18, component: { type: 3, custom_id: "request:map", values: ["customs"] } },
        text("request:objective", "Benchmark objective"),
        text("request:notes", "Benchmark notes"),
      ],
    },
  });
}

export async function signedTwitchRequest(input: {
  text: string;
  deliveryId: string;
  twitchUserId: string;
  twitchLogin: string;
  eventSubSecret: string;
  broadcasterUserId: string;
}): Promise<Request> {
  lastTwitchTimestamp = Math.max(Date.now(), lastTwitchTimestamp + 1);
  const timestamp = new Date(lastTwitchTimestamp).toISOString();
  const body = JSON.stringify({
    subscription: { type: "channel.chat.message" },
    event: {
      broadcaster_user_id: input.broadcasterUserId,
      broadcaster_user_login: "butcoffee",
      chatter_user_id: input.twitchUserId,
      chatter_user_login: input.twitchLogin,
      message_id: `${input.deliveryId}-message`,
      message: { text: input.text },
    },
  });
  const signature = await createTwitchEventSubSignature(
    input.eventSubSecret,
    input.deliveryId,
    timestamp,
    body,
  );
  return new Request("https://benchmark.invalid/webhooks/twitch/eventsub", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Twitch-Eventsub-Message-Id": input.deliveryId,
      "Twitch-Eventsub-Message-Timestamp": timestamp,
      "Twitch-Eventsub-Message-Signature": signature,
      "Twitch-Eventsub-Message-Type": "notification",
      "Twitch-Eventsub-Subscription-Type": "channel.chat.message",
    },
    body,
  });
}

export async function runWorkerRequest(
  worker: ReturnType<typeof createWorker>,
  environment: CloudflareEnvironment,
  request: Request,
): Promise<{ response: Response; wallMs: number }> {
  const context = createExecutionContext();
  const startedAt = performance.now();
  const response = await worker.fetch(
    request as Parameters<typeof worker.fetch>[0],
    environment,
    context,
  );
  await waitOnExecutionContext(context);
  return {
    response,
    wallMs: Number(Math.max(0, performance.now() - startedAt).toFixed(3)),
  };
}
