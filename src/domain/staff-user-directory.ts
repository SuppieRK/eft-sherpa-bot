import type { UserMapping } from "./sherpa-repository";

export const USER_DIRECTORY_PAGE_SIZE = 10;

export interface StaffUserDirectoryEntry extends UserMapping {
  twitchIdentityObserved: boolean;
  linkVerified?: boolean;
}

export interface StaffUserDirectoryPage {
  entries: readonly StaffUserDirectoryEntry[];
  hasPrevious: boolean;
  hasNext: boolean;
}

export type UserDirectoryDirection = "first" | "at" | "next" | "previous";

export interface StaffUserDirectoryRepository {
  getUserDirectoryPage(input: {
    direction: UserDirectoryDirection;
    cursor?: string;
  }): Promise<StaffUserDirectoryPage>;
  findUserMappingByTwitchLogin(twitchLogin: string): Promise<StaffUserDirectoryEntry | undefined>;
  completeMissingInGameNameAndGet(input: {
    expectedTwitchId: string | null;
    correct: boolean;
    twitchLogin: string;
    inGameName: string;
    changedAt: Date;
  }): Promise<{ outcome: "updated" | "stale"; entry?: StaffUserDirectoryEntry }>;
}
