import { describe, expect, it } from "vitest";
import { isTwitchQueueCommand } from "../../src/infrastructure/twitch/public-commands";
import { renderQueueFacts } from "../../src/presentation/public-responses";

describe("public commands", () => {
  it.each([
    "!queue",
    "  !QUEUE  ",
    "!queue \u{E0000}",
    "!queue\u200b",
    "!queue \u2063",
    "!queue \u{E0001}",
  ])("prepares %s without raw text", (text) => {
    expect(isTwitchQueueCommand(text)).toBe(true);
  });

  it.each([
    "",
    "ordinary chat",
    "!requester",
    "!request",
    "!REQUEST pve customs Help",
    "!queue customs",
    "!position",
    "!stats",
    "!users",
    "!request pve customs first\nsecond",
  ])("ignores %s", (text) => {
    expect(isTwitchQueueCommand(text)).toBe(false);
  });

  it("shows only the caller's open bookings", () => {
    expect(
      renderQueueFacts(
        {
          caller: {
            gameMode: "pve",
            mapName: "Customs",
            otherActiveModeMapNames: ["PvP · Woods"],
          },
        },
        "discord",
      ),
    ).toBe("Open request: PvE · Customs. Also open: PvP · Woods.");
  });

  it("guides an unmatched caller to the Discord request form", () => {
    expect(renderQueueFacts({}, "discord")).toBe("Use `/request` to join.");
    expect(renderQueueFacts({}, "twitch")).toBe(
      "Use /request in Discord to book or /link-twitch to connect.",
    );
  });
});
