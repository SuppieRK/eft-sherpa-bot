const GAME_MODES = ["pvp-seasonal", "pvp", "pve"] as const;

export type GameMode = (typeof GAME_MODES)[number];

const GAME_MODE_LABELS: Readonly<Record<GameMode, string>> = {
  "pvp-seasonal": "PvP Seasonal",
  pvp: "PvP",
  pve: "PvE",
};

const GAME_MODE_CODES: Readonly<Record<GameMode, number>> = {
  "pvp-seasonal": 0,
  pvp: 1,
  pve: 2,
};

export function parseGameMode(value: string | undefined): GameMode | undefined {
  return GAME_MODES.find((mode) => mode === value);
}

export function gameModeLabel(mode: GameMode): string {
  return GAME_MODE_LABELS[mode];
}

export function gameModeCode(mode: GameMode): number {
  return GAME_MODE_CODES[mode];
}

export function gameModeFromCode(code: number): GameMode | undefined {
  return GAME_MODES.find((mode) => GAME_MODE_CODES[mode] === code);
}

export function formatModeMap(mode: GameMode, mapName: string): string {
  return `${gameModeLabel(mode)} · ${mapName}`;
}
