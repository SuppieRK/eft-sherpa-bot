import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("help request schema", () => {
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

  it.each([
    ["SELECT 1 FROM users WHERE twitch_user_id='t'", "sqlite_autoindex_users"],
    ["SELECT 1 FROM users WHERE discord_user_id='d'", "PRIMARY KEY"],
    [
      "SELECT last_active_at FROM users WHERE expiry_processed IS NULL AND last_active_at<=1 ORDER BY last_active_at LIMIT 100",
      "expiry_due",
    ],
    [
      "SELECT in_game_name FROM help_requests WHERE discord_user_id='d' ORDER BY created_at DESC,id DESC LIMIT 1",
      "latest_booking",
    ],
    [
      "SELECT id FROM help_requests WHERE discord_user_id='d' AND state=1 ORDER BY taken_by_discord_user_id IS NULL,map_id,created_at,id LIMIT 11",
      "personal_queue",
    ],
    [
      "SELECT id FROM help_requests WHERE game_mode=2 AND state=1 ORDER BY created_at,id LIMIT 11",
      "reviewable_requests",
    ],
  ])("seeks %s using %s", async (query, index) => {
    const plan = JSON.stringify(await env.DB.prepare(`EXPLAIN QUERY PLAN ${query}`).raw());
    expect(plan).toContain(index);
    expect(plan).not.toContain("TEMP B-TREE");
  });
  it("requires a Discord parent, validates EFT and limits large fields", async () => {
    await env.DB.prepare("INSERT INTO users(discord_user_id) VALUES('d')").run();
    const insert = (id: string, name: string, goal: string, note: string) =>
      env.DB.prepare(
        "INSERT INTO help_requests(discord_user_id,source_delivery_id,in_game_name,game_mode,map_id,objective,notes,created_at,updated_at) VALUES(?,'id',?,2,'map',?,?,1,1)",
      )
        .bind(id, name, goal, note)
        .run();
    await expect(insert("none", "PMC", "goal", "note")).rejects.toThrow();
    await expect(insert("d", " ", "goal", "note")).rejects.toThrow();
    await expect(insert("d", "PMC", "x".repeat(151), "note")).rejects.toThrow();
    await expect(insert("d", "PMC", "goal", "n".repeat(251))).rejects.toThrow();
  });
});
