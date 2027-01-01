import type { ValidatedRequestForm } from "./help-request";

export interface CreateHelpRequest extends ValidatedRequestForm {
  sourceDeliveryId: string;
  discordUserId: string;
  discordDisplayName?: string;
  observedAt: Date;
}

export type CreateHelpRequestOutcome =
  { outcome: "created"; prompt: boolean } | { outcome: "duplicate_delivery" } | { outcome: "full" };

export class RepositoryInvariantError extends Error {
  override readonly name: string = "RepositoryInvariantError";
}
