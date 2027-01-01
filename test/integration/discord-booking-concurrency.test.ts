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

it("keeps a booking when the owner unlinks during submission", async () => {
  await env.DB.prepare(
    "INSERT INTO users(discord_user_id,twitch_user_id,twitch_login,twitch_prompted) VALUES('d','t','login',1)",
  ).run();
  const repo = new D1MvpRepository(
    beforeBatch(async () => {
      await env.DB.prepare("UPDATE users SET twitch_user_id=NULL,twitch_login=NULL").run();
    }),
  );
  expect(await repo.createRequest(booking)).toEqual({ outcome: "created", prompt: false });
  expect(
    await env.DB.prepare(
      "SELECT discord_user_id,twitch_user_id,in_game_name FROM users JOIN help_requests USING(discord_user_id)",
    ).raw(),
  ).toEqual([["d", null, "New PMC"]]);
});
