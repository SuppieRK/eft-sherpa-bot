import { formatModeMap, type GameMode, parseGameMode } from "../../domain/game-mode";
import {
  REQUEST_NOTES_MAX_LENGTH,
  REQUEST_OBJECTIVE_MAX_LENGTH,
  type RequestFormValidation,
  supportedMapChoices,
  validateRequestForm,
} from "../../domain/help-request";
import type { CreateHelpRequestOutcome } from "../../domain/sherpa-repository";

export const DISCORD_REQUEST_COMMAND = "request";
export const DISCORD_REQUEST_MODAL_ID = "request:create:v1";
export const DISCORD_REQUEST_MODAL_V2_PREFIX = "request:create:v2:";

const fields = {
  inGameName: "request:in-game-name",
  map: "request:map",
  objective: "request:objective",
  notes: "request:notes",
} as const;

interface DiscordModalInput {
  type: 4;
  custom_id: string;
  style: 1 | 2;
  required: boolean;
  max_length: number;
  placeholder?: string;
  value?: string;
}

interface DiscordModalSelect {
  type: 3;
  custom_id: string;
  required: true;
  min_values: 1;
  max_values: 1;
  placeholder: string;
  options: ReadonlyArray<{ label: string; value: string }>;
}

interface DiscordModalLabel {
  type: 18;
  label: string;
  description?: string;
  component: DiscordModalInput | DiscordModalSelect;
}

export interface DiscordRequestModal {
  custom_id: string;
  title: string;
  components: DiscordModalLabel[];
}

function textInput(
  customId: string,
  style: 1 | 2,
  required: boolean,
  maxLength: number,
  placeholder?: string,
  value?: string,
): DiscordModalInput {
  return {
    type: 4,
    custom_id: customId,
    style,
    required,
    max_length: maxLength,
    ...(placeholder === undefined ? {} : { placeholder }),
    ...(value === undefined ? {} : { value }),
  };
}

export function requestModalGameMode(customId: string): GameMode | undefined {
  if (customId === DISCORD_REQUEST_MODAL_ID) return "pve";
  if (!customId.startsWith(DISCORD_REQUEST_MODAL_V2_PREFIX)) return undefined;
  return parseGameMode(customId.slice(DISCORD_REQUEST_MODAL_V2_PREFIX.length));
}

export function buildDiscordRequestModal(
  gameMode: GameMode,
  initial?: {
    inGameName?: string;
  },
): DiscordRequestModal {
  return {
    custom_id: `${DISCORD_REQUEST_MODAL_V2_PREFIX}${gameMode}`,
    title: "Ask for raid help",
    components: [
      {
        type: 18,
        label: "In-game name",
        component: textInput(
          fields.inGameName,
          1,
          true,
          64,
          "Your Escape from Tarkov name",
          initial?.inGameName,
        ),
      },
      {
        type: 18,
        label: "Map",
        component: {
          type: 3,
          custom_id: fields.map,
          required: true,
          min_values: 1,
          max_values: 1,
          placeholder: "Choose a map",
          options: supportedMapChoices(),
        },
      },
      {
        type: 18,
        label: "What do you need help with?",
        description: "Maximum 150 characters.",
        component: textInput(
          fields.objective,
          2,
          true,
          REQUEST_OBJECTIVE_MAX_LENGTH,
          "Task, objective, or item",
        ),
      },
      {
        type: 18,
        label: "Notes",
        description: "Optional. Maximum 250 characters.",
        component: textInput(fields.notes, 2, false, REQUEST_NOTES_MAX_LENGTH),
      },
    ],
  };
}

export function validateDiscordRequestModal(
  values: Readonly<Record<string, string>>,
  gameMode: GameMode,
  twitchLogin: string,
): RequestFormValidation {
  return validateRequestForm({
    gameMode,
    twitchLogin,
    inGameName: values[fields.inGameName] ?? "",
    map: values[fields.map] ?? "",
    objective: values[fields.objective] ?? "",
    ...(values[fields.notes] === undefined ? {} : { notes: values[fields.notes] }),
  });
}

export function buildDiscordRequestValidationReply(validation: RequestFormValidation): string {
  if (validation.valid) {
    throw new Error("A valid request has no validation reply");
  }
  const issueList = validation.issues.map((issue) => `• ${issue.message}`).join("\n");
  return `Please fix this request:\n${issueList}`;
}

export function buildDiscordRequestReply(
  gameMode: GameMode,
  mapName: string,
  result: CreateHelpRequestOutcome,
): string {
  const raidName = formatModeMap(gameMode, mapName);
  if (result.outcome !== "already_active") {
    return `Your help request for ${raidName} is in the queue. Use \`/queue\` to check it.`;
  }
  return [
    `**You already have an open request for ${raidName}.**`,
    `You submitted it on <t:${Math.floor(result.createdAt / 1000)}:D>. No new request was created. Your original goal and place are unchanged.`,
    ...(result.protectedPlan
      ? ["Your spot is reserved in a planned raid, so this request stays off the activity list."]
      : []),
    "Use `/queue` to check your request or `/cancel` to withdraw it.",
  ].join("\n");
}
