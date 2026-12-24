import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { seedLegacyBooking } from "../fixtures/booking";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const db = env.DB;
const repo = new D1MvpRepository(db);
const now = Date.now();
function book(id: string, mapId = "woods", gameMode: "pve" | "pvp" = "pve", owner = "viewer") {
  return seedLegacyBooking({
    sourcePlatform: "twitch",
    sourceDeliveryId: id,
    twitchUserId: owner,
    twitchLogin: owner,
    gameMode,
    inGameName: "PMC",
    mapId,
    objective: "Extract",
    observedAt: new Date(now),
  });
}
const counts = () =>
  db
    .prepare(
      "SELECT game_mode,open_count,available_count FROM activity_board_messages ORDER BY game_mode",
    )
    .raw();
it("adds and subtracts each contribution exactly once, including hidden siblings and replays", async () => {
  await db
    .prepare(
      "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,twitch_link_verified_at,created_at,updated_at) VALUES('viewer','viewer','d',1,1,1)",
    )
    .run();
  const input = {
    sourceDeliveryId: "one",
    discordUserId: "d",
    gameMode: "pve" as const,
    mapId: "woods",
    objective: "Extract",
    inGameName: "PMC",
    observedAt: new Date(now),
  };
  expect(await repo.createRequest(input)).toMatchObject({ outcome: "created" });
  expect(await repo.createRequest(input)).toMatchObject({ outcome: "duplicate_delivery" });
  expect(await repo.createRequest({ ...input, sourceDeliveryId: "duplicate" })).toMatchObject({
    outcome: "already_active",
  });
  await repo.createRequest({
    ...input,
    sourceDeliveryId: "two",
    gameMode: "pvp",
    mapId: "customs",
  });
  const id = 1;
  expect(await counts()).toEqual([
    [0, 0, 0],
    [1, 1, 1],
    [2, 1, 1],
  ]);
  const args = {
    requestId: id,
    actor: "guide",
    streamer: true,
    revision: 0,
    now,
  };
  expect(await repo.changeAssignment({ ...args, action: "take" })).toBe(true);
  expect(await counts()).toEqual([
    [0, 0, 0],
    [1, 1, 0],
    [2, 1, 0],
  ]);
  expect(await repo.changeAssignment({ ...args, action: "release", revision: 1 })).toBe(true);
  expect(await counts()).toEqual([
    [0, 0, 0],
    [1, 1, 1],
    [2, 1, 1],
  ]);
  await db.prepare("UPDATE help_requests SET state=3").run();
  expect(await counts()).toEqual([
    [0, 0, 0],
    [1, 0, 0],
    [2, 0, 0],
  ]);
  expect(
    await db
      .prepare("SELECT count(*) n FROM activity_board_messages WHERE version>rendered")
      .first("n"),
  ).toBe(0);
});

it("retains Manage after retirement and stops counting an unreachable viewer after release", async () => {
  const id = await book("retired");
  const args = {
    requestId: id,
    actor: "guide",
    streamer: true,
    revision: 0,
    now,
  };
  expect(await repo.changeAssignment({ ...args, action: "take" })).toBe(true);
  await db.exec(
    "UPDATE user_mappings SET twitch_login='retired-abcdef0123456789' WHERE twitch_user_id='viewer'",
  );
  expect(
    await db.prepare("SELECT board_visible,taken_by_discord_user_id FROM help_requests").raw(),
  ).toEqual([[1, "guide"]]);
  expect(await repo.changeAssignment({ ...args, action: "release", revision: 1 })).toBe(true);
  expect((await counts())[2]).toEqual([2, 1, 0]);
});

it("keeps a retired account reachable through verified Discord until reset", async () => {
  await book("linked");
  await db.exec(
    "UPDATE user_mappings SET discord_user_id='viewer-discord',twitch_link_verified_at=updated_at WHERE twitch_user_id='viewer'",
  );
  await db.exec(
    "UPDATE user_mappings SET twitch_login='retired-abcdef0123456789' WHERE twitch_user_id='viewer'",
  );
  expect((await counts())[2]).toEqual([2, 1, 1]);
  await db.exec(
    "UPDATE user_mappings SET discord_user_id=NULL,twitch_link_verified_at=NULL WHERE twitch_user_id='viewer'",
  );
  expect((await counts())[2]).toEqual([2, 1, 0]);
});

