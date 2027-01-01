import { env } from "cloudflare:workers";
import { expect, it } from "vitest";

import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const db = env.DB;
const repo = new D1MvpRepository(db);
const now = Date.now();

function book(id: string, mapId = "woods", gameMode: "pve" | "pvp" = "pve", owner = "viewer") {
  return repo.createRequest({
    sourceDeliveryId: id,
    discordUserId: owner,
    inGameName: `PMC${id}`,
    objective: "Extract",
    mapId,
    gameMode,
    observedAt: new Date(now),
  });
}
it("permits repeat runs with different EFT names, prompts once, fences replays and caps concurrent submissions", async () => {
  const first = await Promise.all([book("1"), book("1"), book("2")]);
  expect(first.filter((x) => x.outcome === "created")).toHaveLength(2);
  expect(first.filter((x) => x.outcome === "created" && x.prompt)).toHaveLength(1);
  expect(first).toContainEqual({ outcome: "duplicate_delivery" });
  await Promise.all(Array.from({ length: 7 }, (_, i) => book(String(i + 3))));
  expect(await repo.bookingForm("viewer")).toMatchObject({ full: 0 });
  const result = await Promise.all([book("10"), book("11")]);
  expect(result).toContainEqual({ outcome: "full" });
  expect(await repo.bookingForm("viewer")).toMatchObject({ full: 1 });
  expect(
    await db.prepare("SELECT count(*),count(DISTINCT in_game_name) FROM help_requests").raw(),
  ).toEqual([[10, 10]]);
  expect(await book("1")).toEqual({ outcome: "duplicate_delivery" });
});

it("hides siblings and restores them on completion while retaining a single credit", async () => {
  await book("a");
  await book("b");
  await book("c", "woods", "pvp");
  const take = {
    requestId: 1,
    revision: 0,
    now,
    streamer: false,
    actor: "s",
    action: "take" as const,
  };
  expect(await repo.changeAssignment(take)).toBe(true);
  expect(await repo.changeAssignment({ ...take, requestId: 2 })).toBe(false);
  expect(
    await db.prepare("SELECT sum(available_count) FROM activity_board_messages").raw(),
  ).toEqual([[0]]);
  expect(await repo.changeAssignment({ ...take, revision: 1, action: "complete" })).toBe(true);
  expect(
    await db.prepare("SELECT sum(available_count) FROM activity_board_messages").raw(),
  ).toEqual([[2]]);
  expect(await repo.getStaffStatistics()).toMatchObject({ helpedRequests: 1, openRequests: 2 });
});

