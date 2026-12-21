export type RequestState = "waiting" | "planned" | "completed" | "canceled";
type Platform = "discord" | "twitch";

interface HelpRequestRecord {
  needsDiscordLink?: boolean;
  id: number;
  reference: string;
  queueSequence: number;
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
  recipientLimit: number;
  observedAt: Date;
  canReplaceDiscordLink?: boolean;
  verifiedTwitchId?: string;
}

export type CreateHelpRequestOutcome =
  | { outcome: "created"; queueChanged: true; request: HelpRequestRecord }
  | { outcome: "duplicate_delivery"; queueChanged: boolean; request: HelpRequestRecord }
  | {
      outcome: "already_active";
      queueChanged: false;
      request: HelpRequestRecord;
      createdAt: number;
      unverifiedDiscordBooking?: boolean;
      protectedPlan: boolean;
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
