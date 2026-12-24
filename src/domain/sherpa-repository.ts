export type RequestState = "open" | "completed" | "canceled";
type Platform = "discord" | "twitch";

interface HelpRequestRecord {
  needsDiscordLink?: boolean;
  id: number;
  state: RequestState;
}

export interface CreateHelpRequest {
  sourcePlatform: Platform;
  sourceDeliveryId: string;
  discordUserId?: string;
  discordDisplayName?: string;
  twitchUserId?: string;
  twitchLogin: string;
  gameMode: GameMode;
  inGameName?: string;
  mapId: string;
  objective: string;
  notes?: string;
  observedAt: Date;
  canReplaceDiscordLink?: boolean;
  verifiedTwitchId?: string;
}

export type CreateHelpRequestOutcome =
  | { outcome: "created"; request: HelpRequestRecord }
  | { outcome: "duplicate_delivery"; request: HelpRequestRecord }
  | {
      outcome: "already_active";
      request: HelpRequestRecord;
      createdAt: number;
      unverifiedDiscordBooking?: boolean;
    };

export interface UserMapping {
  twitchLogin: string;
  twitchUserId?: string;
  discordUserId?: string;
  discordDisplayName?: string;
  inGameName?: string;
}

export class RepositoryInvariantError extends Error {
  override readonly name: string = "RepositoryInvariantError";
}

export class StableTwitchIdentityConflictError extends RepositoryInvariantError {
  override readonly name = "StableTwitchIdentityConflictError";
}

export function isTwitchIdentityConflict(error: unknown) {
  return (
    error instanceof StableTwitchIdentityConflictError ||
    (error instanceof Error &&
      (error.message.includes("identity_changed") ||
        error.message.includes("stable Twitch identity conflict")))
  );
}

export class DiscordIdentityConflictError extends RepositoryInvariantError {
  override readonly name = "DiscordIdentityConflictError";
}

import type { GameMode } from "./game-mode";
