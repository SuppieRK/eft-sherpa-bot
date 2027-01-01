import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

it("backfills beyond a sweep batch and preserves history with no previously opened board", async () => {
  const { MIGRATION_DB: db, TEST_MIGRATIONS: migrations } = env as typeof env & {
    MIGRATION_DB: D1Database;
    TEST_MIGRATIONS: Parameters<typeof applyD1Migrations>[1];
  };
  await applyD1Migrations(db, migrations.slice(0, 16));
  const input = JSON.stringify(Array.from({ length: 3600 }, (_, i) => i));
  await db.batch([
    db
      .prepare(
        "INSERT INTO user_mappings(twitch_login,discord_user_id,created_at,updated_at) SELECT 'v'||value,'u'||value,1,1 FROM json_each(?)",
      )
      .bind(input),
    db
      .prepare(`INSERT INTO help_requests(source_platform,source_delivery_id,twitch_login,discord_user_id,in_game_name,map_id,objective,state,created_at,updated_at,game_mode)
 SELECT 0,'d'||value,'v'||value,'u'||value,'Player','woods','Extract',iif(value<3300,1,2),1,1,value%3 FROM json_each(?)`)
      .bind(input),
    db
      .prepare(
        "INSERT INTO recent_activity SELECT 0,'u'||value,iif(value<1500,?,1) FROM json_each(?) WHERE value<3300",
      )
      .bind(Date.now(), input),
  ]);
  const before = await db.prepare("SELECT * FROM staff_statistics_summary").raw();
  await applyD1Migrations(db, migrations.slice(16, 17));
  expect(
    await db
      .prepare(
        "SELECT open_count,available_count,protected_count,version FROM activity_board_messages",
      )
      .raw(),
  ).toEqual(Array(3).fill([1100, 500, 0, 0]));
  expect(
    await db.prepare("SELECT count(*) n FROM recent_activity WHERE expiry_processed=1").first("n"),
  ).toBe(1800);
  expect(await db.prepare("SELECT * FROM staff_statistics_summary").raw()).toEqual(before);
  expect(await db.prepare("SELECT count(*) n FROM help_requests WHERE state=2").first("n")).toBe(
    300,
  );
  await applyD1Migrations(db, migrations.slice(17, 19));
  const cleanup = migrations[19];
  if (!cleanup) throw new Error("Missing migration 0020");
  const invalid = {
    ...cleanup,
    queries: cleanup.queries.map((q) =>
      q.replace("SELECT count(*),count(board_visible)", "SELECT count(*)+1,count(board_visible)"),
    ),
  };
  await expect(applyD1Migrations(db, [invalid])).rejects.toThrow("CHECK constraint");
  expect(await db.prepare("SELECT * FROM staff_statistics_summary").raw()).toEqual(before);
  await applyD1Migrations(db, [cleanup]);
  expect(
    await db
      .prepare("SELECT open_count,available_count,version FROM activity_board_messages")
      .raw(),
  ).toEqual(Array(3).fill([1100, 500, 0]));
  expect(await db.prepare("SELECT count(*) FROM help_requests WHERE state=2").raw()).toEqual([
    [300],
  ]);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
  const after20 = await db.prepare("SELECT * FROM staff_statistics_summary").raw();
  await applyD1Migrations(db, migrations.slice(20, 21));
  expect(await db.prepare("SELECT count(*) FROM users").raw()).toEqual([[3600]]);
  expect(
    await db.prepare("SELECT open_count,available_count FROM activity_board_messages").raw(),
  ).toEqual(Array(3).fill([1100, 500]));
  expect(await db.prepare("SELECT * FROM staff_statistics_summary").raw()).toEqual(after20);
  expect(await db.prepare("PRAGMA foreign_key_check").raw()).toEqual([]);
}, 20000);
