import { describe, expect, it } from "vitest";
import surface from "../../config/command-surface.json";
import { PUBLIC_COMMAND_NAMES } from "../../src/domain/command-surface";

describe("command surface", () => {
  it("keeps only request and queue shared across Discord and Twitch", () => {
    expect(PUBLIC_COMMAND_NAMES).toEqual(["request", "queue"]);
    expect(surface.public.map((command) => command.name)).toEqual(["request", "queue"]);
    expect(JSON.stringify(surface)).not.toMatch(/position|spike/);
  });

  it("keeps identity linking and staff operations Discord-only", () => {
    expect(surface.discordViewer.map((command) => command.name)).toEqual(["link-twitch", "cancel"]);
    expect(surface.discordStaff.map((command) => command.name)).toEqual([
      "board",
      "activity",
      "requests",
      "stats",
      "users",
    ]);
    expect(surface.discordViewer[0]).not.toHaveProperty("options");
    expect(PUBLIC_COMMAND_NAMES).not.toContain("stats");
    expect(PUBLIC_COMMAND_NAMES).not.toContain("users");
  });

  it("requires the Discord request mode selector", () => {
    const request = surface.public.find((command) => command.name === "request");
    expect(request).toMatchObject({
      options: [
        {
          name: "mode",
          type: 3,
          required: true,
          choices: [
            { name: "PvE", value: "pve" },
            { name: "PvP", value: "pvp" },
            { name: "PvP Seasonal", value: "pvp-seasonal" },
          ],
        },
      ],
    });
  });
});
