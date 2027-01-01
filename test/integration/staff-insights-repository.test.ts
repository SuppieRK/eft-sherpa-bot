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

async function insertRequest(index: number, state: number) {
  const owner = String(index);
  await env.DB.prepare("INSERT INTO users(discord_user_id) VALUES(?)").bind(owner).run();
  const row = await env.DB.prepare(
    "INSERT INTO help_requests(discord_user_id,source_delivery_id,in_game_name,game_mode,map_id,objective,state,created_at,updated_at) VALUES(?1,?1,'PMC',2,'woods','task',?2,?3,?3) RETURNING id",
  )
    .bind(owner, state, now.getTime())
    .first<number>("id");
  return Number(row);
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
