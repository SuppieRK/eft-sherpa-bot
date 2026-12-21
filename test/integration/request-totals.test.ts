import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const db = env.DB;
const repo = new D1MvpRepository(db);
const now = Date.now();
function book(id: string, mapId = "woods", gameMode: "pve" | "pvp" = "pve", owner = "viewer") {
  return repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: id,
    twitchUserId: owner,
    twitchLogin: owner,
    gameMode,
    inGameName: "PMC",
    mapId,
    objective: "Extract",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
}
const counts = () =>
  db
    .prepare(
      "SELECT game_mode,open_count,available_count,protected_count FROM activity_board_messages ORDER BY game_mode",
    )
    .raw();
it("adds and subtracts each contribution exactly once, including hidden siblings and replays", async () => {
  const id = (await book("one")).request.id;
  await book("one");
  await book("duplicate");
  await book("two", "customs", "pvp");
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 1, 0],
    [2, 1, 1, 0],
  ]);
  const args = {
    requestId: id,
    actor: "guide",
    streamer: true,
    revision: 0,
    now,
    recipientLimit: 4,
  };
  expect(await repo.changeAssignment({ ...args, action: "take" })).toBe(true);
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 0, 1],
    [2, 1, 0, 1],
  ]);
  expect(
    await repo.changeAssignment({ ...args, action: "release", mapId: "woods", revision: 1 }),
  ).toBe(true);
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 1, 0],
    [2, 1, 1, 0],
  ]);
  await db.prepare("UPDATE help_requests SET state=3").run();
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 0, 0, 0],
    [2, 0, 0, 0],
  ]);
  expect(
    await db
      .prepare("SELECT count(*) n FROM activity_board_messages WHERE version>rendered")
      .first("n"),
  ).toBe(0);
});

it("retains Manage after retirement and stops counting an unreachable viewer after release", async () => {
  const id = (await book("retired")).request.id;
  const args = {
    requestId: id,
    actor: "guide",
    streamer: true,
    revision: 0,
    now,
    recipientLimit: 4,
  };
  expect(await repo.changeAssignment({ ...args, action: "take" })).toBe(true);
  await db.exec(
    "UPDATE user_mappings SET twitch_login='retired-abcdef0123456789' WHERE twitch_user_id='viewer'",
  );
  expect(await db.prepare("SELECT board_visible,protected FROM help_requests").raw()).toEqual([
    [1, 1],
  ]);
  expect(
    await repo.changeAssignment({ ...args, action: "release", mapId: "woods", revision: 1 }),
  ).toBe(true);
  expect((await counts())[2]).toEqual([2, 1, 0, 0]);
});

it("keeps a retired account reachable through verified Discord until reset", async () => {
  await book("linked");
  await db.exec(
    "UPDATE user_mappings SET discord_user_id='viewer-discord',twitch_link_verified_at=updated_at WHERE twitch_user_id='viewer'",
  );
  await db.exec(
    "UPDATE user_mappings SET twitch_login='retired-abcdef0123456789' WHERE twitch_user_id='viewer'",
  );
  expect((await counts())[2]).toEqual([2, 1, 1, 0]);
  await db.exec(
    "UPDATE user_mappings SET discord_user_id=NULL,twitch_link_verified_at=NULL WHERE twitch_user_id='viewer'",
  );
  expect((await counts())[2]).toEqual([2, 1, 0, 0]);
});

it("keeps reservations request-specific, including while inactive, then protects siblings during review", async () => {
  await book("one");
  await book("two", "customs", "pvp");
  await db.prepare("DELETE FROM recent_activity").run();
  await db.prepare("UPDATE raid_groups SET automatic_fill=0 WHERE id=1").run();
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 0, 0],
    [2, 1, 0, 1],
  ]);
  await db.prepare("UPDATE raid_groups SET staff_message_id='review' WHERE id=1").run();
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 0, 1],
    [2, 1, 0, 1],
  ]);
  await book("three", "customs");
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 0, 1],
    [2, 2, 0, 2],
  ]);
  await db
    .prepare("UPDATE raid_groups SET staff_message_id=NULL,updated_at=? WHERE id=1")
    .bind(now)
    .run();
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 1, 0],
    [2, 2, 1, 1],
  ]);
  await db
    .prepare("UPDATE raid_groups SET automatic_fill=1,updated_at=? WHERE id=1")
    .bind(now)
    .run();
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 1, 0],
    [2, 2, 2, 0],
  ]);
});

it("aborts a guarded removal when its counter write fails and rolls back a later batch failure", async () => {
  const requestId = (await book("rollback")).request.id;
  const before = await counts();
  const remove = () =>
    repo.removeOpenRequest({
      status: 0,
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
  expect(await db.prepare("SELECT state FROM raid_group_members").first("state")).toBe(0);
  expect(await db.prepare("SELECT count(*) n FROM recent_activity").first("n")).toBe(1);
  expect(await remove()).toBeDefined();
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 0, 0, 0],
    [2, 0, 0, 0],
  ]);
});

