import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { D1Metrics, instrumentD1Database } from "../../src/infrastructure/cloudflare/d1-metrics";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";

const now = new Date("2096-08-20T12:00:00.000Z");

async function authoritativeStatistics() {
  const summary = await env.DB.prepare(
    `SELECT count(*) AS submittedRequests,
            coalesce(sum(state = 2), 0) AS helpedRequests,
            coalesce(sum(state IN (0, 1)), 0) AS openRequests,
            coalesce(sum(state = 3), 0) AS canceledRequests
     FROM help_requests`,
  ).first<{
    submittedRequests: number;
    helpedRequests: number;
    openRequests: number;
    canceledRequests: number;
  }>();
  const leaders = await env.DB.prepare(
    `SELECT taken_by_discord_user_id AS discordUserId, count(*) AS helpedRequests
      FROM help_requests WHERE state=2 AND taken_by_discord_user_id IS NOT NULL
      GROUP BY taken_by_discord_user_id
     ORDER BY helpedRequests DESC, discordUserId ASC`,
  ).all<{ discordUserId: string; helpedRequests: number }>();
  return {
    submittedRequests: Number(summary?.submittedRequests ?? 0),
    helpedRequests: Number(summary?.helpedRequests ?? 0),
    openRequests: Number(summary?.openRequests ?? 0),
    canceledRequests: Number(summary?.canceledRequests ?? 0),
    leaders: leaders.results.slice(0, 10).map((leader) => ({
      discordUserId: leader.discordUserId,
      helpedRequests: Number(leader.helpedRequests),
    })),
    omittedLeaderCount: Math.max(0, leaders.results.length - 10),
  };
}

