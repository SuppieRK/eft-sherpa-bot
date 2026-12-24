export interface TarkovMapCatalogSource {
  endpoint: string;
  retrievedOn: string;
  sha256: string;
  gameMode: "pve";
  snapshotPath: string;
}

export interface TarkovMapDefinition {
  id: string;
  name: string;
  aliases: readonly string[];
  readonly raidPreparationReminder?: string;
  sourceLocationIds: readonly string[];
  sourceNormalizedNames: readonly string[];
}

export const TARKOV_MAP_CATALOG_VERSION = "2026-08-20.1";

export const TARKOV_MAP_CATALOG_SOURCE: TarkovMapCatalogSource = {
  endpoint: "https://json.tarkov.dev/pve/maps?lang=en",
  retrievedOn: "2026-08-14",
  sha256: "b778d4233760c546d7359304ab27cd02f2646bdead0a29863e26d66d4046d061",
  gameMode: "pve",
  snapshotPath: "docs/data/tarkov-maps-2026-08-14.json",
};

export const TARKOV_MAPS = [
  {
    id: "factory",
    name: "Factory",
    aliases: ["factory", "fac", "night factory", "factory night"],
    sourceLocationIds: ["55f2d3fd4bdc2d5f408b4567", "59fc81d786f774390775787e"],
    sourceNormalizedNames: ["factory", "night-factory"],
  },
  {
    id: "customs",
    name: "Customs",
    aliases: ["customs", "custom", "big red"],
    sourceLocationIds: ["56f40101d2720b2a4d8b45d6"],
    sourceNormalizedNames: ["customs"],
  },
  {
    id: "woods",
    name: "Woods",
    aliases: ["woods", "wood"],
    sourceLocationIds: ["5704e3c2d2720bac5b8b4567"],
    sourceNormalizedNames: ["woods"],
  },
  {
    id: "lighthouse",
    name: "Lighthouse",
    aliases: ["lighthouse", "light house", "lh"],
    sourceLocationIds: ["5704e4dad2720bb55b8b4567"],
    sourceNormalizedNames: ["lighthouse"],
  },
  {
    id: "shoreline",
    name: "Shoreline",
    aliases: ["shoreline", "shore", "resort"],
    sourceLocationIds: ["5704e554d2720bac5b8b456e"],
    sourceNormalizedNames: ["shoreline"],
  },
  {
    id: "reserve",
    name: "Reserve",
    aliases: ["reserve", "rezerv", "military base"],
    sourceLocationIds: ["5704e5fad2720bc05b8b4567"],
    sourceNormalizedNames: ["reserve"],
  },
  {
    id: "interchange",
    name: "Interchange",
    aliases: ["interchange", "inter", "mall"],
    sourceLocationIds: ["5714dbc024597771384a510d"],
    sourceNormalizedNames: ["interchange"],
  },
  {
    id: "streets-of-tarkov",
    name: "Streets of Tarkov",
    aliases: ["streets of tarkov", "streets", "sot"],
    sourceLocationIds: ["5714dc692459777137212e12"],
    sourceNormalizedNames: ["streets-of-tarkov"],
  },
  {
    id: "the-lab",
    name: "The Lab",
    aliases: ["the lab", "lab", "labs", "dark lab", "lab dark"],
    raidPreparationReminder: "Each player: TerraGroup Labs access keycard.",
    sourceLocationIds: ["5b0fc42d86f7744a585f9105", "6a294a5b5eb5f9a1700417b7"],
    sourceNormalizedNames: ["the-lab", "the-lab-dark"],
  },
  {
    id: "ground-zero",
    name: "Ground Zero",
    aliases: ["ground zero", "groundzero", "gz", "ground zero 21+"],
    sourceLocationIds: [
      "653e6760052c01c1c805532f",
      "65b8d6f5cdde2479cb2a3125",
      "68236e8153654e8c1200798a",
    ],
    sourceNormalizedNames: ["ground-zero", "ground-zero-21", "ground-zero-tutorial"],
  },
  {
    id: "terminal",
    name: "Terminal",
    aliases: ["terminal", "term"],
    raidPreparationReminder:
      "Each player: Reprogrammed RFID keycard with Mr. Kerman's hash codes + Secure container Alpha-1 with TerraGroup evidence, RFID keycard with unknown name, Reprogrammed RFID keycard with Prapor's hash codes, or Prapor's letter for the port checkpoint. Enter through Shoreline from 21:00 to 06:00.",
    sourceLocationIds: ["65cc8f81a9aac3e77d0cfd3e"],
    sourceNormalizedNames: ["terminal"],
  },
  {
    id: "the-labyrinth",
    name: "The Labyrinth",
    aliases: ["the labyrinth", "labyrinth", "maze"],
    raidPreparationReminder:
      "Each player: Labrys access keycard. Party: one Knossos LLC facility key.",
    sourceLocationIds: ["6733700029c367a3d40b02af"],
    sourceNormalizedNames: ["the-labyrinth"],
  },
  {
    id: "icebreaker",
    name: "Icebreaker",
    aliases: ["icebreaker", "ice breaker", "boreas"],
    raidPreparationReminder: "Each player: Sudak-Tudak kit and current Euro exit fee.",
    sourceLocationIds: ["69af492a4819ea4ba10a69c5"],
    sourceNormalizedNames: ["icebreaker"],
  },
] as const satisfies readonly TarkovMapDefinition[];

function normalizeMapInput(value: string): string {
  return value.trim().toLocaleLowerCase("en-US").replaceAll(/[-_]+/g, " ").replaceAll(/\s+/g, " ");
}

const mapByAlias = new Map(
  TARKOV_MAPS.flatMap((map) =>
    map.aliases.map((alias) => [normalizeMapInput(alias), map] as const),
  ),
);

export function resolveTarkovMap(value: string): TarkovMapDefinition | undefined {
  return mapByAlias.get(normalizeMapInput(value));
}
