import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import { createWorker } from "../../src";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { testCommunityConfig } from "../fixtures/community";

afterEach(() => vi.restoreAllMocks());

const db = env.DB;
const repo = new D1MvpRepository(db);
const now = Date.now();
function book(id: string, at = now) {
  return repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: id,
    twitchUserId: id,
    twitchLogin: id,
    gameMode: "pve",
    mapId: "woods",
    objective: "Extract",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(at),
  });
}

it("shows new bookings, then expires only idle sources while one Discord channel is unavailable", async () => {
  for (const id of ["verified", "manual", "silent"]) await book(id, now - 46 * 60_000);
  expect(
    await db.prepare("SELECT count(*) FROM help_requests WHERE board_visible=1").first("count(*)"),
  ).toBe(3);
  await db
    .prepare(`UPDATE user_mappings SET discord_user_id=CASE twitch_login WHEN 'verified' THEN '12345' ELSE '12346' END,
    twitch_link_verified_at=CASE twitch_login WHEN 'verified' THEN 1 END WHERE twitch_login!='silent'`)
    .run();
  const messages = ["12345", "12346", "12347"].map((id) => ({
    author: { id },
    type: 0,
    timestamp: new Date(now - 60_000).toISOString(),
  }));
  const calls = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(messages))
    .mockResolvedValueOnce(new Response(null, { status: 429 }));
  await createWorker(testCommunityConfig).scheduled(
    { scheduledTime: now },
    { ...env, DISCORD_ACTIVITY_CHANNEL_IDS: "10001,10002" },
  );
  expect(calls.mock.calls.map(([url]) => (url instanceof Request ? url.url : url))).toEqual([
    "https://discord.test/api/v10/channels/10001/messages?limit=100",
    "https://discord.test/api/v10/channels/10002/messages?limit=100",
  ]);
  expect((await db.prepare("SELECT * FROM recent_activity").all()).results).toEqual([
    { platform: 0, user_id: "12345", last_active_at: now - 60_000 },
  ]);
  expect(
    (await db.prepare("SELECT twitch_login FROM help_requests WHERE board_visible=1").all())
      .results,
  ).toEqual([{ twitch_login: "verified" }]);
  expect(await db.prepare("SELECT count(*) AS n FROM activity_board_messages").first("n")).toBe(0);
});

it("lets exactly one leader Take, even after expiry, and prevents intake replay from refilling the empty raid", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment({ ...input, streamer: false })).toBe(false);
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 46 * 60_000 }, env);
  const claims = await Promise.all([
    repo.changeAssignment(input),
    repo.changeAssignment({ ...input, actor: "second" }),
  ]);
  expect([...claims].sort((a, b) => Number(a) - Number(b))).toEqual([false, true]);
  await book("viewer");
  expect(
    await db
      .prepare(
        "SELECT taken_by_discord_user_id,action_revision,board_visible,state FROM help_requests",
      )
      .first(),
  ).toEqual({
    taken_by_discord_user_id: claims[0] ? "leader" : "second",
    action_revision: 1,
    board_visible: 1,
    state: 1,
  });
  expect(
    (await db.prepare("SELECT state,current_member_count FROM raid_groups").all()).results,
  ).toEqual([{ state: 3, current_member_count: 0 }]);
});

it("seeks by open owner and request ID even with retained booking history", async () => {
  for (const predicate of [
    "open_request_sources WHERE platform=1 AND user_id='viewer'",
    "unavailable_requesters WHERE request_id=1",
  ]) {
    const plan = await db
      .prepare(`EXPLAIN QUERY PLAN SELECT 1 FROM ${predicate}`)
      .all<{ detail: string }>();
    const details = plan.results.map((row) => row.detail).join("\n");
    expect(details).not.toMatch(
      /SCAN (?:help_requests|r |user_mappings)|autoindex_help_requests_1|MATERIALIZE open_request_sources/,
    );
    expect(details).toContain("help_requests_one_active_mode_map_per_twitch_id");
  }
});

it("releases without changing age or activity, fences old controls and rolls back a failed regroup", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  const release = { ...input, action: "release", revision: 1, now: now + 1000 } as const;
  expect(await repo.changeAssignment({ ...release, actor: "other", streamer: false })).toBe(false);
  await db
    .prepare(
      "CREATE TRIGGER stop_regroup BEFORE INSERT ON raid_group_members BEGIN SELECT RAISE(ABORT,'storage failure'); END",
    )
    .run();
  try {
    await expect(repo.changeAssignment(release)).rejects.toThrow("storage failure");
  } finally {
    await db.prepare("DROP TRIGGER stop_regroup").run();
  }
  expect(await repo.changeAssignment(release)).toBe(true);
  expect(await repo.changeAssignment(input)).toBe(false);
  expect(
    await db
      .prepare(`SELECT r.created_at, r.board_visible, r.taken_by_discord_user_id, r.action_revision, a.last_active_at
    FROM help_requests r JOIN raid_group_members m ON m.request_id=r.id AND m.state=0 JOIN recent_activity a ON a.user_id=r.twitch_user_id`)
      .first(),
  ).toEqual({
    created_at: now,
    board_visible: 1,
    taken_by_discord_user_id: null,
    action_revision: 2,
    last_active_at: now,
  });
  expect(await repo.changeAssignment({ ...input, revision: 2 })).toBe(true);
  expect(await repo.changeAssignment(release)).toBe(false);
  await createWorker(testCommunityConfig).scheduled({ scheduledTime: now + 46 * 60_000 }, env);
  expect(await repo.changeAssignment({ ...release, revision: 3, now: now + 46 * 60_000 })).toBe(
    true,
  );
  expect(await db.prepare("SELECT board_visible FROM help_requests").first()).toEqual({
    board_visible: null,
  });
});