it("resolves concurrent Take and Remove exactly once, including a stale revision after release", async () => {
  const requestId = (await book("race")).request.id;
  const args = {
    requestId,
    mode: 2,
    streamer: true,
    actor: "streamer",
    revision: 0,
    recipientLimit: 4,
    now,
  };
  const remove = async () => Boolean(await repo.removeOpenRequest({ ...args, status: 0 }));
  const [taken, removed] = await Promise.all([
    repo.changeAssignment({ ...args, action: "take" }),
    remove(),
  ]);
  expect([taken, removed].sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
  if (taken) {
    expect((await counts())[2]).toEqual([2, 1, 0, 1]);
    expect(
      await repo.changeAssignment({ ...args, action: "release", mapId: "woods", revision: 1 }),
    ).toBe(true);
    expect(await remove()).toBe(false);
  }
  expect((await counts())[2]).toEqual(taken ? [2, 1, 1, 0] : [2, 0, 0, 0]);
});

it("compares mixed operations to a fresh count from bookings, live assignments and observations after each step", async () => {
  let seed = 119;
  const random = (size: number) => {
    seed = (seed * 16807) % 2147483647;
    return seed % size;
  };
  for (let i = 0; i < 60; i++) {
    // Each transition depends on the state under test.
    const owner = "v" + random(4);
    const id = random(3);
    const map = ["woods", "customs", "factory"][id] ?? "woods";
    const mode = id === 0 ? "pvp" : "pve";
    const row = await db
      .prepare(
        "SELECT id,coalesce(action_revision,0) rev,taken_by_discord_user_id leader FROM help_requests WHERE twitch_user_id=? AND map_id=? AND state=1",
      )
      .bind(owner, map)
      .first<{ id: number; rev: number; leader: string | null }>();
    if (!row) await book("step" + i, map, mode, owner);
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
          status: 0,
        });
      else
        await repo.changeAssignment({
          action,
          requestId: row.id,
          revision: row.rev,
          actor: "staff",
          streamer: true,
          recipientLimit: 4,
          mapId: map,
          now,
        });
    }
    const expected = await db
      .prepare(`WITH facts AS (
     SELECT r.id,r.game_mode,
      EXISTS(SELECT 1 FROM help_requests s WHERE s.state=1 AND s.twitch_user_id=r.twitch_user_id AND s.taken_by_discord_user_id IS NOT NULL) busy,
      EXISTS(SELECT 1 FROM recent_activity a WHERE a.platform=1 AND a.user_id=r.twitch_user_id AND a.last_active_at>? ) recent
     FROM help_requests r WHERE r.state IN(0,1))
     SELECT b.game_mode,count(f.id),count(f.id) FILTER(WHERE NOT busy AND recent),count(f.id) FILTER(WHERE busy)
     FROM activity_board_messages b LEFT JOIN facts f USING(game_mode) GROUP BY b.game_mode ORDER BY b.game_mode`)
      .bind(now - 3600000)
      .raw();
    expect(await counts(), "step " + i).toEqual(expected);
  }
}, 20000);