it("aborts a guarded removal when its counter write fails and rolls back a later batch failure", async () => {
  const requestId = await book("rollback");
  const before = await counts();
  const remove = () =>
    repo.removeOpenRequest({
      requestId,
      mode: 2,
      streamer: true,
      revision: 0,
      now,
    });
  await db
    .prepare(
      "CREATE TRIGGER reject_counts BEFORE UPDATE OF open_count ON activity_board_messages BEGIN SELECT RAISE(ABORT,'rejected count'); END",
    )
    .run();
  try {
    await expect(remove()).rejects.toThrow("rejected count");
  } finally {
    await db.exec("DROP TRIGGER reject_counts");
  }
  await expect(
    db.batch([
      db.prepare("UPDATE help_requests SET state=3"),
      db.prepare("UPDATE activity_board_messages SET available_count=-1"),
    ]),
  ).rejects.toThrow("invalid mode counts");
  expect(await counts()).toEqual(before);
  expect(await db.prepare("SELECT count(*) n FROM recent_activity").first("n")).toBe(1);
  expect(await remove()).toBe(true);
  expect(await counts()).toEqual([
    [0, 0, 0],
    [1, 0, 0],
    [2, 0, 0],
  ]);
});

it("resolves concurrent Take and Remove exactly once, including a stale revision after release", async () => {
  const requestId = await book("race");
  const args = {
    requestId,
    mode: 2,
    streamer: true,
    actor: "streamer",
    revision: 0,
    now,
  };
  const remove = async () => Boolean(await repo.removeOpenRequest({ ...args }));
  const [taken, removed] = await Promise.all([
    repo.changeAssignment({ ...args, action: "take" }),
    remove(),
  ]);
  expect([taken, removed].sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
  if (taken) {
    expect((await counts())[2]).toEqual([2, 1, 0]);
    expect(await repo.changeAssignment({ ...args, action: "release", revision: 1 })).toBe(true);
    expect(await remove()).toBe(false);
  }
  expect((await counts())[2]).toEqual(taken ? [2, 1, 1] : [2, 0, 0]);
});

it("compares mixed operations to a fresh count from bookings, live assignments and observations after each step", async () => {
  let seed = 119;
  const random = (size: number) => {
    seed = (seed * 16807) % 2147483647;
    return seed % size;
  };
  for (let i = 0; i < 60; i++) {
    // Each transition depends on the state under test.
    const owner = `v${random(4)}`;
    const id = random(3);
    const map = ["woods", "customs", "factory"][id] ?? "woods";
    const mode = id === 0 ? "pvp" : "pve";
    const row = await db
      .prepare(
        "SELECT id,coalesce(action_revision,0) rev,taken_by_discord_user_id leader FROM help_requests WHERE twitch_user_id=? AND map_id=? AND state=1",
      )
      .bind(owner, map)
      .first<{ id: number; rev: number; leader: string | null }>();
    if (!row) await book(`step${i}`, map, mode, owner);
    else {
      const action = row.leader
        ? random(2)
          ? "release"
          : "complete"
        : random(2)
          ? "remove"
          : "take";
      if (action === "remove")
        await repo.removeOpenRequest({
          requestId: row.id,
          revision: row.rev,
          mode: id === 0 ? 1 : 2,
          streamer: true,
          now,
        });
      else
        await repo.changeAssignment({
          action,
          requestId: row.id,
          revision: row.rev,
          actor: "staff",
          streamer: true,
          now,
        });
    }
    const expected = await db
      .prepare(`WITH facts AS (
     SELECT r.id,r.game_mode,
      EXISTS(SELECT 1 FROM help_requests s WHERE s.state=1 AND s.twitch_user_id=r.twitch_user_id AND s.taken_by_discord_user_id IS NOT NULL) busy,
      EXISTS(SELECT 1 FROM recent_activity a WHERE a.platform=1 AND a.user_id=r.twitch_user_id AND a.last_active_at>? ) recent
     FROM help_requests r WHERE r.state IN(0,1))
     SELECT b.game_mode,count(f.id),count(f.id) FILTER(WHERE NOT busy AND recent)
     FROM activity_board_messages b LEFT JOIN facts f USING(game_mode) GROUP BY b.game_mode ORDER BY b.game_mode`)
      .bind(now - 3600000)
      .raw();
    expect(await counts(), `step ${i}`).toEqual(expected);
  }
}, 20000);

it("uses the partial indexes for tied timestamps, later dates and the expiration batch", async () => {
  for (const [range, index] of [
    [
      "SELECT id FROM help_requests WHERE game_mode=2 AND state IN (0,1) AND created_at=1 AND id>10 ORDER BY created_at,id LIMIT 11",
      "reviewable_requests",
    ],
    [
      "SELECT id FROM help_requests WHERE game_mode=2 AND state IN (0,1) AND created_at<1 ORDER BY created_at DESC,id DESC LIMIT 11",
      "reviewable_requests",
    ],
    [
      "SELECT platform,user_id FROM recent_activity WHERE expiry_processed IS NULL AND last_active_at<=1 ORDER BY last_active_at LIMIT 100",
      "recent_activity_expiry",
    ],
  ] as const) {
    const { results } = await db.prepare(`EXPLAIN QUERY PLAN ${range}`).all<{ detail: string }>();
    expect(results[0]?.detail).toContain(index);
    expect(results[0]?.detail).toContain("SEARCH");
    expect(JSON.stringify(results)).not.toContain("TEMP B-TREE");
  }
});

it("clears expiry on a renewal and keeps independent sources on reset", async () => {
  await book("old");
  await db
    .prepare("UPDATE user_mappings SET discord_user_id='other',twitch_link_verified_at=?")
    .bind(now)
    .run();
  await db
    .prepare("INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(0,'other',?)")
    .bind(now)
    .run();
  await db.exec("UPDATE recent_activity SET expiry_processed=1");
  expect((await counts())[2]).toEqual([2, 1, 0]);
  await db
    .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(1,'viewer',?)
 ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at,expiry_processed=NULL`)
    .bind(now + 1)
    .run();
  expect(
    await db.prepare("SELECT expiry_processed FROM recent_activity WHERE platform=1").raw(),
  ).toEqual([[null]]);
  await db
    .prepare("UPDATE user_mappings SET discord_user_id=NULL,updated_at=?")
    .bind(now + 2)
    .run();
  expect(await db.prepare("SELECT platform FROM recent_activity").raw()).toEqual([[1]]);
  await db.exec("UPDATE recent_activity SET expiry_processed=1 WHERE expiry_processed IS NULL");
  expect((await counts())[2]).toEqual([2, 1, 0]);
  await db.exec("UPDATE help_requests SET state=3");
  expect(await db.prepare("SELECT platform FROM recent_activity").raw()).toEqual([]);
});

it("keeps all mode totals even before a board has been published", async () => {
  await book("permanent");
  const before = await counts();
  await expect(
    db.prepare("DELETE FROM activity_board_messages WHERE game_mode=2").run(),
  ).rejects.toThrow("permanent mode counts");
  expect(await counts()).toEqual(before);
});

it("allows only one assignment when the same viewer is taken in two modes", async () => {
  const one = await book("one");
  const two = await book("two", "customs", "pvp");
  const take = (requestId: number, actor: string) =>
    repo.changeAssignment({ requestId, actor, action: "take", revision: 0, streamer: true, now });
  const claims = await Promise.all([take(one, "a"), take(two, "b")]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(
    await db
      .prepare("SELECT count(taken_by_discord_user_id),count(board_visible) FROM help_requests")
      .raw(),
  ).toEqual([[1, 1]]);
});
it("credits a completion only if it wins against streamer removal", async () => {
  const requestId = await book("race");
  const args = { requestId, actor: "sherpa", streamer: true, now, revision: 1 };
  await repo.changeAssignment({ ...args, action: "take", revision: 0 });
  const [removed, completed] = await Promise.all([
    repo.removeOpenRequest({ ...args, mode: 2 }),
    repo.changeAssignment({ ...args, action: "complete" }),
  ]);
  expect([removed, completed].filter(Boolean)).toHaveLength(1);
  const stats = await repo.getStaffStatistics();
  expect(stats.openRequests).toBe(0);
  expect(stats.canceledRequests).toBe(Number(removed));
  expect(stats.helpedRequests).toBe(Number(completed));
  expect(stats.leaders).toHaveLength(Number(completed));
});

it("commits either a viewer withdrawal or a simultaneous Take", async () => {
  const requestId = await book("withdraw");
  await book("other", "customs", "pvp");
  await db
    .prepare("UPDATE user_mappings SET discord_user_id='caller',twitch_link_verified_at=?")
    .bind(now)
    .run();
  const args = { requestId, streamer: false, revision: 1, now: now + 1 };
  const [withdrawn, taken] = await Promise.all([
    repo.changeAssignment({ ...args, actor: "caller", action: "withdraw" }),
    repo.changeAssignment({ ...args, actor: "staff", action: "take" }),
  ]);
  expect([withdrawn, taken].filter(Boolean)).toHaveLength(1);
  expect(await counts()).toEqual([
    [0, 0, 0],
    [1, 1, Number(withdrawn)],
    [2, Number(taken), 0],
  ]);
  expect(await db.prepare("SELECT count(*) FROM recent_activity WHERE platform=0").raw()).toEqual([
    [Number(withdrawn)],
  ]);
});

it("rolls back grouped visibility when a mode counter update is skipped", async () => {
  await book("one");
  await db.prepare("UPDATE recent_activity SET expiry_processed=1").run();
  await db
    .prepare(
      "CREATE TRIGGER lost_counter BEFORE UPDATE OF available_count ON activity_board_messages BEGIN SELECT RAISE(IGNORE); END",
    )
    .run();
  try {
    await expect(
      db
        .prepare("UPDATE recent_activity SET last_active_at=last_active_at+1,expiry_processed=NULL")
        .run(),
    ).rejects.toThrow("missing mode counts");
  } finally {
    await db.exec("DROP TRIGGER lost_counter");
  }
  expect(await db.prepare("SELECT board_visible FROM help_requests").raw()).toEqual([[null]]);
  expect(await db.prepare("SELECT expiry_processed FROM recent_activity").raw()).toEqual([[1]]);
});