it("credits the assigned sherpa once on streamer completion and drops the final observation", async () => {
  await book("viewer");
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  const complete = { ...input, action: "complete", revision: 1, actor: "streamer" } as const;
  expect(await repo.changeAssignment({ ...complete, streamer: false })).toBe(false);
  expect(
    await Promise.all([repo.changeAssignment(complete), repo.changeAssignment(complete)]).then(
      (results) => results.sort((a, b) => Number(a) - Number(b)),
    ),
  ).toEqual([false, true]);
  expect(
    await db
      .prepare("SELECT helped_requests,successful_raids FROM staff_statistics_summary")
      .first(),
  ).toEqual({ helped_requests: 1, successful_raids: 0 });
  expect((await db.prepare("SELECT * FROM staff_leader_statistics").all()).results).toEqual([
    { discord_user_id: "leader", helped_requests: 1, successful_raids: 0 },
  ]);
  expect(await db.prepare("SELECT 1 FROM recent_activity").first()).toBeNull();
  expect(await db.prepare("SELECT board_visible FROM help_requests").first()).toEqual({
    board_visible: null,
  });
  await db.prepare("DELETE FROM help_requests").run();
  expect(await db.prepare("SELECT 1 FROM staff_leader_statistics").first()).toBeNull();
});

it("allows only the verified requester to withdraw a reviewed booking and closes the last membership", async () => {
  await book("viewer");
  await db.prepare("UPDATE user_mappings SET discord_user_id='viewer-discord'").run();
  await repo.reviewRaid({ groupId: 1, changedAt: new Date(now) });
  const cancel = {
    requestId: 1,
    revision: 0,
    action: "withdraw",
    streamer: false,
    actor: "viewer-discord",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(cancel)).toBe(false);
  await db.prepare("UPDATE user_mappings SET twitch_link_verified_at=1").run();
  const current = await db
    .prepare("SELECT coalesce(action_revision,0) AS revision FROM help_requests")
    .first<number>("revision");
  expect(await repo.changeAssignment({ ...cancel, revision: current ?? 0 })).toBe(true);
  expect(await repo.changeAssignment(cancel)).toBe(false);
  expect(await db.prepare("SELECT state,board_visible FROM help_requests").first()).toEqual({
    state: 3,
    board_visible: null,
  });
  expect(await db.prepare("SELECT state,current_member_count FROM raid_groups").first()).toEqual({
    state: 3,
    current_member_count: 0,
  });
  expect(
    await db
      .prepare("SELECT canceled_requests,helped_requests FROM staff_statistics_summary")
      .first(),
  ).toEqual({ canceled_requests: 1, helped_requests: 0 });
});

it("isolates a busy person across modes and moves only that person during mixed review", async () => {
  await book("viewer");
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "second",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  const input = {
    requestId: 1,
    revision: 0,
    action: "take",
    streamer: true,
    actor: "leader",
    now,
    recipientLimit: 4,
  } as const;
  expect(await repo.changeAssignment(input)).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first()).toEqual({
    board_visible: null,
  });
  await expect(repo.reviewRaid({ groupId: 2, changedAt: new Date(now) })).rejects.toThrow();
  expect(
    await db
      .prepare("SELECT automatic_fill,current_member_count FROM raid_groups WHERE id=2")
      .first(),
  ).toEqual({ automatic_fill: 1, current_member_count: 1 });
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "third",
    twitchUserId: "other",
    twitchLogin: "other",
    gameMode: "pvp",
    mapId: "woods",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  const raid = await repo.reviewRaid({ groupId: 2, changedAt: new Date(now) });
  expect(raid.members.map((member) => member.requestId)).toEqual([3]);
  expect(
    await db
      .prepare("SELECT group_id FROM raid_group_members WHERE request_id=2 AND state=0")
      .first(),
  ).toEqual({ group_id: 3 });
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=3").first()).toEqual({
    board_visible: null,
  });
  expect(await repo.changeAssignment({ ...input, action: "release", revision: 1 })).toBe(true);
  expect(await db.prepare("SELECT board_visible FROM help_requests WHERE id=2").first()).toEqual({
    board_visible: 1,
  });
});

it("shows the assigned leader and other bookings only to an authenticated owner", async () => {
  await book("viewer");
  await repo.createRequest({
    sourcePlatform: "twitch",
    sourceDeliveryId: "next",
    twitchUserId: "viewer",
    twitchLogin: "viewer",
    gameMode: "pvp",
    mapId: "customs",
    objective: "Help",
    inGameName: "Player",
    recipientLimit: 4,
    observedAt: new Date(now),
  });
  await db.prepare("UPDATE user_mappings SET discord_user_id='manual'").run();
  expect(
    await repo.changeAssignment({
      requestId: 1,
      revision: 0,
      action: "take",
      streamer: true,
      actor: "leader",
      now,
      recipientLimit: 4,
    }),
  ).toBe(true);
  expect(await repo.getQueueFacts({ platform: "discord", userId: "manual" })).toEqual({});
  const facts = await repo.getQueueFacts({ platform: "twitch", userId: "viewer" });
  expect(facts.caller).toEqual({
    gameMode: "pve",
    mapName: "Woods",
    leaderDiscordUserId: "leader",
    otherActiveModeMapNames: ["PvP · Customs"],
  });
  await db.prepare("UPDATE user_mappings SET twitch_link_verified_at=1").run();
  expect(await repo.getQueueFacts({ platform: "discord", userId: "manual" })).toEqual(facts);
});
