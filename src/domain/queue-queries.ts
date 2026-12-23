export type QueueCaller =
  { platform: "discord"; userId: string } | { platform: "twitch"; userId: string };

interface CallerQueueFacts {
  gameMode: GameMode;
  mapName: string;
  otherActiveModeMapNames: string[];
}

export interface QueueFacts {
  caller?: CallerQueueFacts & { leaderDiscordUserId?: string; leaderLogin?: string };
}

export interface QueueQueryRepository {
  getQueueFacts(caller: QueueCaller): Promise<QueueFacts>;
}

import type { GameMode } from "./game-mode";
