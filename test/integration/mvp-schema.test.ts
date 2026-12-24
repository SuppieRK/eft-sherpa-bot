import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const now = "2096-08-15T20:00:00.000Z";
const nowEpoch = Date.parse(now);

async function insertMapping(login: string, id: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO user_mappings
       (twitch_login, twitch_user_id, created_at, updated_at)
     VALUES (?, ?, ?, ?)`,
  )
    .bind(login, id, nowEpoch, nowEpoch)
    .run();
}

describe("help request schema", () => {
  it("keeps activity, publication and pending authorizations separate from bookings", async () => {
    const result = await env.DB.prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'
         AND name <> 'd1_migrations'
       ORDER BY name`,
    ).all<{ name: string }>();
    expect(result.results.map((row) => row.name)).toEqual(
      [
        "activity_board_messages",
        "recent_activity",
        "twitch_link_attempts",
        "event_receipts",
        "help_requests",
        "staff_leader_statistics",
        "staff_statistics_summary",
        "community_state",
        "user_mappings",
      ].sort(),
    );
  });

  it("installs the statistics rollup index and transactional maintenance triggers", async () => {
    const index = await env.DB.prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'index' AND name = 'staff_leader_statistics_rank_idx'`,
    ).first<{ name: string }>();
    const triggers = await env.DB.prepare(
      `SELECT name FROM sqlite_schema
       WHERE type = 'trigger' AND name LIKE 'staff_statistics_%'
       ORDER BY name`,
    ).all<{ name: string }>();
    expect(index?.name).toBe("staff_leader_statistics_rank_idx");
    expect(triggers.results.map((trigger) => trigger.name)).toEqual([
      "staff_statistics_leader_delete",
      "staff_statistics_leader_insert",
      "staff_statistics_request_delete",
      "staff_statistics_request_insert",
      "staff_statistics_request_state_update",
    ]);
  });

  it("uses the ranking index for bounded staff leader reads", async () => {
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT discord_user_id, helped_requests
       FROM staff_leader_statistics
       ORDER BY helped_requests DESC, discord_user_id ASC
       LIMIT 10`,
    ).all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail).join(" ");
    expect(details).toContain("staff_leader_statistics_rank_idx");
    expect(details).not.toContain("USE TEMP B-TREE");
  });

  it("uses the login index for cascading a rename across open and closed requests", async () => {
    const plan = await env.DB.prepare(
      "EXPLAIN QUERY PLAN UPDATE user_mappings SET twitch_login='renamed' WHERE twitch_login='former'",
    ).all<{ detail: string }>();
    const paths = plan.results.map((row) => row.detail).join(" ");
    expect(paths).not.toContain("SCAN help_requests");
    expect(paths).toContain("help_requests_one_active_mode_map_per_twitch");
  });

  it("does not store derived request references or queue sequence", async () => {
    const columns = await env.DB.prepare(`PRAGMA table_info(help_requests)`).all<{
      name: string;
    }>();
    expect(columns.results.map((column) => column.name)).not.toEqual(
      expect.arrayContaining(["reference", "queue_sequence"]),
    );
  });

  it("stores finite states and timestamps as integers", async () => {
    await insertMapping("compact", "compact-id");
    await env.DB.prepare(
      `INSERT INTO help_requests
         (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
          map_id, objective, created_at, updated_at)
       VALUES (1, 'compact', 'compact-id', 'compact', 'PMC', 'customs', 'Task', ?, ?)`,
    )
      .bind(nowEpoch, nowEpoch)
      .run();
    const stored = await env.DB.prepare(
      `SELECT typeof(source_platform) AS platformType, typeof(state) AS stateType,
              typeof(created_at) AS timestampType FROM help_requests WHERE source_delivery_id = 'compact'`,
    ).first<{ platformType: string; stateType: string; timestampType: string }>();
    expect(stored).toEqual({
      platformType: "integer",
      stateType: "integer",
      timestampType: "integer",
    });
  });

  it("rejects missing identity and out-of-range objective or notes", async () => {
    await insertMapping("viewer", "twitch-viewer");
    await expect(
      env.DB.prepare(
        `INSERT INTO help_requests
           (source_platform, source_delivery_id, twitch_login, in_game_name,
            map_id, objective, created_at, updated_at)
         VALUES (0, 'missing-id', 'viewer', 'PMC', 'customs', 'Task', ?, ?)`,
      )
        .bind(nowEpoch, nowEpoch)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(
        `INSERT INTO help_requests
           (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
            map_id, objective, created_at, updated_at)
         VALUES (1, 'long-goal', 'twitch-viewer', 'viewer', 'PMC', 'customs', ?, ?, ?)`,
      )
        .bind("x".repeat(151), nowEpoch, nowEpoch)
        .run(),
    ).rejects.toThrow();
    await expect(
      env.DB.prepare(
        `INSERT INTO help_requests
           (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
            map_id, objective, notes, created_at, updated_at)
         VALUES (1, 'long-notes', 'twitch-viewer', 'viewer', 'PMC', 'customs',
                 'Task', ?, ?, ?)`,
      )
        .bind("n".repeat(251), nowEpoch, nowEpoch)
        .run(),
    ).rejects.toThrow();
  });

  it("defaults existing-shape writes to PvE and allows one active request per mode and map", async () => {
    await insertMapping("viewer", "twitch-viewer");
    const insert = (delivery: string) =>
      env.DB.prepare(
        `INSERT INTO help_requests
           (source_platform, source_delivery_id, twitch_user_id, twitch_login,
            in_game_name, map_id, objective, created_at, updated_at)
         VALUES (1, ?, 'twitch-viewer', 'viewer', 'viewer', 'customs', 'Task', ?, ?)`,
      )
        .bind(delivery, nowEpoch, nowEpoch)
        .run();
    await insert("one");
    await expect(insert("two")).rejects.toThrow();
    await expect(
      env.DB.prepare(
        `INSERT INTO help_requests
           (source_platform, source_delivery_id, twitch_user_id, twitch_login,
            in_game_name, game_mode, map_id, objective, created_at, updated_at)
         VALUES (1, 'pvp', 'twitch-viewer', 'viewer', 'viewer', 1, 'customs', 'Task', ?, ?)`,
      )
        .bind(nowEpoch, nowEpoch)
        .run(),
    ).resolves.toBeDefined();
    expect(
      await env.DB.prepare(
        `SELECT game_mode AS gameMode, typeof(game_mode) AS storageType
         FROM help_requests WHERE source_delivery_id = 'one'`,
      ).first(),
    ).toEqual({ gameMode: 2, storageType: "integer" });
    await env.DB.prepare(`UPDATE help_requests SET state = 2 WHERE game_mode = 2`).run();
    await expect(insert("three")).resolves.toBeDefined();
  });
});
