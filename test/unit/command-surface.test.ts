import { describe, expect, it } from "vitest";
import surface from "../../config/command-surface.json";

describe("command surface", () => {
  it("keeps only queue shared across Discord and Twitch", () => {
    expect(surface.public.map((command) => command.name)).toEqual(["queue"]);
    expect(JSON.stringify(surface)).not.toMatch(/position|spike/);
  });

  it("keeps identity linking and staff operations Discord-only", () => {
    expect(surface.discordViewer.map((command) => command.name)).toEqual([
      "link-twitch",
      "help",
      "request",
    ]);
    expect(surface.discordStaff.map((command) => command.name)).toEqual([
      "activity",
      "requests",
      "stats",
      "transfer",
    ]);
    expect(surface.discordViewer[0]).not.toHaveProperty("options");
  });

  it("requires the Discord request mode selector", () => {
    const request = surface.discordViewer.find((command) => command.name === "request");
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
