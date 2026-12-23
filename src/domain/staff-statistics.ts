export interface StaffLeaderStatistic {
  discordUserId: string;
  helpedRequests: number;
}

export interface StaffStatistics {
  submittedRequests: number;
  helpedRequests: number;
  openRequests: number;
  canceledRequests: number;
  leaders: readonly StaffLeaderStatistic[];
  omittedLeaderCount: number;
}

export interface StaffStatisticsRepository {
  getStaffStatistics(): Promise<StaffStatistics>;
}
