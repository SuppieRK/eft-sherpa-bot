import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import { D1MvpRepository } from "../../src/infrastructure/cloudflare/d1-mvp-repository";
import { seedUserMapping } from "../fixtures/user-mapping";

it("allows only one competing public attachment and preserves the losing caller's old link", async () => {
  const repo = new D1MvpRepository(env.DB);
  const at = new Date();
  await seedUserMapping({
    twitchLogin: "first",
    discordUserId: "first-discord",
    observedAt: at,
  });
  await seedUserMapping({
    twitchLogin: "second",
    discordUserId: "second-discord",
    observedAt: at,
  });
  await repo.observeTwitchIdentity({
    twitchLogin: "target",
    twitchUserId: "target-id",
    observedAt: at,
  });
  const results = await Promise.allSettled(
    ["first", "second"].map((caller) =>
      new D1MvpRepository(env.DB).createRequest({
        sourcePlatform: "discord",
        sourceDeliveryId: caller,
        gameMode: "pve",
        mapId: "woods",
        objective: "Extract",
        inGameName: "PMC",
        twitchLogin: "target",
        discordUserId: `${caller}-discord`,
        observedAt: at,
      }),
    ),
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
  const winner = (await repo.findUserMappingByTwitchLogin("target"))?.discordUserId;
  const loser = winner === "first-discord" ? "second" : "first";
  expect(await repo.findUserMappingByTwitchLogin(loser)).toMatchObject({
    discordUserId: `${loser}-discord`,
  });
});