it("uses the partial indexes for tied timestamps, later dates and the expiration batch", async () => {
  for (const [range, index] of [
    [
      "SELECT id FROM raid_groups WHERE game_mode=2 AND map_id='customs' AND state=0 AND automatic_fill=1 AND leader_discord_user_id IS NULL AND current_member_count<requester_capacity ORDER BY sort_key LIMIT 1",
      "unreserved_raid",
    ],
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
    const { results } = await db.prepare("EXPLAIN QUERY PLAN " + range).all<{ detail: string }>();
    expect(results[0]?.detail).toContain(index);
    expect(results[0]?.detail).toContain("SEARCH");
    expect(JSON.stringify(results)).not.toContain("TEMP B-TREE");
  }
});

it("clears expiry on a renewal from the previous Worker and keeps independent sources on reset", async () => {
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
  expect((await counts())[2]).toEqual([2, 1, 0, 0]);
  await db
    .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at) VALUES(1,'viewer',?)
 ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at`)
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
  expect((await counts())[2]).toEqual([2, 1, 0, 0]);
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

it("keeps a busy viewer out of a leader's automatic follow-up at booking and release", async () => {
  const requestId = (await book("take")).request.id;
  const input = { requestId, actor: "staff", streamer: true, revision: 0, now, recipientLimit: 4 };
  expect(await repo.changeAssignment({ ...input, action: "take" })).toBe(true);
  await book("other", "customs", "pve", "other");
  await book("follow-up", "woods", "pve", "another");
  await db.exec(
    "UPDATE raid_groups SET leader_discord_user_id='other-staff',leader_type=1 WHERE state=0",
  );
  await book("new", "customs");
  expect(
    await repo.changeAssignment({ ...input, action: "release", mapId: "woods", revision: 1 }),
  ).toBe(true);
  expect(
    await db
      .prepare(
        "SELECT r.map_id,g.leader_discord_user_id,r.board_visible FROM help_requests r JOIN raid_group_members m ON m.request_id=r.id AND m.state=0 JOIN raid_groups g ON g.id=m.group_id WHERE r.twitch_user_id='viewer' ORDER BY r.id",
      )
      .raw(),
  ).toEqual([
    ["woods", null, 1],
    ["customs", null, 1],
  ]);
});

it("offers only free requesters in single and batched pull selectors without changing the source", async () => {
  await book("destination", "woods", "pve", "destination");
  await repo.reviewRaid({ groupId: 1, changedAt: new Date(now) });
  await repo.setRaidStaffMessage(1, "review", new Date(now));
  const busy = (await book("source")).request.id;
  const requestId = (await book("taken", "customs")).request.id;
  const input = { requestId, actor: "staff", streamer: true, revision: 0, now, recipientLimit: 4 };
  expect(await repo.changeAssignment({ ...input, action: "take" })).toBe(true);
  const free = (await book("free", "woods", "pve", "free")).request.id;
  const single = await repo.getPullRequesterCandidates(1);
  const batch = await repo.getPullRequesterCandidatesForRaids([1]);
  expect(single?.source.members.map((m) => m.requestId)).toEqual([free]);
  expect(batch.get(1)?.members.map((m) => m.requestId)).toEqual([free]);
  expect((await repo.getRaid(2))?.members.map((m) => m.requestId)).toEqual([busy, free]);
  expect(
    await repo.changeAssignment({ ...input, action: "release", mapId: "customs", revision: 1 }),
  ).toBe(true);
  expect(
    (await repo.getPullRequesterCandidates(1))?.source.members.map((m) => m.requestId),
  ).toEqual([busy, free]);
});

it("reopens a frozen mixed raid and regroups the busy member past another leader's follow-up", async () => {
  const requestId = (await book("take")).request.id;
  await book("other-mode", "customs", "pvp");
  await book("free", "customs", "pvp", "free");
  await db.exec("UPDATE raid_groups SET automatic_fill=0 WHERE id=2");
  await book("follow-up", "customs", "pvp", "another");
  await db.exec(
    "UPDATE raid_groups SET leader_discord_user_id='other-staff',leader_type=1 WHERE id=3",
  );
  expect(
    await repo.changeAssignment({
      requestId,
      actor: "staff",
      streamer: true,
      revision: 0,
      now,
      recipientLimit: 4,
      action: "take",
    }),
  ).toBe(true);
  const reviewed = await repo.reviewRaid({ groupId: 2, changedAt: new Date(now) });
  expect(reviewed.members.map((m) => m.requestId)).toEqual([3]);
  expect((await repo.getRaid(4))?.members.map((m) => m.requestId)).toEqual([2]);
});

it("postpones a raid and restores its members' other eligible bookings", async () => {
  await book("one");
  await book("sibling", "customs", "pvp");
  const group = { groupId: 1, changedAt: new Date(now) };
  await repo.reviewRaid(group);
  await repo.setRaidStaffMessage(1, "review", group.changedAt);
  await repo.startRaid({
    ...group,
    leaderDiscordUserId: "staff",
    leaderType: "streamer",
    requestTwitchCall: true,
    canOverrideReservedLeader: true,
  });
  await repo.postponeRaid({ ...group, actionKey: "later" });
  expect((await counts())[1]).toEqual([1, 1, 1, 0]);
});

it("restores only the siblings of completed members after a conventional raid", async () => {
  await book("one");
  await book("two", "woods", "pve", "other");
  await book("three", "factory", "pvp");
  const group = { groupId: 1, changedAt: new Date(now) };
  await repo.reviewRaid(group);
  await repo.setRaidStaffMessage(1, "review", group.changedAt);
  expect((await counts())[1]).toEqual([1, 1, 0, 1]);
  await repo.startRaid({
    ...group,
    leaderDiscordUserId: "staff",
    leaderType: "streamer",
    requestTwitchCall: false,
  });
  expect((await counts())[2]).toEqual([2, 2, 0, 2]);
  await repo.completeRaid({ ...group, actionKey: "finished" });
  expect(await counts()).toEqual([
    [0, 0, 0, 0],
    [1, 1, 1, 0],
    [2, 0, 0, 0],
  ]);
  expect(await db.prepare("SELECT user_id FROM recent_activity").raw()).toEqual([["viewer"]]);
});
