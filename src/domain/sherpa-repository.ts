import type { GameMode } from "./game-mode";

type Platform = "discord" | "twitch";

interface HelpRequestRecord {
  needsDiscordLink?: boolean;
  id: number;
}

interface Booking {
  sourcePlatform: Platform;
  sourceDeliveryId: string;
  discordUserId?: string;
  discordDisplayName?: string;
  twitchUserId?: string;
  gameMode: GameMode;
  inGameName?: string;
  mapId: string;
  objective: string;
  notes?: string;
  observedAt: Date;
}

export type CreateHelpRequest = Booking &
  (
    | { verified?: never; twitchLogin: string }
    | { verified: true; sourcePlatform: "discord"; discordUserId: string; twitchUserId?: never }
  );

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
