export type QueueCaller =
  | { platform: "discord"; userId: string }
  | { platform: "twitch"; userId: string };

export const QUEUE_REQUEST_EXACT_LIMIT = 100;
export const QUEUE_RAID_EXACT_LIMIT = 50;

type QueuePosition =
  | { kind: "exact"; ordinal: number }
  | { kind: "more_than"; requestsAhead: typeof QUEUE_REQUEST_EXACT_LIMIT };

type QueueRaidsAhead =
  | { kind: "exact"; count: number }
  | { kind: "more_than"; count: typeof QUEUE_RAID_EXACT_LIMIT };

interface CallerQueueFacts {
  gameMode: GameMode;
  mapName: string;
  otherActiveModeMapNames: string[];
}

export interface QueueFacts {
  caller?: CallerQueueFacts &
    (
      | { leaderDiscordUserId: string; leaderLogin?: string }
      | { queuePosition: QueuePosition; raidsAhead: QueueRaidsAhead }
    );
}

export interface QueueQueryRepository {
  getQueueFacts(caller: QueueCaller): Promise<QueueFacts>;
}

import type { GameMode } from "./game-mode";