async function checkCounters() {
  const rows = await db
    .prepare(`WITH expected AS (
 SELECT r.id,r.game_mode,r.state,r.board_visible,r.taken_by_discord_user_id leader,
 (r.state=1 AND (r.taken_by_discord_user_id IS NOT NULL OR (u.last_active_at IS NOT NULL AND u.expiry_processed IS NULL
 AND NOT EXISTS(SELECT 1 FROM help_requests a WHERE a.discord_user_id=r.discord_user_id AND a.state=1 AND a.taken_by_discord_user_id IS NOT NULL)))) visible
 FROM help_requests r JOIN users u USING(discord_user_id))
SELECT b.game_mode FROM activity_board_messages b
 WHERE b.open_count<>(SELECT count(*) FROM expected WHERE game_mode=b.game_mode AND state=1)
 OR b.available_count<>(SELECT count(*) FROM expected WHERE game_mode=b.game_mode AND visible AND leader IS NULL)
 OR EXISTS(SELECT 1 FROM expected WHERE visible<>(board_visible IS 1))
 UNION ALL SELECT -1 FROM staff_statistics_summary
 WHERE (submitted_requests,open_requests,helped_requests,canceled_requests,credited_leader_count)<>(
 SELECT count(*),sum(state=1),sum(state=2),sum(state=3),count(DISTINCT leader) FILTER(WHERE state=2) FROM expected)
 UNION ALL SELECT -2 FROM staff_leader_statistics l WHERE helped_requests<>(SELECT count(*) FROM expected WHERE state=2 AND leader=l.discord_user_id)`)
    .raw();
  expect(rows).toEqual([]);
}
it("reconciles all mode flags and credit against independent counts after each mixed transition", async () => {
  let seed = 987;
  const random = (n: number) => {
    seed = (seed * 16807) % 2147483647;
    return seed % n;
  };
  const owners = ["a", "b", "c", "d", "e"];
  for (let i = 0; i < 20; i++) await book(String(i), "woods", i % 2 ? "pve" : "pvp", owners[i % 5]);
  for (let i = 0; i < 250; i++) {
    const owner = owners[random(owners.length)] ?? "a";
    const kind = random(7);
    const time = now + i * 1000;
    const row = await db
      .prepare(
        "SELECT id,action_revision rev,taken_by_discord_user_id leader FROM help_requests WHERE discord_user_id=? AND state=1 ORDER BY taken_by_discord_user_id IS NULL,id LIMIT 1",
      )
      .bind(owner)
      .first<{ id: number; rev: number; leader: string | null }>();
    if (!row || kind === 0)
      await repo.createRequest({
        sourceDeliveryId: `next-${i}`,
        discordUserId: owner,
        gameMode: random(2) ? "pvp-seasonal" : "pve",
        mapId: "woods",
        objective: "Loot",
        inGameName: "Alt",
        observedAt: new Date(time),
      });
    else if (kind === 1)
      await db
        .prepare("UPDATE users SET expiry_processed=1,last_active_at=? WHERE discord_user_id=?")
        .bind(time - 3600001, owner)
        .run();
    else if (kind === 2)
      await db
        .prepare("UPDATE users SET expiry_processed=NULL,last_active_at=? WHERE discord_user_id=?")
        .bind(time, owner)
        .run();
    else {
      const args = { requestId: row.id, revision: row.rev, actor: "s", streamer: true, now: time };
      if (kind === 3) await repo.removeOpenRequest({ ...args, mode: 2 });
      else
        await repo.changeAssignment({
          ...args,
          action: row.leader
            ? kind === 4
              ? "complete"
              : kind === 5
                ? "release"
                : "cancel"
            : "take",
        });
    }
    await checkCounters();
  }
}, 20000);
it("aborts both assignment and sibling changes if any mode counter fails", async () => {
  await book("a");
  await book("b", "woods", "pvp");
  await db
    .prepare(
      "CREATE TRIGGER broken BEFORE UPDATE OF available_count ON activity_board_messages WHEN OLD.game_mode=1 BEGIN SELECT RAISE(ABORT,'counter failure'); END",
    )
    .run();
  try {
    await expect(
      repo.changeAssignment({
        action: "take",
        requestId: 1,
        actor: "s",
        streamer: false,
        now,
        revision: 0,
      }),
    ).rejects.toThrow("counter failure");
    expect(
      await db
        .prepare("SELECT count(*) FROM help_requests WHERE board_visible=1 AND action_revision=0")
        .raw(),
    ).toEqual([[2]]);
    await checkCounters();
  } finally {
    await db.prepare("DROP TRIGGER broken").run();
  }
});
it("allows only one assignment when the same viewer is taken in two modes", async () => {
  await book("one");
  await book("two", "customs", "pvp");
  const one = 1,
    two = 2;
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
  await book("race");
  const requestId = 1;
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
  await book("withdraw");
  await book("other", "customs", "pvp");
  const args = { requestId: 1, streamer: false, revision: 0, now: now + 1 };
  const [withdrawn, taken] = await Promise.all([
    repo.changeAssignment({ ...args, actor: "viewer", action: "withdraw" }),
    repo.changeAssignment({ ...args, actor: "staff", action: "take" }),
  ]);
  expect([withdrawn, taken].filter(Boolean)).toHaveLength(1);
  expect(
    await db
      .prepare(
        "SELECT game_mode,open_count,available_count FROM activity_board_messages ORDER BY game_mode",
      )
      .raw(),
  ).toEqual([
    [0, 0, 0],
    [1, 1, Number(withdrawn)],
    [2, Number(taken), 0],
  ]);
  expect(
    await db
      .prepare("SELECT count(*) FROM users WHERE last_active_at=?")
      .bind(now + 1)
      .raw(),
  ).toEqual([[Number(withdrawn)]]);
});

it("honors a Take already displayed when a viewer goes idle", async () => {
  await book("stale");
  await db.prepare("UPDATE users SET expiry_processed=1").run();
  expect(
    await repo.changeAssignment({
      action: "take",
      requestId: 1,
      actor: "s",
      revision: 0,
      now,
      streamer: false,
    }),
  ).toBe(true);
  await checkCounters();
});

it("restores released runs when polling finds activity from just before expiry", async () => {
  await book("a");
  await book("b", "woods", "pvp");
  await db.prepare("UPDATE users SET twitch_user_id='42',twitch_login='viewer'").run();
  const input = { requestId: 1, actor: "s", streamer: false };
  expect(await repo.changeAssignment({ ...input, action: "take", revision: 0, now })).toBe(true);
  expect(
    await repo.changeAssignment({
      ...input,
      action: "release",
      revision: 1,
      now: now + 60 * 60000,
    }),
  ).toBe(true);
  // A contact edit alone must not bring the idle owner back.
  await db.prepare("UPDATE users SET twitch_user_id=NULL,twitch_login=NULL").run();
  expect(
    await db.prepare("SELECT sum(available_count) FROM activity_board_messages").raw(),
  ).toEqual([[0]]);
  await db
    .prepare("UPDATE users SET last_active_at=? WHERE discord_user_id='viewer'")
    .bind(now + 59 * 60000)
    .run();
  await checkCounters();
});