async function insertUser(
  index: number,
  input: { twitchId?: string; discordId?: string; inGameName?: string } = {},
): Promise<string> {
  const login = `viewer_${String(index).padStart(3, "0")}`;
  await env.DB.prepare(
    `INSERT INTO user_mappings
     (twitch_login, twitch_user_id, discord_user_id, discord_display_name,
      in_game_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      login,
      input.twitchId ?? null,
      input.discordId ?? null,
      input.discordId === undefined ? null : `Discord ${index}`,
      input.inGameName ?? null,
      now.getTime(),
      now.getTime(),
    )
    .run();
  return login;
}

async function insertRequest(index: number, state: 0 | 1 | 2 | 3): Promise<number> {
  const login = await insertUser(index, { twitchId: `twitch-${index}` });
  const row = await env.DB.prepare(
    `INSERT INTO help_requests
     (source_platform, source_delivery_id, twitch_user_id, twitch_login, in_game_name,
      game_mode, map_id, objective, state, created_at, updated_at)
     VALUES (1, ?, ?, ?, ?, 2, 'customs', ?, ?, ?, ?) RETURNING id`,
  )
    .bind(
      `delivery-${index}`,
      `twitch-${index}`,
      login,
      `PMC ${index}`,
      `Goal ${index}`,
      state,
      now.getTime(),
      now.getTime(),
    )
    .first<{ id: number }>();
  return Number(row?.id);
}

async function help(index: number, leader: string) {
  const id = await insertRequest(index, 1);
  await env.DB.prepare("UPDATE help_requests SET taken_by_discord_user_id=?,state=2 WHERE id=?")
    .bind(leader, id)
    .run();
  return id;
}
describe("staff statistics repository", () => {
  it("returns an empty read-only all-time snapshot", async () => {
    const metrics = new D1Metrics();
    const repository = new D1MvpRepository(instrumentD1Database(env.DB, metrics));

    await expect(repository.getStaffStatistics()).resolves.toEqual({
      submittedRequests: 0,
      helpedRequests: 0,
      openRequests: 0,
      canceledRequests: 0,
      leaders: [],
      omittedLeaderCount: 0,
    });
    expect(metrics.snapshot()).toMatchObject({ statements: 2, rowsWritten: 0 });
  });

  it("counts all requests and credits only completions", async () => {
    await help(1, "leader-a");
    await insertRequest(2, 1);
    await insertRequest(3, 1);
    await insertRequest(4, 3);
    await help(5, "leader-a");
    await expect(new D1MvpRepository(env.DB).getStaffStatistics()).resolves.toEqual({
      submittedRequests: 5,
      helpedRequests: 2,
      openRequests: 2,
      canceledRequests: 1,
      leaders: [{ discordUserId: "leader-a", helpedRequests: 2 }],
      omittedLeaderCount: 0,
    });
  });

  it("ranks deterministically and reports leaders beyond the first ten", async () => {
    for (let index = 1; index <= 12; index += 1) {
      await help(index, `leader-${String(index).padStart(2, "0")}`);
    }

    // Tie across the tenth-place boundary with an individual completion.
    const extra = await insertRequest(13, 1);
    await env.DB.prepare(
      "UPDATE help_requests SET taken_by_discord_user_id='leader-00',state=2 WHERE id=?",
    )
      .bind(extra)
      .run();
    const statistics = await new D1MvpRepository(env.DB).getStaffStatistics();
    expect(statistics.leaders.map((leader) => leader.discordUserId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `leader-${String(index).padStart(2, "0")}`),
    );
    expect(statistics.leaders.every((leader) => leader.helpedRequests === 1)).toBe(true);
    expect(statistics.omittedLeaderCount).toBe(3);
  });

  it("keeps all-time statistics consistent after a deletion", async () => {
    const repository = new D1MvpRepository(env.DB);
    const first = await insertRequest(1, 1);
    const second = await help(2, "sherpa");
    await help(3, "sherpa");
    await help(4, "other");
    await expect(repository.getStaffStatistics()).resolves.toEqual(await authoritativeStatistics());

    await env.DB.prepare(`UPDATE help_requests SET state = 3 WHERE id = ?`).bind(first).run();
    await env.DB.prepare(`DELETE FROM help_requests WHERE id = ?`).bind(second).run();
    await expect(repository.getStaffStatistics()).resolves.toEqual(await authoritativeStatistics());
  });
});

describe("staff user directory repository", () => {
  it("returns correct empty, one-page, and exact-page boundaries", async () => {
    const repository = new D1MvpRepository(env.DB);
    await expect(repository.getUserDirectoryPage({ direction: "first" })).resolves.toEqual({
      entries: [],
      hasPrevious: false,
      hasNext: false,
    });
    await insertUser(1);
    await insertUser(2);
    await expect(repository.getUserDirectoryPage({ direction: "first" })).resolves.toMatchObject({
      hasPrevious: false,
      hasNext: false,
    });
    await expect(
      repository.getUserDirectoryPage({ direction: "at", cursor: "viewer_001" }),
    ).resolves.toMatchObject({ hasPrevious: false });
    await expect(
      repository.getUserDirectoryPage({ direction: "at", cursor: "viewer_002" }),
    ).resolves.toMatchObject({ hasPrevious: true });
  });

  it("uses stable forward and reverse keyset pages without writes", async () => {
    for (let index = 1; index <= 25; index += 1) {
      await insertUser(index, {
        ...(index % 2 === 0 ? { twitchId: `twitch-${index}` } : {}),
        ...(index % 3 === 0 ? { discordId: `discord-${index}` } : {}),
        ...(index % 5 === 0 ? { inGameName: `PMC ${index}` } : {}),
      });
    }
    const metrics = new D1Metrics();
    const repository = new D1MvpRepository(instrumentD1Database(env.DB, metrics));
    const first = await repository.getUserDirectoryPage({ direction: "first" });
    const middle = await repository.getUserDirectoryPage({
      direction: "next",
      cursor: first.entries.at(-1)?.twitchLogin as string,
    });
    const last = await repository.getUserDirectoryPage({
      direction: "next",
      cursor: middle.entries.at(-1)?.twitchLogin as string,
    });
    const middleAgain = await repository.getUserDirectoryPage({
      direction: "previous",
      cursor: last.entries[0]?.twitchLogin as string,
    });

    expect(first.entries.map((entry) => entry.twitchLogin)).toEqual(
      Array.from({ length: 10 }, (_, index) => `viewer_${String(index + 1).padStart(3, "0")}`),
    );
    expect(middleAgain.entries).toEqual(middle.entries);
    expect(last).toMatchObject({ hasPrevious: true, hasNext: false });
    expect(metrics.snapshot()).toMatchObject({ statements: 4, rowsWritten: 0 });
  });

  it("preserves existing Discord associations during missing-name completion", async () => {
    await insertUser(1, { discordId: "discord-used" });
    const repo = new D1MvpRepository(env.DB);
    const input = {
      twitchLogin: "viewer_001",
      expectedTwitchId: null,
      correct: false,
      inGameName: "New PMC",
      changedAt: now,
    };
    expect(await repo.completeMissingInGameNameAndGet(input)).toMatchObject({
      outcome: "updated",
      entry: { discordUserId: "discord-used", inGameName: "New PMC" },
    });
    expect(
      await repo.completeMissingInGameNameAndGet({ ...input, inGameName: "Replacement" }),
    ).toMatchObject({
      outcome: "stale",
      entry: { discordUserId: "discord-used", inGameName: "New PMC" },
    });
  });

  it("allows only one concurrent missing-field completion to win", async () => {
    await insertUser(1);
    const repository = new D1MvpRepository(env.DB);
    const outcomes = await Promise.all([
      repository.completeMissingInGameNameAndGet({
        expectedTwitchId: null,
        correct: false,
        twitchLogin: "viewer_001",
        inGameName: "First PMC",
        changedAt: now,
      }),
      repository.completeMissingInGameNameAndGet({
        expectedTwitchId: null,
        correct: false,
        twitchLogin: "viewer_001",
        inGameName: "Second PMC",
        changedAt: now,
      }),
    ]);
    expect(outcomes.map((result) => result.outcome).sort()).toEqual(["stale", "updated"]);
  });
});
