import type { StaffStatistics } from "../../domain/staff-statistics";
export const DISCORD_STAFF_STATS_COMMAND = "stats";
export function renderStaffStatistics(statistics: StaffStatistics) {
  const totals = [
    `- Submitted: ${statistics.submittedRequests}`,
    `- Helped: ${statistics.helpedRequests}`,
    `- Open: ${statistics.openRequests}`,
    `- Canceled: ${statistics.canceledRequests}`,
  ].join("\n");
  const leaders = statistics.leaders.map(
    (leader, index) =>
      `${index + 1}. <@${leader.discordUserId}> — ${leader.helpedRequests} requests`,
  );
  if (statistics.omittedLeaderCount > 0) {
    leaders.push(`- ${statistics.omittedLeaderCount} more leaders`);
  }
  return {
    embeds: [
      {
        title: "All-time sherpa statistics",
        fields: [
          { name: "Requests", value: totals },
          { name: "Leaders", value: leaders.join("\n") || "No requests completed yet." },
        ],
      },
    ],
    components: [],
    allowed_mentions: { parse: [] },
  };
}
