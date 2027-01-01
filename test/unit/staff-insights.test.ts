import { describe, expect, it } from "vitest";
import { renderStaffStatistics } from "../../src/infrastructure/discord/staff-insights";

describe("staff insights Discord presentation", () => {
  it("renders a bounded statistics list with mentions disabled", () => {
    const message = renderStaffStatistics({
      submittedRequests: 100_000,
      helpedRequests: 80_000,
      openRequests: 15_000,
      canceledRequests: 5_000,
      leaders: Array.from({ length: 10 }, (_, index) => ({
        discordUserId: `${9_000_000_000_000_000_000n + BigInt(index)}`,
        helpedRequests: 10_000 - index,
      })),
      omittedLeaderCount: 25,
    });
    expect(message.allowed_mentions).toEqual({ parse: [] });
    expect(message.components).toEqual([]);
    expect(message.embeds).toHaveLength(1);
    expect(JSON.stringify(message)).toContain("25 more leaders");
    expect(JSON.stringify(message).length).toBeLessThan(6_000);
  });
});
