import type { ValidatedRequestForm } from "./help-request";

export interface CreateHelpRequest extends ValidatedRequestForm {
  sourceDeliveryId: string;
  discordUserId: string;
  discordDisplayName?: string;
  observedAt: Date;
}

export type CreateHelpRequestOutcome =
  { outcome: "created" | "duplicate_delivery" } | { outcome: "already_active"; createdAt: number };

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
