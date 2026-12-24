import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { beforeBatch } from "../fixtures/before-batch";

const booking = {
  sourceDeliveryId: "one",
  discordUserId: "d",
  gameMode: "pve" as const,
  mapId: "woods",
  objective: "Extract",
  inGameName: "New PMC",
  observedAt: new Date(),
};

it("rejects a booking when the link is reset immediately before the batch", async () => {
  await env.DB.prepare(
    "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,in_game_name,created_at,updated_at,twitch_link_verified_at) VALUES('viewer','t','d','Original',1,1,1)",
  ).run();
  const repo = new D1MvpRepository(
    beforeBatch(async () => {
      await env.DB.exec("UPDATE user_mappings SET twitch_link_verified_at=NULL");
    }),
  );
  expect(await repo.createRequest(booking)).toBeUndefined();
  expect(await env.DB.prepare("SELECT twitch_login,in_game_name FROM user_mappings").raw()).toEqual(
    [["viewer", "Original"]],
  );
  expect(await env.DB.prepare("SELECT count(*) FROM help_requests").raw()).toEqual([[0]]);
  expect(await env.DB.prepare("SELECT count(*) FROM recent_activity").raw()).toEqual([[0]]);
});

it("accepts only one concurrent Discord booking and preserves the verified owner", async () => {
  await env.DB.prepare(
    "INSERT INTO user_mappings(twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_link_verified_at) VALUES('viewer','t','d',1,1,1)",
  ).run();
  const repo = new D1MvpRepository(env.DB);
  const responses = await Promise.all([
    repo.createRequest(booking),
    repo.createRequest({ ...booking, sourceDeliveryId: "two" }),
    repo.createRequest({ ...booking, discordUserId: "stranger", sourceDeliveryId: "three" }),
  ]);
  expect(new Set(responses.slice(0, 2).map((row) => row?.outcome))).toEqual(
    new Set(["created", "already_active"]),
  );
  expect(responses[2]).toBeUndefined();
  expect(
    await env.DB.prepare(
      "SELECT source_platform,discord_user_id,twitch_user_id,twitch_login FROM help_requests",
    ).raw(),
  ).toEqual([[0, "d", "t", "viewer"]]);
  expect(
    await env.DB.prepare(
      "SELECT open_count,available_count FROM activity_board_messages WHERE game_mode=2",
    ).raw(),
  ).toEqual([[1, 1]]);

  expect(
    await repo.changeAssignment({
      action: "take",
      requestId: 1,
      revision: 0,
      actor: "leader",
      streamer: false,
      now: booking.observedAt.getTime(),
    }),
  ).toBe(true);
  const sourceDeliveryId = responses[0]?.outcome === "created" ? "one" : "two";
  expect(await repo.createRequest({ ...booking, sourceDeliveryId })).toEqual({
    outcome: "duplicate_delivery",
  });
  expect(
    await env.DB.prepare(
      "SELECT taken_by_discord_user_id,action_revision FROM help_requests",
    ).raw(),
  ).toEqual([["leader", 1]]);
});
