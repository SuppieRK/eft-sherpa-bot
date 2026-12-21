import { type GameMode, gameModeCode, gameModeLabel } from "../../domain/game-mode";
import { resolveTarkovMap } from "../../domain/maps/catalog";
import {
  QUEUE_RAID_EXACT_LIMIT,
  QUEUE_REQUEST_EXACT_LIMIT,
  type QueueCaller,
  type QueueFacts,
  type QueueQueryRepository,
} from "../../domain/queue-queries";
import {
  type CreateHelpRequest,
  type CreateHelpRequestOutcome,
  RepositoryInvariantError,
  type UserMapping,
} from "../../domain/sherpa-repository";
import {
  BOARD_PAGE_SIZE,
  type BoardPageTarget,
  type CallStatus,
  type PullRequesterSource,
  type StaffBoardMember,
  type StaffBoardRaid,
  type StaffBoardSnapshot,
} from "../../domain/staff-board";

import type {
  StaffLeaderStatistic,
  StaffStatistics,
  StaffStatisticsRepository,
} from "../../domain/staff-statistics";
import {
  type StaffUserDirectoryEntry,
  type StaffUserDirectoryPage,
  type StaffUserDirectoryRepository,
  USER_DIRECTORY_PAGE_SIZE,
  type UserDirectoryDirection,
} from "../../domain/staff-user-directory";
import { normalizeTwitchLogin } from "../../domain/user-identity";
import { ACTIVITY_WINDOW_MS } from "./activity";
import {
  D1IdentityTransitions,
  rethrowDiscordAttachmentConflict,
  type UserMappingRow,
} from "./d1-identity-transitions";

const PLATFORM = { discord: 0, twitch: 1 } as const;
const LEADER_TYPE = { streamer: 0, volunteer: 1 } as const;
const CALL_STATUS = { pending: 0, sent: 1, failed: 2, not_requested: 3 } as const;
const MEMBER_STATE = { planned: 0, completed: 1, removed: 2 } as const;
const SORT_STEP = 1_000_000;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1_000;
const RECEIPT_CLEANUP_BATCH_SIZE = 100;
const RECEIPT_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;
const DISCORD_MUTATION_CLAIM_MS = 5 * 60 * 1_000;
const TWITCH_COMMAND_CLAIM_MS = 2 * 60 * 1_000;
export const BOARD_DRAIN_LEASE_MS = 30 * 1_000;
const MAX_REQUESTERS_PER_RAID = 4;
const MATERIALIZATION_BOARD_LOOKAHEAD = 2;
const MATERIALIZATION_BATCH_SIZE =
  BOARD_PAGE_SIZE * MAX_REQUESTERS_PER_RAID * MATERIALIZATION_BOARD_LOOKAHEAD;

interface RequestRow {
  id: number;
  state: "waiting" | "planned" | "completed" | "canceled";
}

interface SelectedRequestRow extends RequestRow {
  createdAt: number;
  protectedPlan?: number;
  linked: number;
  reference: string;
  queueSequence: number;
  sourceDeliveryId: string;
  sourcePlatform: number;
}

interface RaidRow {
  gameMode: GameMode;
  id: number;
  mapId: string;
  state: "planned" | "active" | "completed" | "canceled";
  outcome: "helped" | "not_run" | null;
  requesterCapacity: number;
  sortKey: number;
  manualOrder: number;
  serviceLane: 0 | 1;
  serviceKey: number;
  leaderDiscordUserId: string | null;
  leaderType: "streamer" | "volunteer" | null;
  automaticFill: number;
  startedAt: number | null;
  discordCallStatus: CallStatus;
  twitchCallStatus: CallStatus;
  staffMessageId: string | null;
  nextMoveRaidId: number | null;
  memberId: number | null;
  memberState: number | null;
  requestId: number | null;
  twitchLogin: string | null;
  skipTwitchCall: number;
  inGameName: string | null;
  discordUserId: string | null;
  objective: string | null;
  notes: string | null;
  memberPosition: number | null;
}

interface CommunityStateRow {
  staffBoardMessageId: string | null;
  raidCount: number;
  boardDirtyVersion: number;
  boardPageNumber: number;
  boardPageDirection: -1 | 0 | 1;
}

export interface BoardDrainLease {
  dirtyVersion: number;
  renderedVersion: number;
  token: string;
  canonicalMessageId?: string;
}

function directoryEntry(row: UserMappingRow): StaffUserDirectoryEntry {
  return {
    twitchLogin: row.twitchLogin,
    twitchIdentityObserved: row.twitchUserId !== null,
    ...(row.twitchUserId === null ? {} : { twitchUserId: row.twitchUserId }),
    ...(row.discordUserId === null ? {} : { discordUserId: row.discordUserId }),
    ...(row.discordDisplayName === null ? {} : { discordDisplayName: row.discordDisplayName }),
    ...(row.inGameName === null ? {} : { inGameName: row.inGameName }),
  };
}

interface StatisticsSummaryRow {
  submittedRequests: number;
  helpedRequests: number;
  openRequests: number;
  canceledRequests: number;
  successfulRaids: number;
  creditedLeaderCount: number;
}

type LeaderStatisticRow = StaffLeaderStatistic;

interface TwitchReceiptRow {
  replyText: string | null;
  replyToMessageId: string | null;
  replyStatus: "pending" | "sent" | "failed" | null;
  processingUntil: number | null;
  processingToken: string | null;
  sendToken: string | null;
}

function twitchReplyReceipt(row: TwitchReceiptRow): TwitchReplyReceipt {
  if (row.replyText === null || row.replyStatus === null) {
    throw new RepositoryInvariantError("The Twitch reply is not ready.");
  }
  return {
    replyText: row.replyText,
    replyStatus: row.replyStatus,
    sendClaimed: row.sendToken !== null,
    ...(row.replyToMessageId === null ? {} : { replyToMessageId: row.replyToMessageId }),
  };
}

interface WaitingRow {
  gameMode: number;
  requestId: number;
  mapId: string;
}

interface OpenGroupRow {
  gameMode: number;
  groupId: number;
  mapId: string;
  sortKey: number;
  requesterCapacity: number;
  memberCount: number;
}

interface MaterializedGroup extends OpenGroupRow {
  actionKey?: string;
  plannedAssignmentCount: number;
}

interface NewMaterializedGroup {
  anchorRequestId: number;
  actionKey: string;
  gameMode: number;
  mapId: string;
  capacity: number;
  sortKey: number;
}

interface MaterializedAssignment {
  requestId: number;
  groupId: number | null;
  actionKey: string | null;
  positionOffset: number;
}

interface QueueSelectionRow {
  leaderLogin: string | null;
  leaderDiscordUserId: string | null;
  gameMode: GameMode;
  requestId: number;
  mapId: string;
  groupId: number;
  serviceLane: 0 | 1;
  serviceKey: number;
  membersAhead: number;
}
interface QueueRaidOrderRow {
  groupId: number;
  serviceLane: 0 | 1;
  serviceKey: number;
}

interface RequesterFollowUpWindow {
  sourceSortKey: number;
  anchorSortKey: number;
  nextSortKey: number | null;
  followUpCount: number;
  reusableGroupId: number | null;
}

interface PostponeRequesterInput {
  groupId: number;
  requestId: number;
  actionKey: string;
  changedAt: Date;
  expectedState?: "planned" | "active";
  expectedStaffMessageId?: string;
  expectedDestinationId?: number;
}

interface AssignmentChange {
  action: "take" | "release" | "complete" | "cancel" | "withdraw" | "remove";
  mode?: number;
  mapId?: string;
  requestId: number;
  revision: number;
  actor: string;
  streamer: boolean;
  now: number;
  recipientLimit: number;
}

interface ValidatedCreateRequest {
  actionKey: string;
  notes?: string;
  objective: string;
  platform: number;
  requesterCapacity: number;
  timestamp: number;
  twitchLogin: string;
}

interface PullBoundaryRow {
  automaticFill: number;
  currentMemberCount: number;
  groupId: number;
  leaderDiscordUserId: string | null;
  requesterCapacity: number;
  staffMessageId: string | null;
  state: "planned" | "active";
}

export interface PullRequesterCandidates {
  source: PullRequesterSource;
}

interface PullSourceRow {
  groupId: number;
  previousSourceId?: number | null;
  nextSourceId?: number | null;
}

export interface PullRequesterResult {
  destination: StaffBoardRaid;
  sourceDisposition: "closed" | "pushed" | "retained";
}

interface PullRequesterInput {
  destinationGroupId: number;
  authorizedDestination?: StaffBoardRaid;
  sourceGroupId: number;
  requestId: number;
  actionKey: string;
  changedAt: Date;
}

interface PullRequesterPlan {
  destination: StaffBoardRaid;
  sourceSortKey: number;
  remainder: number[];
  remainderJson: string;
  boundary: PullBoundaryRow | null;
  canPush: boolean;
  sourceDisposition: PullRequesterResult["sourceDisposition"];
  timestamp: number;
}

function epoch(date: Date): number {
  return date.getTime();
}

function rethrowStaleRaidTransition(error: unknown): never {
  if (error instanceof Error && error.message.includes("malformed JSON")) {
    throw new RepositoryInvariantError("That action is out of date. Review the raid again.");
  }
  throw error;
}

function requesterFollowUpSortKey(
  sourceBecomesEmpty: boolean,
  window: RequesterFollowUpWindow,
): number {
  if (sourceBecomesEmpty && window.followUpCount === 0) return window.sourceSortKey;
  if (window.nextSortKey === null) return window.anchorSortKey + SORT_STEP;
  return Math.floor((window.anchorSortKey + window.nextSortKey) / 2);
}

function requestProjection(): string {
  return `id, 'C' || id AS reference, id AS queueSequence,
          CASE state WHEN 0 THEN 'waiting' WHEN 1 THEN 'planned'
                     WHEN 2 THEN 'completed' ELSE 'canceled' END AS state`;
}

function raidFromRow(row: RaidRow): StaffBoardRaid {
  return {
    gameMode: row.gameMode,
    id: row.id,
    mapId: row.mapId,
    state: row.state,
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    requesterCapacity: row.requesterCapacity,
    sortKey: row.sortKey,
    manualOrder: row.manualOrder,
    serviceLane: row.serviceLane,
    serviceKey: row.serviceKey,
    ...(row.leaderDiscordUserId === null ? {} : { leaderDiscordUserId: row.leaderDiscordUserId }),
    ...(row.leaderType === null ? {} : { leaderType: row.leaderType }),
    automaticFill: row.automaticFill === 1,
    ...(row.startedAt === null ? {} : { startedAt: row.startedAt }),
    discordCallStatus: row.discordCallStatus,
    twitchCallStatus: row.twitchCallStatus,
    ...(row.staffMessageId === null ? {} : { staffMessageId: row.staffMessageId }),
    ...(row.nextMoveRaidId == null ? {} : { nextMoveRaidId: row.nextMoveRaidId }),
    members: [],
  };
}

function rowMemberMatchesRaid(row: RaidRow, raid: StaffBoardRaid): boolean {
  if (raid.state === "planned" || raid.state === "active") {
    return row.memberState === MEMBER_STATE.planned;
  }
  if (raid.outcome === "helped") {
    return row.memberState === MEMBER_STATE.completed;
  }
  return row.memberState !== MEMBER_STATE.removed;
}

function memberFromRow(row: RaidRow): StaffBoardMember | undefined {
  if (
    row.memberId === null ||
    row.requestId === null ||
    row.twitchLogin === null ||
    row.inGameName === null ||
    row.objective === null ||
    row.memberPosition === null
  ) {
    return undefined;
  }
  return {
    id: row.memberId,
    requestId: row.requestId,
    twitchLogin: row.twitchLogin,
    ...(row.skipTwitchCall ? { skipTwitchCall: true } : {}),
    inGameName: row.inGameName,
    ...(row.discordUserId === null ? {} : { discordUserId: row.discordUserId }),
    objective: row.objective,
    ...(row.notes === null ? {} : { notes: row.notes }),
    position: row.memberPosition,
  };
}

function mapRaidRows(rows: readonly RaidRow[]): StaffBoardRaid[] {
  const raids = new Map<number, StaffBoardRaid>();
  for (const row of rows) {
    let raid = raids.get(row.id);
    if (raid === undefined) {
      raid = raidFromRow(row);
      raids.set(row.id, raid);
    }
    const member = memberFromRow(row);
    if (member !== undefined && rowMemberMatchesRaid(row, raid)) raid.members.push(member);
  }
  return [...raids.values()];
}

function nextMoveRaidSql(source: string): string {
  return `SELECT destination.id FROM raid_groups AS destination
    INDEXED BY raid_groups_move_destination_idx
    WHERE destination.state = 0 AND destination.automatic_fill = 1
      AND destination.staff_message_id IS NULL
      AND destination.current_member_count < destination.requester_capacity
      AND destination.game_mode = ${source}.game_mode AND destination.map_id = ${source}.map_id
      AND (destination.service_key, destination.id) > (${source}.service_key, ${source}.id)
    ORDER BY destination.service_key, destination.id LIMIT 1`;
}

function raidSelectSql(where: string, memberState?: number): string {
  return `/* d1:raid.hydrate */ SELECT raid.id,
                 CASE raid.game_mode WHEN 0 THEN 'pvp-seasonal'
                      WHEN 1 THEN 'pvp' ELSE 'pve' END AS gameMode,
                 raid.map_id AS mapId,
                 CASE raid.state WHEN 0 THEN 'planned' WHEN 1 THEN 'active'
                                 WHEN 2 THEN 'completed' ELSE 'canceled' END AS state,
                 CASE raid.outcome WHEN 0 THEN 'helped' WHEN 1 THEN 'not_run' END AS outcome,
                 raid.requester_capacity AS requesterCapacity,
                 raid.sort_key AS sortKey,
                 raid.manual_order AS manualOrder,
                 raid.service_lane AS serviceLane, raid.service_key AS serviceKey,
                 raid.leader_discord_user_id AS leaderDiscordUserId,
                 CASE raid.leader_type WHEN 0 THEN 'streamer' WHEN 1 THEN 'volunteer' END AS leaderType,
                 raid.automatic_fill AS automaticFill,
                 raid.started_at AS startedAt,
                 CASE raid.discord_call_status WHEN 0 THEN 'pending' WHEN 1 THEN 'sent'
                   WHEN 2 THEN 'failed' ELSE 'not_requested' END AS discordCallStatus,
                 CASE raid.twitch_call_status WHEN 0 THEN 'pending' WHEN 1 THEN 'sent'
                   WHEN 2 THEN 'failed' ELSE 'not_requested' END AS twitchCallStatus,
                 raid.staff_message_id AS staffMessageId,
                 CASE WHEN raid.state = 0 AND raid.automatic_fill = 0
                    AND member.position = (SELECT min(current.position) FROM raid_group_members AS current
                                           WHERE current.group_id = raid.id AND current.state = 0)
                   THEN (${nextMoveRaidSql("raid")}) END AS nextMoveRaidId,
                 member.id AS memberId, member.state AS memberState,
                 member.request_id AS requestId,
                 coalesce(stable_mapping.twitch_login, request.twitch_login) AS twitchLogin,
                 request.source_platform=0 AND stable_mapping.twitch_link_verified_at IS NULL AS skipTwitchCall,
                 request.in_game_name AS inGameName,
                 CASE WHEN request.source_platform=0 THEN request.discord_user_id
                      WHEN stable_mapping.twitch_link_verified_at IS NOT NULL THEN stable_mapping.discord_user_id END AS discordUserId,
                 request.objective, request.notes, member.position AS memberPosition
          FROM raid_groups AS raid
          LEFT JOIN raid_group_members AS member
            ON member.group_id = raid.id
           ${memberState === undefined ? "" : `AND member.state = ${memberState}`}
          LEFT JOIN help_requests AS request ON request.id = member.request_id
          LEFT JOIN user_mappings AS stable_mapping
            ON (request.source_platform=1 AND stable_mapping.twitch_user_id=request.twitch_user_id)
              OR (request.source_platform=0 AND stable_mapping.discord_user_id=request.discord_user_id AND stable_mapping.twitch_link_verified_at IS NOT NULL)
          ${where}
          ORDER BY raid.service_lane, raid.service_key, raid.id, member.position`;
}

function boundedBoardRaidSql(): string {
  const projection = "id AS groupId, service_lane AS serviceLane, service_key AS serviceKey";
  const limit = BOARD_PAGE_SIZE + 1;
  const navigation = (reverse: boolean) => {
    const comparison = reverse ? "<" : ">";
    const order = reverse ? "DESC" : "ASC";
    // Explicit lane equality and key range let SQLite seek beyond a deep cursor.
    // Each range is capped before the small cross-lane merge.
    return `SELECT * FROM (
      SELECT * FROM (
        SELECT ${projection} FROM raid_groups
        WHERE state IN (0, 1) AND service_lane = (SELECT board_page_lane FROM page)
          AND service_key ${comparison}= (SELECT board_page_key FROM page)
          AND (service_key, id) ${comparison} (SELECT board_page_key, board_page_id FROM page)
        ORDER BY service_key ${order}, id ${order} LIMIT ${limit}
      )
      UNION ALL SELECT * FROM (
        SELECT ${projection} FROM raid_groups
        WHERE state IN (0, 1) AND service_lane ${comparison} (SELECT board_page_lane FROM page)
        ORDER BY service_lane ${order}, service_key ${order}, id ${order} LIMIT ${limit}
      )
    ) ORDER BY serviceLane ${order}, serviceKey ${order}, groupId ${order}
      LIMIT CASE WHEN (SELECT board_page_direction FROM page) = ${reverse ? -1 : 1} THEN ${limit} ELSE 0 END`;
  };
  // LIMIT zero prevents inactive navigation branches from visiting raid rows.
  return `/* d1:board.page */ WITH page AS MATERIALIZED (
    SELECT board_page_direction, board_page_lane, board_page_key, board_page_id
    FROM community_state WHERE community_id = 'butcoffee'
  )
  SELECT * FROM (
    SELECT ${projection} FROM raid_groups WHERE state IN (0, 1)
    ORDER BY service_lane, service_key, id
    LIMIT CASE WHEN coalesce((SELECT board_page_direction FROM page), 0) = 0 THEN ${limit} ELSE 0 END
  )
  UNION ALL SELECT * FROM (${navigation(false)})
  UNION ALL SELECT * FROM (${navigation(true)})`;
}
function eligiblePullSourceSql(comparison = "", reverse = false): string {
  return `SELECT source.id
          FROM raid_groups AS source INDEXED BY raid_groups_pull_source_idx
          WHERE source.game_mode = destination.game_mode AND source.map_id = destination.map_id
            AND source.id <> destination.id
            AND source.state = 0 AND source.staff_message_id IS NULL
            AND (source.automatic_fill = 1 OR source.leader_discord_user_id IS NOT NULL)
            AND source.current_member_count > 0
            ${comparison}
          ORDER BY source.service_key ${reverse ? "DESC" : "ASC"} LIMIT 1`;
}
function pullSourceIdSql(
  requireStaffMessage = true,
  selectedSource = false,
  neighbors = false,
): string {
  const selectedId = selectedSource ? "?" : `(${eligiblePullSourceSql()})`;
  const previous = selectedSource
    ? "(" + eligiblePullSourceSql("AND source.service_key < selected.service_key", true) + ")"
    : "NULL";
  const navigation = neighbors
    ? `,
    ${previous} AS previousSourceId,
    (${eligiblePullSourceSql("AND source.service_key > selected.service_key")}) AS nextSourceId`
    : "";
  return `WITH destination AS (
            SELECT id, game_mode, map_id
            FROM raid_groups
            WHERE id = ? AND state IN (0, 1) AND automatic_fill = 0
              ${requireStaffMessage ? "AND staff_message_id IS NOT NULL" : ""}
              AND current_member_count < requester_capacity
          )
          SELECT selected.id AS groupId ${navigation} FROM destination
          JOIN raid_groups selected ON selected.id = ${selectedId}
          WHERE selected.id <> destination.id
              AND selected.game_mode = destination.game_mode AND selected.map_id = destination.map_id
              AND selected.state = 0 AND selected.staff_message_id IS NULL
              AND (selected.automatic_fill = 1 OR selected.leader_discord_user_id IS NOT NULL)
              AND selected.current_member_count > 0`;
}

function pullSourceWithNavigation(source: StaffBoardRaid, row: PullSourceRow): PullRequesterSource {
  return {
    ...source,
    ...(row.previousSourceId == null ? {} : { previousSourceId: row.previousSourceId }),
    ...(row.nextSourceId == null ? {} : { nextSourceId: row.nextSourceId }),
  };
}

function materializationBucketKey(row: { gameMode: number; mapId: string }): string {
  return `${row.gameMode}:${row.mapId}`;
}

function availableMaterializationGroups(
  rows: readonly OpenGroupRow[],
): Map<string, { groups: MaterializedGroup[]; index: number }> {
  const buckets = new Map<string, { groups: MaterializedGroup[]; index: number }>();
  for (const row of rows) {
    if (row.memberCount >= row.requesterCapacity) continue;
    const key = materializationBucketKey(row);
    const bucket = buckets.get(key) ?? { groups: [], index: 0 };
    bucket.groups.push({ ...row, plannedAssignmentCount: 0 });
    buckets.set(key, bucket);
  }
  return buckets;
}

function createMaterializedGroup(
  request: WaitingRow,
  maxima: { value: number },
  capacityForMap: (mapId: string) => number,
  passKey: string,
): MaterializedGroup {
  maxima.value += SORT_STEP;
  return {
    groupId: 0,
    actionKey: `materialize:${passKey}:${request.requestId}`,
    gameMode: request.gameMode,
    mapId: request.mapId,
    sortKey: maxima.value,
    requesterCapacity: capacityForMap(request.mapId),
    memberCount: 0,
    plannedAssignmentCount: 0,
  };
}

function planMaterialization(
  waiting: readonly WaitingRow[],
  existing: readonly OpenGroupRow[],
  initialMaximum: number,
  capacityForMap: (mapId: string) => number,
  passKey: string,
): { newGroups: NewMaterializedGroup[]; assignments: MaterializedAssignment[] } {
  const buckets = availableMaterializationGroups(existing);
  const maxima = { value: initialMaximum };
  const newGroups: NewMaterializedGroup[] = [];
  const assignments: MaterializedAssignment[] = [];
  for (const request of waiting) {
    const bucketKey = materializationBucketKey(request);
    const bucket = buckets.get(bucketKey) ?? { groups: [], index: 0 };
    let group = bucket.groups[bucket.index];
    if (group === undefined) {
      group = createMaterializedGroup(request, maxima, capacityForMap, passKey);
      bucket.groups.push(group);
      buckets.set(bucketKey, bucket);
      newGroups.push({
        anchorRequestId: request.requestId,
        actionKey: `materialize:${passKey}:${request.requestId}`,
        gameMode: request.gameMode,
        mapId: request.mapId,
        capacity: group.requesterCapacity,
        sortKey: group.sortKey,
      });
    }
    group.memberCount += 1;
    group.plannedAssignmentCount += 1;
    assignments.push({
      requestId: request.requestId,
      groupId: group.groupId === 0 ? null : group.groupId,
      actionKey: group.actionKey ?? null,
      positionOffset: group.plannedAssignmentCount,
    });
    if (group.memberCount >= group.requesterCapacity) bucket.index += 1;
  }
  return { newGroups, assignments };
}

export interface TwitchReplyReceipt {
  replyText: string;
  replyToMessageId?: string;
  replyStatus: "pending" | "sent" | "failed";
  sendClaimed: boolean;
}

export type TwitchCommandClaim =
  | { outcome: "claimed"; claimToken: string }
  | { outcome: "processing" }
  | { outcome: "ready"; receipt: TwitchReplyReceipt };

export interface TwitchReplyDeliveryClaim {
  sendToken: string;
  receipt: TwitchReplyReceipt;
}

export class D1MvpRepository
  implements QueueQueryRepository, StaffStatisticsRepository, StaffUserDirectoryRepository
{
  private readonly identities: D1IdentityTransitions;

  constructor(private readonly database: D1Database) {
    this.identities = new D1IdentityTransitions(database);
  }

  private boardDirtyStatement(
    timestamp: number,
    onlyIfPreviousStatementChanged = false,
  ): D1PreparedStatement {
    const values = onlyIfPreviousStatementChanged
      ? "SELECT 'butcoffee', 1, ?, ? WHERE changes() > 0"
      : "VALUES ('butcoffee', 1, ?, ?)";
    return this.database
      .prepare(
        `INSERT INTO community_state
           (community_id, board_dirty_version, created_at, updated_at)
         ${values}
         ON CONFLICT(community_id) DO UPDATE SET
           board_dirty_version = community_state.board_dirty_version + 1,
           board_page_number = 1, board_page_direction = 0,
           board_page_lane = 0, board_page_key = 0, board_page_id = 0,
           updated_at = excluded.updated_at`,
      )
      .bind(timestamp, timestamp);
  }

  private validateCreateRequest(input: CreateHelpRequest): ValidatedCreateRequest {
    if (input.discordUserId === undefined && input.twitchUserId === undefined) {
      throw new RepositoryInvariantError("a request requires a Discord or Twitch caller ID");
    }
    const twitchLogin = normalizeTwitchLogin(input.twitchLogin);
    const objective = input.objective.trim();
    const notes = input.notes?.trim() || undefined;
    if (twitchLogin === undefined) {
      throw new RepositoryInvariantError("a request requires a valid Twitch name");
    }
    if (objective.length < 1 || objective.length > 150) {
      throw new RepositoryInvariantError("the request objective must contain 1 to 150 characters");
    }
    if (notes !== undefined && notes.length > 250) {
      throw new RepositoryInvariantError("request notes must contain at most 250 characters");
    }
    if (!Number.isInteger(input.recipientLimit) || input.recipientLimit < 1) {
      throw new RepositoryInvariantError("recipient limit must be a positive integer");
    }
    const platform = PLATFORM[input.sourcePlatform];
    return {
      twitchLogin,
      objective,
      ...(notes === undefined ? {} : { notes }),
      requesterCapacity: this.requesterCapacity(input.mapId, input.recipientLimit),
      timestamp: epoch(input.observedAt),
      platform,
      actionKey: `intake:${platform}:${input.sourceDeliveryId}`,
    };
  }

  private async prepareBooking(input: CreateHelpRequest, validated: ValidatedCreateRequest) {
    const { timestamp } = validated;
    const { twitchLogin, statements } = await this.identities.prepareRequestMapping({
      twitchLogin: validated.twitchLogin,
      ...(input.twitchUserId === undefined ? {} : { twitchUserId: input.twitchUserId }),
      ...(input.discordUserId === undefined ? {} : { discordUserId: input.discordUserId }),
      ...(input.discordDisplayName === undefined
        ? {}
        : { discordDisplayName: input.discordDisplayName }),
      inGameName: input.inGameName,
      timestamp,
      ...(input.sourcePlatform === "twitch" && input.twitchUserId !== undefined
        ? { twitchObservationTimestamp: timestamp }
        : {}),
    });
    if (input.verifiedTwitchId !== undefined) {
      statements.unshift(
        this.database
          .prepare(`SELECT json_extract('{}',CASE WHEN EXISTS(
        SELECT 1 FROM user_mappings WHERE twitch_login=? AND discord_user_id=? AND twitch_user_id=?
        AND twitch_link_verified_at IS NOT NULL) THEN '$' ELSE 'discord_link_conflict' END)`)
          .bind(twitchLogin, input.discordUserId ?? null, input.verifiedTwitchId),
      );
    } else if (input.discordUserId !== undefined && input.canReplaceDiscordLink !== true) {
      statements.unshift(this.identities.discordAttachmentGuard(twitchLogin, input.discordUserId));
    }
    return { twitchLogin, statements };
  }

  async createRequest(input: CreateHelpRequest): Promise<CreateHelpRequestOutcome> {
    const validated = this.validateCreateRequest(input);
    const { actionKey, notes, objective, platform, requesterCapacity, timestamp } = validated;
    const { twitchLogin, statements } = await this.prepareBooking(input, validated);
    const requestInsertIndex = statements.length;
    statements.push(
      this.database
        .prepare(
          `INSERT OR IGNORE INTO help_requests
           (source_platform, source_delivery_id, discord_user_id, twitch_user_id, twitch_login,
            in_game_name, game_mode, map_id, objective, notes, state, created_at, updated_at,board_visible)
         VALUES (
           ?, ?,
           coalesce(?, (SELECT discord_user_id FROM user_mappings WHERE twitch_login = ?)),
           coalesce(?, (SELECT twitch_user_id FROM user_mappings WHERE twitch_login = ?)),
           ?, ?, ?, ?, ?, ?, 1, ?, ?, iif(iif(?1=0,?3,?5) IS NOT NULL,1,NULL)
         )
         RETURNING ${requestProjection()}`,
        )
        .bind(
          platform,
          input.sourceDeliveryId,
          input.discordUserId ?? null,
          twitchLogin,
          input.twitchUserId ?? null,
          twitchLogin,
          twitchLogin,
          input.inGameName.trim(),
          gameModeCode(input.gameMode),
          input.mapId,
          objective,
          notes ?? null,
          timestamp,
          timestamp,
        ),
      this.database
        .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at)
        SELECT ?1,?2,?3 WHERE ?2 IS NOT NULL AND (changes()=1 OR (
          ?1=0 AND NOT EXISTS (
            SELECT 1 FROM help_requests WHERE source_platform=0 AND source_delivery_id=?4
          )
        ))
        ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at,expiry_processed=NULL
        WHERE last_active_at<=excluded.last_active_at`)
        .bind(
          platform,
          (platform === 0 ? input.discordUserId : input.twitchUserId) ?? null,
          timestamp,
          input.sourceDeliveryId,
        ),
      this.database
        .prepare(
          `/* d1:assignment.intake_group */
           INSERT OR IGNORE INTO raid_groups
             (game_mode, sort_key, map_id, requester_capacity,
              last_action_key, created_at, updated_at)
           SELECT request.game_mode,
                  coalesce((
                    SELECT max(existing.sort_key) FROM raid_groups AS existing
                    WHERE existing.state IN (0, 1)
                  ), 0) + ?,
                  request.map_id, ?, ?, ?, ?
           FROM help_requests AS request
           WHERE request.source_platform = ? AND request.source_delivery_id = ?
             AND request.state IN (0, 1) AND request.taken_by_discord_user_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM raid_group_members AS member
               WHERE member.request_id = request.id AND member.state = 0
             )
             AND NOT EXISTS (
               SELECT 1 FROM raid_groups AS eligible
               WHERE eligible.game_mode = request.game_mode
                 AND eligible.map_id = request.map_id
                 AND eligible.state = 0 AND eligible.automatic_fill = 1
                 AND eligible.current_member_count < eligible.requester_capacity
             )`,
        )
        .bind(
          SORT_STEP,
          requesterCapacity,
          actionKey,
          timestamp,
          timestamp,
          platform,
          input.sourceDeliveryId,
        ),
    );
    const membershipInsertIndex = statements.length;
    statements.push(
      this.database
        .prepare(
          `/* d1:assignment.intake_membership */
           INSERT OR IGNORE INTO raid_group_members
             (group_id, request_id, position, created_at, updated_at)
           SELECT raid.id, request.id,
                  (SELECT coalesce(max(member.position), 0) + 1
                   FROM raid_group_members AS member
                   WHERE member.group_id = raid.id AND member.state = 0),
                  ?, ?
           FROM help_requests AS request
           JOIN raid_groups AS raid
             ON raid.game_mode = request.game_mode
            AND raid.map_id = request.map_id
            AND raid.state = 0 AND raid.automatic_fill = 1
            AND raid.current_member_count < raid.requester_capacity
           WHERE request.source_platform = ? AND request.source_delivery_id = ?
             AND request.state IN (0, 1) AND request.taken_by_discord_user_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM raid_group_members AS member
               WHERE member.request_id = request.id AND member.state = 0
             )
           ORDER BY raid.sort_key
           LIMIT 1
           RETURNING request_id`,
        )
        .bind(timestamp, timestamp, platform, input.sourceDeliveryId),
      this.boardDirtyStatement(timestamp, true),
      this.database
        .prepare(
          `INSERT INTO raid_group_members
             (group_id, request_id, position, created_at, updated_at)
           SELECT NULL, request.id, 0, ?, ?
           FROM help_requests AS request
           WHERE request.source_platform = ? AND request.source_delivery_id = ?
             AND request.state IN (0, 1) AND request.taken_by_discord_user_id IS NULL
             AND NOT EXISTS (
               SELECT 1 FROM raid_group_members AS member
               WHERE member.request_id = request.id AND member.state = 0
             )`,
        )
        .bind(timestamp, timestamp, platform, input.sourceDeliveryId),
    );
    const requestFields = `${requestProjection()}, created_at AS createdAt, source_platform AS sourcePlatform,
      source_delivery_id AS sourceDeliveryId${
        platform === 1
          ? `,
      EXISTS(SELECT 1 FROM user_mappings WHERE twitch_user_id=help_requests.twitch_user_id
        AND twitch_link_verified_at IS NOT NULL) AS linked`
          : ""
      }`;
    const deliverySelectedIndex = statements.length;
    statements.push(
      this.database
        .prepare(
          `SELECT ${requestFields}
           FROM help_requests
           WHERE source_platform = ? AND source_delivery_id = ?`,
        )
        .bind(platform, input.sourceDeliveryId),
    );
    const existingFields =
      platform === 1
        ? requestFields
        : `${requestFields},
      CASE WHEN board_visible IS NULL THEN EXISTS (
        SELECT 1 FROM raid_group_members m JOIN raid_groups g ON g.id=m.group_id
        WHERE m.request_id=help_requests.id AND m.state=0 AND g.state=0
          AND g.staff_message_id IS NULL AND (g.automatic_fill=0 OR g.leader_discord_user_id IS NOT NULL)
      ) END AS protectedPlan`;
    const stableSelectedIndex = statements.length;
    statements.push(
      this.database
        .prepare(
          `SELECT ${existingFields}
           FROM help_requests
           WHERE twitch_user_id = coalesce(?, (
                   SELECT twitch_user_id FROM user_mappings WHERE twitch_login = ?
                 ))
             AND game_mode = ? AND map_id = ? AND state IN (0, 1)
             AND NOT (source_platform = ? AND source_delivery_id = ?)
           ORDER BY id LIMIT 1`,
        )
        .bind(
          input.twitchUserId ?? null,
          twitchLogin,
          gameModeCode(input.gameMode),
          input.mapId,
          platform,
          input.sourceDeliveryId,
        ),
    );
    const loginSelectedIndex = statements.length;
    statements.push(
      this.database
        .prepare(
          `SELECT ${existingFields}
           FROM help_requests
           WHERE twitch_login = ? AND game_mode = ? AND map_id = ? AND state IN (0, 1)
             AND NOT (source_platform = ? AND source_delivery_id = ?)
           ORDER BY id LIMIT 1`,
        )
        .bind(
          twitchLogin,
          gameModeCode(input.gameMode),
          input.mapId,
          platform,
          input.sourceDeliveryId,
        ),
    );
    const results = await this.database.batch(statements).catch(rethrowDiscordAttachmentConflict);
    const request = (results[deliverySelectedIndex]?.results[0] ??
      results[stableSelectedIndex]?.results[0] ??
      results[loginSelectedIndex]?.results[0]) as SelectedRequestRow | undefined;
    if (request === undefined) throw new RepositoryInvariantError("request was not stored");
    const inserted = (results[requestInsertIndex]?.results.length ?? 0) > 0;
    const queueChanged = (results[membershipInsertIndex]?.results.length ?? 0) > 0;
    const record = {
      id: request.id,
      reference: request.reference,
      queueSequence: request.queueSequence,
      ...(platform === 1 && !request.linked ? { needsDiscordLink: true } : {}),
      state: request.state,
    };
    if (inserted) return { outcome: "created", queueChanged: true, request: record };
    if (
      request.sourcePlatform === platform &&
      request.sourceDeliveryId === input.sourceDeliveryId
    ) {
      return { outcome: "duplicate_delivery", queueChanged, request: record };
    }
    return {
      outcome: "already_active",
      queueChanged: false,
      request: record,
      createdAt: request.createdAt,
      protectedPlan: request.protectedPlan === 1,
    };
  }

  async getQueueFacts(caller: QueueCaller): Promise<QueueFacts> {
    const { results: bookings } = await this.database
      .prepare(`
      SELECT r.id AS requestId,r.map_id AS mapId, r.taken_by_discord_user_id AS leaderDiscordUserId,
        CASE WHEN r.taken_by_discord_user_id IS NOT NULL THEN (SELECT twitch_login FROM user_mappings WHERE discord_user_id=r.taken_by_discord_user_id AND twitch_link_verified_at IS NOT NULL) END AS leaderLogin,
        CASE r.game_mode WHEN 0 THEN 'pvp-seasonal' WHEN 1 THEN 'pvp' ELSE 'pve' END AS gameMode,
        g.id AS groupId,g.service_lane AS serviceLane,g.service_key AS serviceKey,
        (SELECT count(*) FROM raid_group_members earlier WHERE earlier.group_id=g.id
          AND earlier.state=0 AND earlier.position<m.position) AS membersAhead
      FROM help_requests r LEFT JOIN raid_group_members m ON m.request_id=r.id AND m.state=0
      LEFT JOIN raid_groups g ON g.id=m.group_id AND g.state IN (0,1)
      WHERE r.id IN (SELECT request_id FROM open_request_sources WHERE platform=? AND user_id=?)
      ORDER BY r.taken_by_discord_user_id IS NULL,g.id IS NULL,g.service_lane,g.service_key,g.id,m.position LIMIT 39`)
      .bind(PLATFORM[caller.platform], caller.userId)
      .all<QueueSelectionRow>();
    const selected = bookings.shift();
    if (!selected) return {};
    const common = {
      gameMode: selected.gameMode,
      mapName: resolveTarkovMap(selected.mapId)?.name ?? selected.mapId,
      otherActiveModeMapNames: bookings
        .toSorted((a, b) => a.requestId - b.requestId)
        .map(
          (row) =>
            `${gameModeLabel(row.gameMode)} · ${resolveTarkovMap(row.mapId)?.name ?? row.mapId}`,
        ),
    };
    if (selected.leaderDiscordUserId !== null)
      return {
        caller: {
          ...common,
          leaderDiscordUserId: selected.leaderDiscordUserId,
          ...(selected.leaderLogin ? { leaderLogin: selected.leaderLogin } : {}),
        },
      };
    if (selected.groupId === null) return {};
    const prefix = "(service_lane, service_key, id) < (?, ?, ?)";
    const results = await this.database.batch([
      this.database
        .prepare(`SELECT coalesce(sum(current_member_count), 0) AS count FROM (
        SELECT current_member_count FROM raid_groups
        WHERE state IN (0, 1) AND game_mode = ? AND current_member_count > 0 AND ${prefix}
        ORDER BY service_lane, service_key, id LIMIT ?
      )`)
        .bind(
          gameModeCode(selected.gameMode),
          selected.serviceLane,
          selected.serviceKey,
          selected.groupId,
          QUEUE_REQUEST_EXACT_LIMIT + 1,
        ),
      this.database
        .prepare(`SELECT count(*) AS count FROM (
        SELECT id FROM raid_groups WHERE state IN (0, 1) AND ${prefix}
        ORDER BY service_lane, service_key, id LIMIT ?
      )`)
        .bind(
          selected.serviceLane,
          selected.serviceKey,
          selected.groupId,
          QUEUE_RAID_EXACT_LIMIT + 1,
        ),
    ]);
    const requestCount =
      Number((results[0]?.results[0] as { count: number } | undefined)?.count ?? 0) +
      selected.membersAhead;
    const raidCount = Number((results[1]?.results[0] as { count: number } | undefined)?.count ?? 0);
    return {
      caller: {
        ...common,
        queuePosition:
          requestCount > QUEUE_REQUEST_EXACT_LIMIT
            ? { kind: "more_than", requestsAhead: QUEUE_REQUEST_EXACT_LIMIT }
            : { kind: "exact", ordinal: requestCount + 1 },
        raidsAhead:
          raidCount > QUEUE_RAID_EXACT_LIMIT
            ? { kind: "more_than", count: QUEUE_RAID_EXACT_LIMIT }
            : { kind: "exact", count: raidCount },
      },
    };
  }

  private requesterCapacity(mapId: string, recipientLimit: number): number {
    const map = resolveTarkovMap(mapId);
    if (map === undefined) throw new RepositoryInvariantError("a request uses an unsupported map");
    return Math.min(recipientLimit, map.sherpaPartyCapacity - 1);
  }

  async repairLegacyUnassignedRequests(input: {
    recipientLimit: number;
    changedAt: Date;
  }): Promise<{ hasMore: boolean; repaired: number }> {
    let repaired = 0;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const remainingBudget = MATERIALIZATION_BATCH_SIZE - repaired;
      if (remainingBudget === 0) break;
      // Concurrent Worker invocations can win a planned assignment. Re-read D1 before retrying.
      // oxlint-disable-next-line no-await-in-loop
      const result = await this.repairLegacyUnassignedRequestsPass(input, remainingBudget);
      repaired += result.materialized;
      if (!result.shouldRetry) break;
    }
    const remaining = await this.database
      .prepare(`SELECT EXISTS(SELECT 1 FROM help_requests WHERE state = 0) AS present`)
      .first<{ present: number }>();
    return { repaired, hasMore: Number(remaining?.present ?? 0) === 1 };
  }

  private async repairLegacyUnassignedRequestsPass(
    input: { recipientLimit: number; changedAt: Date },
    batchLimit: number,
  ): Promise<{ materialized: number; shouldRetry: boolean }> {
    const fifo = await this.database
      .prepare(`SELECT id AS requestId, game_mode AS gameMode, map_id AS mapId
      FROM help_requests WHERE state = 0 ORDER BY id LIMIT ?`)
      .bind(batchLimit)
      .all<WaitingRow>();
    const waiting = fifo.results;
    if (waiting.length === 0) return { materialized: 0, shouldRetry: false };
    const counts = new Map<string, { gameMode: number; mapId: string; requestCount: number }>();
    for (const row of waiting) {
      const key = materializationBucketKey(row);
      const bucket = counts.get(key);
      if (bucket === undefined)
        counts.set(key, { gameMode: row.gameMode, mapId: row.mapId, requestCount: 1 });
      else bucket.requestCount += 1;
    }
    const demand = [...counts.values()];
    const chunks: (typeof demand)[] = [];
    for (let i = 0; i < demand.length; i += 4) chunks.push(demand.slice(i, i + 4));
    const [existingResults, maximum] = await Promise.all([
      this.database.batch<OpenGroupRow>(
        chunks.map((chunk) =>
          this.database
            .prepare(
              `/* d1:assignment.legacy_candidates */ ${chunk
                .map(
                  (bucket) => `SELECT * FROM (
          SELECT id AS groupId, game_mode AS gameMode, map_id AS mapId, sort_key AS sortKey,
            requester_capacity AS requesterCapacity, current_member_count AS memberCount
          FROM raid_groups INDEXED BY raid_groups_compatible_mode_idx
          WHERE game_mode = ${bucket.gameMode} AND map_id = ? AND state = 0 AND automatic_fill = 1
            AND current_member_count < requester_capacity
          ORDER BY sort_key LIMIT ${bucket.requestCount}
        )`,
                )
                .join(" UNION ALL ")}`,
            )
            .bind(...chunk.map((bucket) => bucket.mapId)),
        ),
      ),
      this.database
        .prepare(
          "SELECT coalesce(max(sort_key), 0) AS maximum FROM raid_groups WHERE state IN (0, 1)",
        )
        .first<{ maximum: number }>(),
    ]);
    const { newGroups, assignments } = planMaterialization(
      waiting,
      existingResults.flatMap((result) => result.results),
      maximum?.maximum ?? 0,
      (mapId) => this.requesterCapacity(mapId, input.recipientLimit),
      crypto.randomUUID(),
    );
    const timestamp = epoch(input.changedAt);
    const newGroupJson = JSON.stringify(newGroups);
    const statements = [
      this.database
        .prepare(`/* d1:assignment.legacy_group_insert */
        INSERT OR IGNORE INTO raid_groups
          (game_mode, sort_key, map_id, requester_capacity, last_action_key, automatic_fill, created_at, updated_at)
        SELECT json_extract(value, '$.gameMode'), json_extract(value, '$.sortKey'), json_extract(value, '$.mapId'),
          json_extract(value, '$.capacity'), json_extract(value, '$.actionKey'), 0, ?, ?
        FROM json_each(?) AS item JOIN help_requests AS request
          ON request.id = json_extract(item.value, '$.anchorRequestId') AND request.state = 0`)
        .bind(timestamp, timestamp, newGroupJson),
      this.database
        .prepare(`/* d1:assignment.legacy_membership_insert */
        WITH resolved AS MATERIALIZED (
          SELECT request.id AS request_id, coalesce(json_extract(item.value, '$.groupId'), raid.id) AS group_id,
            cast(json_extract(item.value, '$.positionOffset') AS INTEGER) AS position_offset
          FROM json_each(?) AS item
          JOIN help_requests AS request ON request.id = json_extract(item.value, '$.requestId') AND request.state = 0
          LEFT JOIN raid_groups AS raid ON raid.last_action_key = json_extract(item.value, '$.actionKey')
        ), destination AS MATERIALIZED (
          SELECT raid.id, raid.current_member_count, raid.requester_capacity,
            (SELECT coalesce(max(member.position), 0) FROM raid_group_members AS member
             WHERE member.group_id = raid.id AND member.state = 0) AS maximum_position
          FROM raid_groups AS raid JOIN (SELECT DISTINCT group_id FROM resolved) AS selected ON selected.group_id = raid.id
          WHERE raid.state = 0 AND (raid.automatic_fill = 1 OR raid.last_action_key IN (
            SELECT json_extract(value, '$.actionKey') FROM json_each(?)
          ))
        )
        INSERT OR IGNORE INTO raid_group_members (group_id, request_id, position, created_at, updated_at)
        SELECT resolved.group_id, resolved.request_id, destination.maximum_position + resolved.position_offset, ?, ?
        FROM resolved JOIN destination ON destination.id = resolved.group_id
        WHERE resolved.position_offset BETWEEN 1 AND destination.requester_capacity - destination.current_member_count
        RETURNING request_id`)
        .bind(JSON.stringify(assignments), newGroupJson, timestamp, timestamp),
      this.boardDirtyStatement(timestamp, true),
    ];
    if (newGroups.length > 0) {
      // Enable new groups once after bulk filling, instead of rewriting fill/source indexes for every member.
      // The unique pass key protects groups created or reviewed by a competing recovery invocation.
      statements.push(
        this.database
          .prepare(`/* d1:assignment.legacy_activate_groups */
        UPDATE raid_groups SET automatic_fill = 1 WHERE state = 0 AND automatic_fill = 0
          AND current_member_count > 0 AND last_action_key IN (
            SELECT json_extract(value, '$.actionKey') FROM json_each(?)
          )`)
          .bind(newGroupJson),
      );
    }
    const results = await this.database.batch(statements);
    const materialized = results[1]?.results.length ?? 0;
    return { materialized, shouldRetry: materialized < assignments.length };
  }

  async getBoardSnapshot(_now?: Date): Promise<StaffBoardSnapshot> {
    const [stateResult, candidateResult] = await this.database.batch<
      CommunityStateRow | QueueRaidOrderRow
    >([
      this.database.prepare(`SELECT staff_board_message_id AS staffBoardMessageId, raid_count AS raidCount,
        board_dirty_version AS boardDirtyVersion, board_page_number AS boardPageNumber,
        board_page_direction AS boardPageDirection FROM community_state WHERE community_id = 'butcoffee'`),
      this.database.prepare(boundedBoardRaidSql()),
    ]);
    const state = stateResult?.results[0] as CommunityStateRow | undefined;
    const candidates = candidateResult?.results as QueueRaidOrderRow[];
    const hasMore = candidates.length > BOARD_PAGE_SIZE;
    const visible = candidates.slice(0, BOARD_PAGE_SIZE);
    if (state?.boardPageDirection === -1) visible.reverse();
    const ids = visible.map((row) => row.groupId);
    const details =
      ids.length === 0
        ? []
        : (
            await this.database
              .prepare(raidSelectSql(`WHERE raid.id IN (${ids.map(() => "?").join(", ")})`, 0))
              .bind(...ids)
              .all<RaidRow>()
          ).results;
    const byId = new Map(mapRaidRows(details).map((raid) => [raid.id, raid]));
    const raids = visible.flatMap((row) => {
      const raid = byId.get(row.groupId);
      return raid === undefined ? [] : [raid];
    });
    const pageNumber = raids.length === 0 ? 1 : (state?.boardPageNumber ?? 1);
    const first = raids[0];
    const last = raids.at(-1);
    const boundary = (raid: StaffBoardRaid) => ({
      lane: raid.serviceLane,
      key: raid.serviceKey,
      id: raid.id,
    });
    const next = state?.boardPageDirection === -1 || hasMore;
    const fallback =
      state === undefined
        ? await this.database
            .prepare("SELECT count(*) AS count FROM raid_groups WHERE state IN (0, 1)")
            .first<{ count: number }>()
        : undefined;
    return {
      boardVersion: state?.boardDirtyVersion ?? 0,
      raidCount: Number(state?.raidCount ?? fallback?.count ?? 0),
      pageNumber,
      ...(state?.staffBoardMessageId == null
        ? {}
        : { canonicalMessageId: state.staffBoardMessageId }),
      ...(pageNumber > 1 && first !== undefined
        ? {
            previousPage: {
              direction: "previous" as const,
              boundary: boundary(first),
              pageNumber: pageNumber - 1,
            },
          }
        : {}),
      ...(next && last !== undefined
        ? {
            nextPage: {
              direction: "next" as const,
              boundary: boundary(last),
              pageNumber: pageNumber + 1,
            },
          }
        : {}),
      raids,
    };
  }

  async navigateBoard(input: {
    target: BoardPageTarget;
    expectedVersion: number;
    expectedMessageId: string;
    changedAt: Date;
  }): Promise<boolean> {
    const { target } = input;
    const direction = target.direction === "next" ? 1 : -1;
    const result = await this.database
      .prepare(`UPDATE community_state SET
      board_page_number = ?, board_page_direction = ?, board_page_lane = ?, board_page_key = ?, board_page_id = ?,
      board_dirty_version = board_dirty_version + 1, updated_at = ?
      WHERE community_id = 'butcoffee' AND board_dirty_version = ? AND staff_board_message_id = ?
        AND board_page_number = ? AND EXISTS (
          SELECT 1 FROM raid_groups WHERE id = ? AND state IN (0, 1) AND service_lane = ? AND service_key = ?
        )`)
      .bind(
        target.pageNumber,
        direction,
        target.boundary.lane,
        target.boundary.key,
        target.boundary.id,
        epoch(input.changedAt),
        input.expectedVersion,
        input.expectedMessageId,
        target.pageNumber - direction,
        target.boundary.id,
        target.boundary.lane,
        target.boundary.key,
      )
      .run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async changeRaidPlacement(input: {
    groupId: number;
    remove: boolean;
    expectedVersion: number;
    expectedMessageId: string;
    actionKey: string;
    changedAt: Date;
  }): Promise<boolean> {
    const first =
      "id <> coalesce((SELECT id FROM raid_groups WHERE state IN (0, 1) AND service_lane = 1 ORDER BY service_key, id LIMIT 1), 0)";
    const results = await this.database.batch([
      this.database
        .prepare(`UPDATE raid_groups SET
        manual_order = ${input.remove ? "0" : "(SELECT board_dirty_version + 1 FROM community_state WHERE community_id = 'butcoffee')"},
        last_action_key = ?, updated_at = ?
        WHERE id = ? AND state = 0 AND ${input.remove ? "manual_order > 0" : first}
          AND EXISTS (SELECT 1 FROM community_state WHERE community_id = 'butcoffee'
            AND board_dirty_version = ? AND staff_board_message_id = ?)`)
        .bind(
          input.actionKey,
          epoch(input.changedAt),
          input.groupId,
          input.expectedVersion,
          input.expectedMessageId,
        ),
      this.boardDirtyStatement(epoch(input.changedAt), true),
    ]);
    return Number(results[0]?.meta.changes ?? 0) === 1;
  }

  async getRaid(groupId: number): Promise<StaffBoardRaid | undefined> {
    const state = await this.database
      .prepare(`SELECT state, outcome FROM raid_groups WHERE id = ?`)
      .bind(groupId)
      .first<{ state: number; outcome: number | null }>();
    if (state === null) return undefined;
    let memberState = -1;
    if (state.state === 0 || state.state === 1) memberState = 0;
    else if (state.outcome === 0) memberState = 1;
    const rows = await this.database
      .prepare(raidSelectSql("WHERE raid.id = ?", memberState))
      .bind(groupId)
      .all<RaidRow>();
    return mapRaidRows(rows.results)[0];
  }

  async setCanonicalBoardMessage(input: {
    messageId: string;
    renderedVersion: number;
    changedAt: Date;
  }): Promise<void> {
    const timestamp = epoch(input.changedAt);
    await this.database
      .prepare(
        `INSERT INTO community_state
           (community_id, staff_board_message_id, board_rendered_version, created_at, updated_at)
       VALUES ('butcoffee', ?, ?, ?, ?)
       ON CONFLICT(community_id) DO UPDATE SET
         staff_board_message_id = excluded.staff_board_message_id,
         board_rendered_version = max(community_state.board_rendered_version, ?),
         updated_at = excluded.updated_at`,
      )
      .bind(input.messageId, input.renderedVersion, timestamp, timestamp, input.renderedVersion)
      .run();
  }

  private async cancelRequest(input: AssignmentChange) {
    const { actor, requestId, revision, now, action } = input;
    if (action !== "remove" && action !== "withdraw" && action !== "cancel") return false;
    if (action === "remove" && (!input.streamer || input.mode === undefined)) return false;
    const permission = {
      withdraw:
        "id IN (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=?4)",
      cancel: "taken_by_discord_user_id IS NOT NULL AND (taken_by_discord_user_id=?4 OR ?5)",
      remove: `game_mode=?4 AND protected IS NULL AND taken_by_discord_user_id IS NULL
          AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)`,
    }[action];
    const change = this.database
      .prepare(`UPDATE help_requests SET state=3,board_visible=NULL,taken_by_discord_user_id=NULL,
        action_revision=coalesce(action_revision,0)+1,updated_at=?1
        WHERE id=?2 AND state IN (0,1) AND coalesce(action_revision,0)=?3 AND ${permission}`)
      .bind(
        now,
        requestId,
        revision,
        action === "remove" ? input.mode : actor,
        ...(action === "cancel" ? [Number(input.streamer)] : []),
      );
    const statements = [change, this.boardDirtyStatement(now, true)];
    if (action === "withdraw") {
      // The guarded board update changes one row only after a successful withdrawal.
      // Observe the confirmation only if the requester still has another open booking.
      statements.push(
        this.database
          .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at)
          SELECT 0,?1,?2 WHERE changes()=1 AND EXISTS(
            SELECT 1 FROM open_request_sources WHERE platform=0 AND user_id=?1)
          ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at,expiry_processed=NULL
          WHERE last_active_at<excluded.last_active_at`)
          .bind(actor, now),
      );
    }
    const [result] = await this.database.batch(statements);
    return Number(result?.meta.changes) > 0;
  }
  async changeAssignment(input: AssignmentChange): Promise<boolean | "at_capacity"> {
    const { actor, requestId, revision, now } = input;
    if (input.action === "withdraw" || input.action === "cancel" || input.action === "remove")
      return this.cancelRequest(input);
    if (input.action === "release") return this.releaseRequest(input);
    if (input.action === "complete") {
      const result = await this.database
        .prepare(`UPDATE help_requests SET state=2,board_visible=NULL,
        action_revision=coalesce(action_revision,0)+1,updated_at=?
        WHERE id=? AND state=1 AND action_revision=? AND taken_by_discord_user_id IS NOT NULL
          AND (taken_by_discord_user_id=? OR ?)`)
        .bind(now, requestId, revision, actor, Number(input.streamer))
        .run();
      return result.meta.changes > 0;
    }
    const change = this.database
      .prepare(`UPDATE help_requests SET taken_by_discord_user_id=?,protected=1,
      action_revision=coalesce(action_revision,0)+1, board_visible=1,state=1,updated_at=?
      WHERE id=? AND state IN (0,1) AND coalesce(action_revision,0)=?
        AND EXISTS(SELECT 1 FROM open_request_sources WHERE request_id=help_requests.id AND (platform=0 OR ?))
        AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)`)
      .bind(actor, now, requestId, revision, Number(input.streamer));
    try {
      const [result] = await this.database.batch([change, this.boardDirtyStatement(now, true)]);
      return Number(result?.meta.changes) > 0;
    } catch (error) {
      if (error instanceof Error && error.message.includes("sherpa at capacity"))
        return "at_capacity";
      throw error;
    }
  }

  private async releaseRequest(input: AssignmentChange) {
    const { actor, requestId, revision, now } = input;
    if (!input.mapId) return false;
    const release = this.database
      .prepare(`UPDATE help_requests SET taken_by_discord_user_id=NULL,protected=NULL,
        action_revision=coalesce(action_revision,0)+1,updated_at=?,
        board_visible=(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
          WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL AND a.last_active_at>? LIMIT 1)
        WHERE id=? AND state=1 AND coalesce(action_revision,0)=?
          AND taken_by_discord_user_id IS NOT NULL AND (taken_by_discord_user_id=? OR ?)`)
      .bind(now, now - ACTIVITY_WINDOW_MS, requestId, revision, actor, Number(input.streamer));
    try {
      await this.database.batch([
        release,
        this.database.prepare(
          "SELECT json(CASE WHEN changes()=1 THEN 'true' ELSE 'stale assignment' END)",
        ),
        ...this.regroup(requestId, this.requesterCapacity(input.mapId, input.recipientLimit), now),
        this.boardDirtyStatement(now),
      ]);
      return true;
    } catch (error) {
      if (error instanceof Error && error.message.includes("malformed JSON")) return false;
      throw error;
    }
  }

  private regroup(requestId: number, recipientLimit: number, now: number) {
    const compatible = `g.game_mode=r.game_mode AND g.map_id=r.map_id AND g.state=0
      AND g.automatic_fill=1 AND g.current_member_count<g.requester_capacity`;
    return [
      this.database
        .prepare(`INSERT INTO raid_groups
        (game_mode,sort_key,map_id,requester_capacity,created_at,updated_at)
        SELECT game_mode,coalesce((SELECT max(sort_key) FROM raid_groups WHERE state IN (0,1)),0)+?,
          map_id,?,?,?
        FROM help_requests r WHERE r.id=? AND NOT EXISTS(SELECT 1 FROM raid_groups g WHERE ${compatible})`)
        .bind(SORT_STEP, recipientLimit, now, now, requestId),
      this.database
        .prepare(`INSERT INTO raid_group_members(group_id,request_id,position,created_at,updated_at)
        SELECT g.id,r.id,(SELECT coalesce(max(position),0)+1 FROM raid_group_members WHERE group_id=g.id AND state=0),?,?
        FROM help_requests r JOIN raid_groups g ON ${compatible} WHERE r.id=? ORDER BY g.sort_key LIMIT 1`)
        .bind(now, now, requestId),
      this.database.prepare(
        "SELECT json(CASE WHEN changes()=1 THEN 'true' ELSE 'regroup failed' END)",
      ),
    ];
  }

  async reviewRaid(input: { groupId: number; changedAt: Date }): Promise<StaffBoardRaid> {
    const timestamp = epoch(input.changedAt);
    const busy = await this.database
      .prepare(`SELECT m.request_id AS id,g.current_member_count AS count,g.requester_capacity AS capacity
      FROM (SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL LIMIT 1) busy
      CROSS JOIN raid_group_members m CROSS JOIN raid_groups g ON g.id=m.group_id
      WHERE m.group_id=? AND m.state=0 AND g.state=0
      AND EXISTS(SELECT 1 FROM individually_busy WHERE request_id=m.request_id)`)
      .bind(input.groupId)
      .all<{ id: number; count: number; capacity: number }>();
    if (busy.results.length === busy.results[0]?.count)
      throw new RepositoryInvariantError("All requesters already have a sherpa.");
    const detach = busy.results.flatMap(({ id }) => [
      this.database
        .prepare(`UPDATE raid_group_members SET state=2,updated_at=?
        WHERE group_id=? AND state=0 AND request_id=? AND EXISTS(SELECT 1 FROM individually_busy WHERE request_id=?)
        AND EXISTS(SELECT 1 FROM raid_groups WHERE id=? AND automatic_fill=1 AND state=0 AND current_member_count>1)`)
        .bind(timestamp, input.groupId, id, id, input.groupId),
      this.database.prepare(
        "SELECT json(CASE WHEN changes()=1 THEN 'true' ELSE 'stale review' END)",
      ),
    ]);
    const results = await this.database
      .batch([
        ...detach,
        this.database
          .prepare(
            `UPDATE raid_groups SET automatic_fill = 0, updated_at = ?
           WHERE id = ? AND state = 0 AND current_member_count > 0`,
          )
          .bind(timestamp, input.groupId),
        ...busy.results.flatMap(({ id, capacity }) => this.regroup(id, capacity, timestamp)),
        this.boardDirtyStatement(timestamp),
      ])
      .catch((error) => {
        if (error instanceof Error && error.message.includes("requester taken"))
          throw new RepositoryInvariantError("A requester already has a sherpa. Review again.");
        return rethrowStaleRaidTransition(error);
      });
    const result = results[detach.length];
    if (Number(result?.meta.changes ?? 0) === 0) {
      throw new RepositoryInvariantError("That raid is no longer available to review.");
    }
    const raid = await this.openRaid(input.groupId);
    if (raid === undefined) throw new RepositoryInvariantError("The reviewed raid was not found.");
    return raid;
  }

  private async openRaid(id: number) {
    const { results } = await this.database
      .prepare(raidSelectSql("WHERE raid.id=? AND raid.state IN (0,1)", 0))
      .bind(id)
      .all<RaidRow>();
    return mapRaidRows(results)[0];
  }

  async getPullRequesterCandidates(
    destinationGroupId: number,
    options: { requireStaffMessage?: boolean; sourceGroupId?: number } = {},
  ): Promise<PullRequesterCandidates | undefined> {
    const selected = await this.database
      .prepare(
        pullSourceIdSql(
          options.requireStaffMessage ?? true,
          options.sourceGroupId !== undefined,
          true,
        ),
      )
      .bind(
        destinationGroupId,
        ...(options.sourceGroupId === undefined ? [] : [options.sourceGroupId]),
      )
      .first<PullSourceRow>();
    if (selected === null) return undefined;
    const source = await this.openRaid(selected.groupId);
    if (source === undefined || source.members.length === 0) return undefined;
    return { source: pullSourceWithNavigation(source, selected) };
  }

  async getPullRequesterCandidatesForRaids(
    destinationGroupIds: readonly number[],
  ): Promise<ReadonlyMap<number, PullRequesterSource>> {
    if (destinationGroupIds.length === 0) return new Map();
    const selected = await this.database.batch<PullSourceRow>(
      destinationGroupIds.map((groupId) =>
        this.database.prepare(pullSourceIdSql(false, false, true)).bind(groupId),
      ),
    );
    const pairs = destinationGroupIds.flatMap((destinationGroupId, index) => {
      const row = selected[index]?.results[0];
      return row === undefined ? [] : [{ destinationGroupId, sourceGroupId: row.groupId, row }];
    });
    const sourceIds = [...new Set(pairs.map((pair) => pair.sourceGroupId))];
    if (sourceIds.length === 0) return new Map();
    const rows = await this.database
      .prepare(raidSelectSql(`WHERE raid.id IN (${sourceIds.map(() => "?").join(", ")})`, 0))
      .bind(...sourceIds)
      .all<RaidRow>();
    const sources = new Map(mapRaidRows(rows.results).map((raid) => [raid.id, raid]));
    return new Map(
      pairs.flatMap((pair) => {
        const source = sources.get(pair.sourceGroupId);
        return source === undefined
          ? []
          : [[pair.destinationGroupId, pullSourceWithNavigation(source, pair.row)] as const];
      }),
    );
  }

  private async pullBoundary(
    destination: StaffBoardRaid,
    sourceSortKey: number,
  ): Promise<PullBoundaryRow | null> {
    return this.database
      .prepare(
        `SELECT id AS groupId,
                CASE state WHEN 0 THEN 'planned' ELSE 'active' END AS state,
                automatic_fill AS automaticFill,
                current_member_count AS currentMemberCount,
                requester_capacity AS requesterCapacity,
                leader_discord_user_id AS leaderDiscordUserId,
                staff_message_id AS staffMessageId
         FROM raid_groups
         WHERE game_mode = ? AND map_id = ?
           AND state IN (0, 1) AND sort_key > ?
         ORDER BY sort_key LIMIT 1`,
      )
      .bind(gameModeCode(destination.gameMode), destination.mapId, sourceSortKey)
      .first<PullBoundaryRow>();
  }

  private async planPullRequester(input: PullRequesterInput): Promise<PullRequesterPlan> {
    // The destination is already authorized. Only current member IDs and the
    // source order are needed for the plan. The transaction rechecks both.
    const [destination, members] = await Promise.all([
      input.authorizedDestination ?? this.getRaid(input.destinationGroupId),
      this.database
        .prepare(`SELECT g.game_mode,g.map_id,g.sort_key,m.request_id
        FROM raid_groups g JOIN raid_group_members m ON m.group_id=g.id AND m.state=0
        WHERE g.id=? AND g.state=0 AND g.staff_message_id IS NULL
          AND (g.automatic_fill=1 OR g.leader_discord_user_id IS NOT NULL)
        ORDER BY m.position`)
        .bind(input.sourceGroupId)
        .all<{ game_mode: number; map_id: string; sort_key: number; request_id: number }>(),
    ]);
    const source = members.results[0];
    if (
      destination?.id !== input.destinationGroupId ||
      !["planned", "active"].includes(destination.state) ||
      destination.automaticFill ||
      destination.staffMessageId === undefined ||
      destination.members.length >= destination.requesterCapacity ||
      !source ||
      input.sourceGroupId === destination.id ||
      source.map_id !== destination.mapId ||
      source.game_mode !== gameModeCode(destination.gameMode)
    ) {
      throw new RepositoryInvariantError(
        "That pull selection is out of date. Review the raid again.",
      );
    }
    const ids = members.results.map((row) => row.request_id);
    if (!ids.includes(input.requestId)) {
      throw new RepositoryInvariantError("That requester is no longer available to pull.");
    }
    const remainder = ids.filter((id) => id !== input.requestId);
    const remainderJson = JSON.stringify(remainder);
    const boundary =
      remainder.length === 0 ? null : await this.pullBoundary(destination, source.sort_key);
    const canPush =
      boundary !== null &&
      boundary.state === "planned" &&
      boundary.automaticFill === 1 &&
      boundary.leaderDiscordUserId === null &&
      boundary.staffMessageId === null &&
      boundary.currentMemberCount + remainder.length <= boundary.requesterCapacity;
    let sourceDisposition: PullRequesterResult["sourceDisposition"] = "retained";
    if (remainder.length === 0) {
      sourceDisposition = "closed";
    } else if (canPush) {
      sourceDisposition = "pushed";
    }
    return {
      destination,
      sourceSortKey: source.sort_key,
      remainder,
      remainderJson,
      boundary,
      canPush,
      sourceDisposition,
      timestamp: epoch(input.changedAt),
    };
  }

  private pullPushStatements(
    input: PullRequesterInput,
    plan: PullRequesterPlan,
  ): D1PreparedStatement[] {
    if (!plan.canPush || plan.boundary === null) return [];
    return [
      this.database
        .prepare(
          `UPDATE raid_group_members SET state = 2, updated_at = ?
           WHERE group_id = ? AND state = 0
             AND request_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(plan.timestamp, input.sourceGroupId, plan.remainderJson),
      this.database
        .prepare(
          `INSERT INTO raid_group_members
             (group_id, request_id, position, created_at, updated_at)
           SELECT
             CASE WHEN
               target.id = (
                 SELECT id FROM raid_groups
                 WHERE game_mode = ? AND map_id = ?
                   AND state IN (0, 1) AND sort_key > ?
                 ORDER BY sort_key LIMIT 1
               )
               AND target.state = 0 AND target.automatic_fill = 1
               AND target.leader_discord_user_id IS NULL
               AND target.staff_message_id IS NULL
               AND target.current_member_count + json_array_length(?) <= target.requester_capacity
               AND NOT EXISTS (
                 SELECT 1 FROM json_each(?) AS expected
                 WHERE NOT EXISTS (
                   SELECT 1 FROM raid_group_members AS removed
                   WHERE removed.group_id = ? AND removed.request_id = expected.value
                     AND removed.state = 2 AND removed.updated_at = ?
                 )
               )
             THEN target.id ELSE NULL END,
             item.value,
             (SELECT coalesce(max(position), 0) FROM raid_group_members
              WHERE group_id = target.id AND state = 0) + CAST(item.key AS INTEGER) + 1,
             ?, ?
           FROM json_each(?) AS item
           JOIN raid_groups AS target ON target.id = ?`,
        )
        .bind(
          gameModeCode(plan.destination.gameMode),
          plan.destination.mapId,
          plan.sourceSortKey,
          plan.remainderJson,
          plan.remainderJson,
          input.sourceGroupId,
          plan.timestamp,
          plan.timestamp,
          plan.timestamp,
          plan.remainderJson,
          plan.boundary.groupId,
        ),
    ];
  }

  private pullSourceStatement(
    input: PullRequesterInput,
    plan: PullRequesterPlan,
  ): D1PreparedStatement {
    if (plan.sourceDisposition !== "retained") {
      return this.database
        .prepare(
          `UPDATE raid_groups SET state = 3, outcome = 1, staff_message_id = NULL,
                  last_action_key = ?, completed_at = ?, updated_at = ?
           WHERE id = ? AND state = 0 AND staff_message_id IS NULL
             AND (automatic_fill = 1 OR leader_discord_user_id IS NOT NULL)
             AND current_member_count = 0`,
        )
        .bind(input.actionKey, plan.timestamp, plan.timestamp, input.sourceGroupId);
    }
    return this.database
      .prepare(
        `UPDATE raid_groups SET last_action_key = ?, updated_at = ?
         WHERE id = ? AND state = 0 AND staff_message_id IS NULL
           AND (automatic_fill = 1 OR leader_discord_user_id IS NOT NULL)
           AND current_member_count = ?`,
      )
      .bind(input.actionKey, plan.timestamp, input.sourceGroupId, plan.remainder.length);
  }

  private pullDestinationMembershipStatement(
    input: PullRequesterInput,
    plan: PullRequesterPlan,
  ): D1PreparedStatement {
    let sourceStateAssertion = `source.state = 3 AND source.outcome = 1
                                AND source.current_member_count = 0`;
    let sourceStateBindings: unknown[] = [];
    if (plan.sourceDisposition === "retained") {
      sourceStateAssertion = `source.state = 0
                              AND (source.automatic_fill = 1 OR source.leader_discord_user_id IS NOT NULL)
                              AND source.staff_message_id IS NULL
                              AND source.current_member_count = ?
                              AND (SELECT count(*) FROM raid_group_members AS current
                                   JOIN json_each(?) AS expected
                                     ON expected.value = current.request_id
                                   WHERE current.group_id = source.id AND current.state = 0)
                                  = json_array_length(?)`;
      sourceStateBindings = [plan.remainder.length, plan.remainderJson, plan.remainderJson];
    }

    let pushAssertion = "";
    let pushBindings: unknown[] = [];
    if (plan.sourceDisposition === "pushed" && plan.boundary !== null) {
      pushAssertion = `AND (SELECT count(*) FROM raid_group_members AS pushed
                            JOIN json_each(?) AS expected
                              ON expected.value = pushed.request_id
                            WHERE pushed.group_id = ? AND pushed.state = 0)
                           = json_array_length(?)`;
      pushBindings = [plan.remainderJson, plan.boundary.groupId, plan.remainderJson];
    }

    let retainedBoundaryAssertion = "";
    let retainedBoundaryBindings: unknown[] = [];
    if (plan.sourceDisposition === "retained") {
      if (plan.boundary === null) {
        retainedBoundaryAssertion = `AND NOT EXISTS (
          SELECT 1 FROM raid_groups AS next
          WHERE next.game_mode = source.game_mode AND next.map_id = source.map_id
            AND next.state IN (0, 1) AND next.sort_key > source.sort_key
        )`;
      } else {
        retainedBoundaryAssertion = `AND ? = (
          SELECT id FROM raid_groups AS next
          WHERE next.game_mode = source.game_mode AND next.map_id = source.map_id
            AND next.state IN (0, 1) AND next.sort_key > source.sort_key
          ORDER BY next.sort_key LIMIT 1
        )
        AND EXISTS (
          SELECT 1 FROM raid_groups AS boundary
          WHERE boundary.id = ? AND (
            boundary.state <> 0 OR boundary.automatic_fill <> 1
            OR boundary.leader_discord_user_id IS NOT NULL
            OR boundary.staff_message_id IS NOT NULL
            OR boundary.current_member_count + ? > boundary.requester_capacity
          )
        )`;
        retainedBoundaryBindings = [
          plan.boundary.groupId,
          plan.boundary.groupId,
          plan.remainder.length,
        ];
      }
    }

    return this.database
      .prepare(
        `INSERT INTO raid_group_members
           (group_id, request_id, position, created_at, updated_at)
         SELECT
           CASE WHEN
             destination.state = ? AND destination.automatic_fill = 0
             AND destination.leader_discord_user_id IS ?
             AND destination.staff_message_id IS NOT NULL
             AND destination.current_member_count < destination.requester_capacity
             AND destination.game_mode = source.game_mode
             AND destination.map_id = source.map_id
             AND request.state = 1 AND request.game_mode = destination.game_mode
             AND request.map_id = destination.map_id
             AND ${sourceStateAssertion}
             AND EXISTS (
               SELECT 1 FROM raid_group_members AS removed
               WHERE removed.group_id = source.id AND removed.request_id = request.id
                 AND removed.state = 2 AND removed.updated_at = ?
             )
             ${pushAssertion}
             ${retainedBoundaryAssertion}
           THEN destination.id ELSE NULL END,
           request.id,
           (SELECT coalesce(max(position), 0) + 1 FROM raid_group_members
            WHERE group_id = destination.id AND state = 0),
           ?, ?
         FROM raid_groups AS destination
         JOIN raid_groups AS source ON source.id = ?
         JOIN help_requests AS request ON request.id = ?
         WHERE destination.id = ?`,
      )
      .bind(
        plan.destination.state === "active" ? 1 : 0,
        plan.destination.leaderDiscordUserId ?? null,
        ...sourceStateBindings,
        plan.timestamp,
        ...pushBindings,
        ...retainedBoundaryBindings,
        plan.timestamp,
        plan.timestamp,
        input.sourceGroupId,
        input.requestId,
        input.destinationGroupId,
      );
  }

  async pullRequester(input: PullRequesterInput): Promise<PullRequesterResult> {
    const plan = await this.planPullRequester(input);
    const { sourceDisposition, timestamp } = plan;
    const statements: D1PreparedStatement[] = [
      this.database
        .prepare(
          `UPDATE raid_group_members SET state = 2, updated_at = ?
           WHERE group_id = ? AND request_id = ? AND state = 0
             AND ? = (${pullSourceIdSql(true, true)})`,
        )
        .bind(
          timestamp,
          input.sourceGroupId,
          input.requestId,
          input.sourceGroupId,
          input.destinationGroupId,
          input.sourceGroupId,
        ),
      ...this.pullPushStatements(input, plan),
      this.pullSourceStatement(input, plan),
      this.database
        .prepare(`UPDATE raid_groups SET updated_at = ? WHERE id = ?`)
        .bind(timestamp, input.destinationGroupId),
      this.pullDestinationMembershipStatement(input, plan),
      this.boardDirtyStatement(timestamp),
    ];

    try {
      await this.database.batch(statements);
    } catch {
      throw new RepositoryInvariantError(
        "That pull selection is out of date. Review the raid again.",
      );
    }
    const updatedDestination = await this.openRaid(input.destinationGroupId);
    if (updatedDestination === undefined) {
      throw new RepositoryInvariantError("The requester pull was not stored.");
    }
    return {
      destination: updatedDestination,
      sourceDisposition,
    };
  }

  async startRaid(input: {
    groupId: number;
    leaderDiscordUserId: string;
    leaderType: "streamer" | "volunteer";
    requestTwitchCall: boolean;
    canOverrideReservedLeader?: boolean;
    changedAt: Date;
  }): Promise<StaffBoardRaid> {
    const timestamp = epoch(input.changedAt);
    const [result] = await this.database
      .batch([
        this.database
          .prepare(
            `UPDATE raid_groups SET state = 1, leader_discord_user_id = ?, leader_type = ?,
           manual_order = 0, discord_call_status = 0, twitch_call_status = ?,
           started_at = ?, updated_at = ?
           WHERE id = ? AND state = 0 AND automatic_fill = 0 AND staff_message_id IS NOT NULL
             AND (leader_discord_user_id IS NULL OR leader_discord_user_id = ? OR ? = 1)`,
          )
          .bind(
            input.leaderDiscordUserId,
            LEADER_TYPE[input.leaderType],
            input.requestTwitchCall ? CALL_STATUS.pending : CALL_STATUS.not_requested,
            timestamp,
            timestamp,
            input.groupId,
            input.leaderDiscordUserId,
            input.canOverrideReservedLeader === true ? 1 : 0,
          ),
        this.boardDirtyStatement(timestamp, true),
      ])
      .catch((error) => {
        if (error instanceof Error && error.message.includes("requester taken"))
          throw new RepositoryInvariantError("A requester already has a sherpa.");
        throw error;
      });
    if (!result?.meta.changes)
      throw new RepositoryInvariantError("That raid is no longer available to start.");
    const raid = await this.getRaid(input.groupId);
    if (raid === undefined) throw new RepositoryInvariantError("The started raid was not found.");
    return raid;
  }

  async updateCallStatus(input: {
    groupId: number;
    startedAt: number;
    platform: "discord" | "twitch";
    status: Extract<CallStatus, "sent" | "failed">;
    changedAt: Date;
  }): Promise<boolean> {
    const column = input.platform === "discord" ? "discord_call_status" : "twitch_call_status";
    const result = await this.database
      .prepare(
        `UPDATE raid_groups
         SET ${column} = ?, updated_at = max(updated_at, ?)
         WHERE id = ? AND state = 1 AND started_at = ? AND ${column} = 0`,
      )
      .bind(CALL_STATUS[input.status], epoch(input.changedAt), input.groupId, input.startedAt)
      .run();
    return Number(result.meta.changes ?? 0) === 1;
  }

  async setRaidStaffMessage(groupId: number, messageId: string, changedAt: Date): Promise<void> {
    await this.database
      .prepare(`UPDATE raid_groups SET staff_message_id = ?, updated_at = ? WHERE id = ?`)
      .bind(messageId, epoch(changedAt), groupId)
      .run();
  }

  async compareAndSetRaidStaffMessage(input: {
    groupId: number;
    expectedMessageId?: string;
    messageId?: string;
    changedAt: Date;
  }): Promise<boolean> {
    const timestamp = epoch(input.changedAt);
    const [result] = await this.database.batch([
      this.database
        .prepare(
          `UPDATE raid_groups SET staff_message_id = ?, updated_at = ?
           WHERE id = ? AND state IN (0, 1) AND (state = 1 OR automatic_fill = 0)
             AND staff_message_id IS ?`,
        )
        .bind(input.messageId ?? null, timestamp, input.groupId, input.expectedMessageId ?? null),
      this.boardDirtyStatement(timestamp, true),
    ]);
    return Number(result?.meta.changes ?? 0) === 1;
  }

  async dismissRaidReview(input: {
    groupId: number;
    expectedMessageId: string;
    changedAt: Date;
  }): Promise<boolean> {
    const timestamp = epoch(input.changedAt);
    const [result] = await this.database.batch([
      this.database
        .prepare(
          `UPDATE raid_groups SET staff_message_id = NULL, updated_at = ?
           WHERE id = ? AND state = 0 AND automatic_fill = 0 AND staff_message_id = ?`,
        )
        .bind(timestamp, input.groupId, input.expectedMessageId),
      this.boardDirtyStatement(timestamp),
    ]);
    return Number(result?.meta.changes ?? 0) === 1;
  }

  async completeRaid(input: {
    groupId: number;
    actionKey: string;
    changedAt: Date;
  }): Promise<void> {
    const timestamp = epoch(input.changedAt);
    const results = await this.database
      .batch([
        this.database
          .prepare(`SELECT json(CASE WHEN EXISTS (
        SELECT 1 FROM raid_groups WHERE id = ? AND state = 1
      ) THEN 'true' ELSE 'stale raid result' END)`)
          .bind(input.groupId),
        this.database
          .prepare(`UPDATE raid_group_members SET state = 1, updated_at = ?
        WHERE group_id = ? AND state = 0`)
          .bind(timestamp, input.groupId),
        this.database
          .prepare(`UPDATE help_requests SET state = 2, updated_at = ?
        WHERE state = 1 AND id IN (SELECT request_id FROM raid_group_members WHERE group_id = ? AND state = 1)`)
          .bind(timestamp, input.groupId),
        this.database
          .prepare(`UPDATE raid_groups SET state = 2, outcome = 0, staff_message_id = NULL,
        manual_order = 0, last_action_key = ?, completed_at = ?, updated_at = ?
        WHERE id = ? AND state = 1`)
          .bind(input.actionKey, timestamp, timestamp, input.groupId),
        this.boardDirtyStatement(timestamp),
      ])
      .catch(rethrowStaleRaidTransition);
    if (Number(results[3]?.meta.changes ?? 0) < 1)
      throw new RepositoryInvariantError("That raid result was already recorded.");
  }

  private async requesterFollowUpWindow(groupId: number): Promise<RequesterFollowUpWindow | null> {
    const window = await this.database
      .prepare(
        `WITH source AS (
           SELECT id, game_mode, sort_key, map_id
           FROM raid_groups WHERE id = ? AND state IN (0, 1)
         )
         SELECT source.sort_key AS sourceSortKey,
                coalesce((
                  SELECT max(target.sort_key)
                  FROM raid_group_follow_ups AS follow_up
                  CROSS JOIN raid_groups AS target
                  WHERE follow_up.source_group_id = source.id
                    AND target.id = follow_up.target_group_id
                                        AND target.game_mode = source.game_mode
                    AND target.map_id = source.map_id AND target.state IN (0, 1)
                ), source.sort_key) AS anchorSortKey,
                (SELECT count(*)
                 FROM raid_group_follow_ups AS follow_up
                 CROSS JOIN raid_groups AS target
                 WHERE follow_up.source_group_id = source.id
                   AND target.id = follow_up.target_group_id
                                      AND target.game_mode = source.game_mode
                   AND target.map_id = source.map_id AND target.state IN (0, 1)
                ) AS followUpCount,
                (SELECT target.id
                 FROM raid_group_follow_ups AS follow_up
                 CROSS JOIN raid_groups AS target
                 WHERE follow_up.source_group_id = source.id
                   AND target.id = follow_up.target_group_id
                                      AND target.game_mode = source.game_mode
                   AND target.map_id = source.map_id AND target.state = 0
                   AND target.automatic_fill = 1
                   AND target.current_member_count < target.requester_capacity
                 ORDER BY target.sort_key LIMIT 1) AS reusableGroupId
         FROM source`,
      )
      .bind(groupId)
      .first<Omit<RequesterFollowUpWindow, "nextSortKey">>();
    if (window === null) return null;
    const next = await this.database
      .prepare(
        `SELECT sort_key AS nextSortKey
         FROM raid_groups INDEXED BY raid_groups_open_sort_key_idx
         WHERE state IN (0, 1) AND sort_key > ?
         ORDER BY sort_key LIMIT 1`,
      )
      .bind(window.anchorSortKey)
      .first<Pick<RequesterFollowUpWindow, "nextSortKey">>();
    return { ...window, nextSortKey: next?.nextSortKey ?? null };
  }

  private async requirePostponableRequester(input: PostponeRequesterInput): Promise<{
    sourceBecomesEmpty: boolean;
    source: StaffBoardRaid;
    window: RequesterFollowUpWindow | null;
  }> {
    const source = await this.getRaid(input.groupId);
    const isReviewedPlanned =
      source?.state === "planned" && !source.automaticFill && source.staffMessageId !== undefined;
    if (source === undefined || (source.state !== "active" && !isReviewedPlanned)) {
      throw new RepositoryInvariantError("That raid is no longer available.");
    }
    if (
      (input.expectedState !== undefined && source.state !== input.expectedState) ||
      (input.expectedStaffMessageId !== undefined &&
        source.staffMessageId !== input.expectedStaffMessageId)
    ) {
      throw new RepositoryInvariantError("That action is out of date. Review the raid again.");
    }
    if (!source.members.some((member) => member.requestId === input.requestId)) {
      throw new RepositoryInvariantError("That requester is no longer in this raid.");
    }
    if (isReviewedPlanned)
      return { sourceBecomesEmpty: source.members.length === 1, source, window: null };
    const window = await this.requesterFollowUpWindow(input.groupId);
    if (window === null) {
      throw new RepositoryInvariantError("That raid is no longer available.");
    }
    return { sourceBecomesEmpty: source.members.length === 1, source, window };
  }

  private async requesterFollowUpOrdering(
    sourceBecomesEmpty: boolean,
    window: RequesterFollowUpWindow,
  ): Promise<{ followUpSortKey: number; orderingStatements: D1PreparedStatement[] }> {
    let followUpSortKey = requesterFollowUpSortKey(sourceBecomesEmpty, window);
    const orderingStatements: D1PreparedStatement[] = [];
    if (
      window.reusableGroupId === null &&
      followUpSortKey === window.anchorSortKey &&
      !(sourceBecomesEmpty && window.followUpCount === 0) &&
      window.nextSortKey !== null
    ) {
      const gap = await this.database
        .prepare(
          `WITH RECURSIVE dense(sort_key) AS (
           SELECT ? UNION ALL
           SELECT raid.sort_key FROM dense JOIN raid_groups AS raid
             ON raid.sort_key = dense.sort_key + 1
            AND raid.state IN (0, 1)
         )
         SELECT max(sort_key) AS endSortKey,
           (SELECT max(sort_key) FROM raid_groups WHERE state IN (0, 1)) AS maximum,
           (SELECT min(sort_key) FROM raid_groups WHERE state IN (0, 1)
             AND sort_key > (SELECT max(sort_key) FROM dense)) AS nextAfterDense
         FROM dense`,
        )
        .bind(window.nextSortKey)
        .first<{ endSortKey: number; maximum: number; nextAfterDense: number | null }>();
      if (gap === null) throw new RepositoryInvariantError("Raid ordering was not found.");
      const { maximum, endSortKey, nextAfterDense } = gap;
      const shift =
        nextAfterDense === null ? SORT_STEP : Math.floor((nextAfterDense - endSortKey) / 2);
      const lift = maximum + SORT_STEP;
      if (!Number.isSafeInteger(lift * 2))
        throw new RepositoryInvariantError("Raid ordering is too large.");
      // Move only adjacent occupied keys into the next gap; do not rewrite the queue tail.
      // Lift them above every live key first so UNIQUE remains valid in either update order.
      orderingStatements.push(
        this.database
          .prepare(`SELECT json(CASE WHEN
          (SELECT max(sort_key) FROM raid_groups WHERE state IN (0, 1)) = ?
          THEN 'true' ELSE 'stale raid ordering' END)`)
          .bind(maximum),
        this.database
          .prepare(`UPDATE raid_groups SET sort_key = sort_key + ?
          WHERE state IN (0, 1) AND sort_key BETWEEN ? AND ?`)
          .bind(lift, window.nextSortKey, endSortKey),
        this.database
          .prepare(`UPDATE raid_groups SET sort_key = sort_key - ? + ?
          WHERE state IN (0, 1) AND sort_key > ?`)
          .bind(lift, shift, maximum),
      );
      followUpSortKey = Math.floor((window.anchorSortKey + window.nextSortKey + shift) / 2);
    }
    return { followUpSortKey, orderingStatements };
  }

  private async moveReviewedRequester(
    input: PostponeRequesterInput,
    source: StaffBoardRaid,
    sourceBecomesEmpty: boolean,
  ): Promise<{ source: StaffBoardRaid; dedicated: StaffBoardRaid }> {
    const destinationId = source.nextMoveRaidId;
    if (destinationId === undefined) {
      throw new RepositoryInvariantError("No later compatible raid has room. Refresh the board.");
    }
    if (
      input.expectedDestinationId !== undefined &&
      destinationId !== input.expectedDestinationId
    ) {
      throw new RepositoryInvariantError("That action is out of date. Review the raid again.");
    }
    const timestamp = epoch(input.changedAt);
    await this.database
      .batch([
        this.database
          .prepare(`/* d1:raid.move.guard */ SELECT json(CASE WHEN EXISTS (
        SELECT 1 FROM raid_groups AS source
        WHERE source.id = ? AND source.state = 0 AND source.automatic_fill = 0
          AND source.staff_message_id = ? AND source.current_member_count = ?
          AND EXISTS (SELECT 1 FROM raid_group_members
                      WHERE group_id = source.id AND request_id = ? AND state = 0)
          AND (${nextMoveRaidSql("source")}) = ?
        ) THEN 'true' ELSE 'stale reviewed requester move' END)`)
          .bind(
            source.id,
            source.staffMessageId ?? null,
            source.members.length,
            input.requestId,
            destinationId,
          ),
        this.database
          .prepare(`/* d1:raid.move.source */ UPDATE raid_groups SET
        state = CASE WHEN ? = 1 THEN 3 ELSE state END,
        outcome = CASE WHEN ? = 1 THEN 1 ELSE outcome END,
        staff_message_id = CASE WHEN ? = 1 THEN NULL ELSE staff_message_id END,
        completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END,
        last_action_key = ?, updated_at = ? WHERE id = ?`)
          .bind(
            sourceBecomesEmpty ? 1 : 0,
            sourceBecomesEmpty ? 1 : 0,
            sourceBecomesEmpty ? 1 : 0,
            sourceBecomesEmpty ? 1 : 0,
            timestamp,
            input.actionKey,
            timestamp,
            source.id,
          ),
        this.database
          .prepare(`/* d1:raid.move.membership */ UPDATE raid_group_members
        SET state = 2, updated_at = ? WHERE group_id = ? AND request_id = ? AND state = 0`)
          .bind(timestamp, source.id, input.requestId),
        this.database
          .prepare(`/* d1:raid.move.destination */ INSERT INTO raid_group_members
        (group_id, request_id, position, created_at, updated_at)
        VALUES (?, ?, (SELECT coalesce(max(position), 0) + 1 FROM raid_group_members
                       WHERE group_id = ? AND state = 0), ?, ?)`)
          .bind(destinationId, input.requestId, destinationId, timestamp, timestamp),
        this.boardDirtyStatement(timestamp),
      ])
      .catch(rethrowStaleRaidTransition);
    const [updatedSource, dedicated] = await Promise.all([
      this.getRaid(source.id),
      this.getRaid(destinationId),
    ]);
    if (updatedSource === undefined || dedicated === undefined) {
      throw new RepositoryInvariantError("The moved raid state was not found.");
    }
    return { source: updatedSource, dedicated };
  }

  async postponeRequester(
    input: PostponeRequesterInput,
  ): Promise<{ source: StaffBoardRaid; dedicated: StaffBoardRaid }> {
    const { sourceBecomesEmpty, source, window } = await this.requirePostponableRequester(input);
    if (window === null) {
      return this.moveReviewedRequester(input, source, sourceBecomesEmpty);
    }
    const reusableGroupId = window.reusableGroupId;
    const { followUpSortKey, orderingStatements } = await this.requesterFollowUpOrdering(
      sourceBecomesEmpty,
      window,
    );
    const timestamp = epoch(input.changedAt);
    const followUpAction = `${input.actionKey}:postponed`;
    const sourceUpdate = this.database
      .prepare(
        `UPDATE raid_groups SET
         state = CASE WHEN ? = 1 THEN 3 ELSE state END,
         outcome = CASE WHEN ? = 1 THEN 1 ELSE outcome END,
         staff_message_id = CASE WHEN ? = 1 THEN NULL ELSE staff_message_id END,
         completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END,
         last_action_key = ?, updated_at = ?
       WHERE id = ? AND state IN (0, 1) AND EXISTS (
         SELECT 1 FROM raid_group_members
         WHERE group_id = ? AND request_id = ? AND state = 0
       )`,
      )
      .bind(
        sourceBecomesEmpty ? 1 : 0,
        sourceBecomesEmpty ? 1 : 0,
        sourceBecomesEmpty ? 1 : 0,
        sourceBecomesEmpty ? 1 : 0,
        timestamp,
        input.actionKey,
        timestamp,
        input.groupId,
        input.groupId,
        input.requestId,
      );
    const removeSourceMembership = this.database
      .prepare(
        `UPDATE raid_group_members SET state = 2, updated_at = ?
       WHERE group_id = ? AND request_id = ? AND state = 0`,
      )
      .bind(timestamp, input.groupId, input.requestId);
    const statements = [
      this.database
        .prepare(
          `SELECT json(CASE WHEN EXISTS (
           SELECT 1 FROM raid_groups WHERE id = ? AND state = ? AND current_member_count = ?
             AND staff_message_id IS ? AND started_at IS ? AND leader_discord_user_id IS ?
             AND EXISTS (SELECT 1 FROM raid_group_members
                         WHERE group_id = ? AND request_id = ? AND state = 0)
         ) THEN 'true' ELSE 'stale requester postponement' END)`,
        )
        .bind(
          input.groupId,
          source.state === "active" ? 1 : 0,
          source.members.length,
          source.staffMessageId ?? null,
          source.startedAt ?? null,
          source.leaderDiscordUserId ?? null,
          input.groupId,
          input.requestId,
        ),
      ...orderingStatements,
      sourceUpdate,
    ];
    if (reusableGroupId === null) {
      statements.push(
        this.database
          .prepare(
            `INSERT INTO raid_groups
             (game_mode, sort_key, map_id, requester_capacity,
              leader_discord_user_id, leader_type, automatic_fill,
              last_action_key, created_at, updated_at)
           SELECT game_mode, ?, map_id, requester_capacity,
                  leader_discord_user_id, leader_type, 1, ?, ?, ?
           FROM raid_groups WHERE id = ? AND last_action_key = ?`,
          )
          .bind(
            followUpSortKey,
            followUpAction,
            timestamp,
            timestamp,
            input.groupId,
            input.actionKey,
          ),
      );
    }
    statements.push(removeSourceMembership);
    const destinationPredicate = reusableGroupId === null ? "last_action_key = ?" : "id = ?";
    const qualifiedDestinationPredicate =
      reusableGroupId === null ? "destination.last_action_key = ?" : "destination.id = ?";
    const destinationKey = reusableGroupId ?? followUpAction;
    statements.push(
      this.database
        .prepare(
          `INSERT INTO raid_group_members
             (group_id, request_id, position, created_at, updated_at)
           VALUES (
             (SELECT id FROM raid_groups
              WHERE ${destinationPredicate} AND state = 0 AND automatic_fill = 1
                AND current_member_count < requester_capacity),
             (SELECT id FROM help_requests WHERE id = ? AND state = 1),
             (SELECT coalesce(max(member.position), 0) + 1
              FROM raid_group_members AS member
              JOIN raid_groups AS destination ON destination.id = member.group_id
              WHERE ${qualifiedDestinationPredicate}
                AND destination.state = 0 AND destination.automatic_fill = 1
                AND destination.current_member_count < destination.requester_capacity
                AND member.state = 0),
             ?, ?
           )`,
        )
        .bind(destinationKey, input.requestId, destinationKey, timestamp, timestamp),
    );
    const followUpStatementIndex = sourceBecomesEmpty ? undefined : statements.length;
    if (!sourceBecomesEmpty) {
      statements.push(
        this.database
          .prepare(
            `INSERT INTO raid_group_follow_ups
             (source_group_id, target_group_id, created_at, updated_at)
           SELECT ?, destination.id, ?, ?
           FROM raid_groups AS destination
           WHERE ${destinationPredicate} AND destination.state = 0
           ON CONFLICT(source_group_id, target_group_id) DO NOTHING`,
          )
          .bind(input.groupId, timestamp, timestamp, destinationKey),
      );
    }
    statements.push(this.boardDirtyStatement(timestamp));
    const results = await this.database.batch(statements).catch(rethrowStaleRaidTransition);
    if (
      results.some(
        (result, index) =>
          index > orderingStatements.length &&
          index !== followUpStatementIndex &&
          Number(result.meta.changes) < 1,
      )
    ) {
      throw new RepositoryInvariantError("The requester was not postponed atomically.");
    }
    const destinationId =
      reusableGroupId === null
        ? await this.database
            .prepare(`SELECT id FROM raid_groups WHERE last_action_key = ?`)
            .bind(followUpAction)
            .first<{ id: number }>()
        : { id: reusableGroupId };
    const [updatedSource, dedicated] = await Promise.all([
      this.getRaid(input.groupId),
      destinationId === null ? undefined : this.getRaid(destinationId.id),
    ]);
    if (updatedSource === undefined || dedicated === undefined)
      throw new RepositoryInvariantError("The postponed raid state was not found.");
    return { source: updatedSource, dedicated };
  }

  async removeRequester(input: {
    groupId: number;
    requestId: number;
    actionKey: string;
    changedAt: Date;
  }): Promise<StaffBoardRaid> {
    const source = await this.getRaid(input.groupId);
    const isReviewedPlanned =
      source?.state === "planned" && !source.automaticFill && source.staffMessageId !== undefined;
    if (source === undefined || (source.state !== "active" && !isReviewedPlanned))
      throw new RepositoryInvariantError("That raid is no longer available.");
    if (!source.members.some((member) => member.requestId === input.requestId))
      throw new RepositoryInvariantError("That requester is no longer in this raid.");
    const timestamp = epoch(input.changedAt);
    await this.database
      .batch([
        this.database
          .prepare(
            `SELECT json(CASE WHEN EXISTS (
           SELECT 1 FROM raid_groups AS raid
           JOIN raid_group_members AS member ON member.group_id = raid.id
           WHERE raid.id = ? AND raid.state = ? AND member.request_id = ? AND member.state = 0
         ) THEN 'true' ELSE 'stale requester removal' END)`,
          )
          .bind(input.groupId, source.state === "active" ? 1 : 0, input.requestId),
        this.database
          .prepare(
            `UPDATE raid_group_members SET state = 2, updated_at = ? WHERE group_id = ? AND request_id = ? AND state = 0`,
          )
          .bind(timestamp, input.groupId, input.requestId),
        this.database
          .prepare(`UPDATE help_requests SET state = 3, updated_at = ? WHERE id = ? AND state = 1`)
          .bind(timestamp, input.requestId),
        this.database
          .prepare(
            `UPDATE raid_groups SET state = 3, outcome = 1, staff_message_id = NULL,
           last_action_key = ?, completed_at = ?, updated_at = ?
         WHERE id = ? AND state IN (0, 1) AND NOT EXISTS (
           SELECT 1 FROM raid_group_members WHERE group_id = ? AND state = 0
         )`,
          )
          .bind(input.actionKey, timestamp, timestamp, input.groupId, input.groupId),
        this.database
          .prepare(
            `UPDATE raid_groups SET last_action_key = ?, updated_at = ? WHERE id = ? AND state IN (0, 1)`,
          )
          .bind(input.actionKey, timestamp, input.groupId),
        this.boardDirtyStatement(timestamp),
      ])
      .catch(rethrowStaleRaidTransition);
    const updated = await this.getRaid(input.groupId);
    if (updated === undefined)
      throw new RepositoryInvariantError("The requester removal was not stored.");
    return updated;
  }

  async postponeRaid(input: {
    groupId: number;
    actionKey: string;
    changedAt: Date;
  }): Promise<void> {
    const timestamp = epoch(input.changedAt);
    const results = await this.database.batch([
      this.database
        .prepare(`UPDATE raid_groups SET
        sort_key = coalesce((SELECT max(sort_key) FROM raid_groups WHERE state IN (0, 1)), 0) + ?,
        state = 0, automatic_fill = 0, manual_order = 0,
        discord_call_status = 3, twitch_call_status = 3, staff_message_id = NULL,
        last_action_key = ?, started_at = NULL, updated_at = ?
        WHERE id = ? AND state = 1 AND current_member_count > 0`)
        .bind(SORT_STEP, input.actionKey, timestamp, input.groupId),
      this.boardDirtyStatement(timestamp, true),
    ]);
    if (Number(results[0]?.meta.changes ?? 0) !== 1)
      throw new RepositoryInvariantError("That raid is no longer active.");
  }

  async upsertUserMapping(input: {
    twitchLogin: string;
    twitchUserId?: string;
    discordUserId?: string;
    discordDisplayName?: string;
    inGameName?: string;
    observedAt: Date;
  }): Promise<UserMapping> {
    const twitchLogin = normalizeTwitchLogin(input.twitchLogin);
    if (twitchLogin === undefined) throw new RepositoryInvariantError("Enter a valid Twitch name.");
    if (input.twitchUserId === undefined && input.discordUserId === undefined)
      throw new RepositoryInvariantError("A user mapping requires a Twitch or Discord caller ID.");
    const timestamp = epoch(input.observedAt);
    if (input.twitchUserId !== undefined) {
      await this.identities.assertNoStableIdentityCollision(twitchLogin, input.twitchUserId);
    }
    const statements = this.identities.mappingStatements({
      twitchLogin,
      ...(input.twitchUserId === undefined ? {} : { twitchUserId: input.twitchUserId }),
      ...(input.discordUserId === undefined ? {} : { discordUserId: input.discordUserId }),
      ...(input.discordDisplayName === undefined
        ? {}
        : { discordDisplayName: input.discordDisplayName }),
      ...(input.inGameName === undefined ? {} : { inGameName: input.inGameName }),
      timestamp,
    });
    await this.database.batch(statements);
    const row = await this.database
      .prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
              discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
              in_game_name AS inGameName FROM user_mappings WHERE twitch_login = ?`,
      )
      .bind(twitchLogin)
      .first<UserMappingRow>();
    if (row === null) throw new RepositoryInvariantError("User mapping was not stored.");
    return {
      twitchLogin: row.twitchLogin,
      ...(row.twitchUserId === null ? {} : { twitchUserId: row.twitchUserId }),
      ...(row.discordUserId === null ? {} : { discordUserId: row.discordUserId }),
      ...(row.discordDisplayName === null ? {} : { discordDisplayName: row.discordDisplayName }),
      ...(row.inGameName === null ? {} : { inGameName: row.inGameName }),
    };
  }

  async findUserMappingByDiscordId(discordUserId: string): Promise<UserMapping | undefined> {
    const row = await this.database
      .prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
              discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
              in_game_name AS inGameName FROM user_mappings WHERE discord_user_id = ?`,
      )
      .bind(discordUserId)
      .first<UserMappingRow>();
    return row === null
      ? undefined
      : {
          twitchLogin: row.twitchLogin,
          ...(row.twitchUserId === null ? {} : { twitchUserId: row.twitchUserId }),
          ...(row.discordUserId === null ? {} : { discordUserId: row.discordUserId }),
          ...(row.discordDisplayName === null
            ? {}
            : { discordDisplayName: row.discordDisplayName }),
          ...(row.inGameName === null ? {} : { inGameName: row.inGameName }),
        };
  }

  async getStaffStatistics(): Promise<StaffStatistics> {
    const results = await this.database.batch([
      this.database.prepare(
        `SELECT submitted_requests AS submittedRequests,
                helped_requests AS helpedRequests,
                open_requests AS openRequests,
                canceled_requests AS canceledRequests,
                successful_raids AS successfulRaids,
                credited_leader_count AS creditedLeaderCount
         FROM staff_statistics_summary WHERE singleton = 1`,
      ),
      this.database.prepare(
        `SELECT discord_user_id AS discordUserId,
                helped_requests AS helpedRequests,
                successful_raids AS successfulRaids
         FROM staff_leader_statistics
         ORDER BY helped_requests DESC, successful_raids DESC, discord_user_id ASC
         LIMIT 10`,
      ),
    ]);
    const summary = results[0]?.results[0] as StatisticsSummaryRow | undefined;
    const leaders = (results[1]?.results ?? []) as unknown as LeaderStatisticRow[];
    const creditedLeaderCount = Number(summary?.creditedLeaderCount ?? 0);
    return {
      submittedRequests: Number(summary?.submittedRequests ?? 0),
      helpedRequests: Number(summary?.helpedRequests ?? 0),
      openRequests: Number(summary?.openRequests ?? 0),
      canceledRequests: Number(summary?.canceledRequests ?? 0),
      successfulRaids: Number(summary?.successfulRaids ?? 0),
      leaders: leaders.map((leader) => ({
        discordUserId: leader.discordUserId,
        helpedRequests: Number(leader.helpedRequests),
        successfulRaids: Number(leader.successfulRaids),
      })),
      omittedLeaderCount: Math.max(0, creditedLeaderCount - leaders.length),
    };
  }

  async getUserDirectoryPage(input: {
    direction: UserDirectoryDirection;
    cursor?: string;
  }): Promise<StaffUserDirectoryPage> {
    const reverse = input.direction === "previous";
    const comparator = reverse ? "<" : ">";
    const order = reverse ? "DESC" : "ASC";
    let boundary = "";
    if (input.direction === "at") {
      boundary = "WHERE twitch_login >= ?";
    } else if (input.direction !== "first") {
      boundary = `WHERE twitch_login ${comparator} ?`;
    }
    let statement = this.database.prepare(
      `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
              discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
              in_game_name AS inGameName
       FROM user_mappings ${boundary}
       ORDER BY twitch_login ${order} LIMIT ?`,
    );
    statement =
      input.direction === "first"
        ? statement.bind(USER_DIRECTORY_PAGE_SIZE + 1)
        : statement.bind(input.cursor, USER_DIRECTORY_PAGE_SIZE + 1);
    const result = await statement.all<UserMappingRow>();
    const hasRowsBeforeCursor =
      input.direction === "at" && input.cursor !== undefined
        ? Number(
            (
              await this.database
                .prepare(
                  `SELECT EXISTS(
                     SELECT 1 FROM user_mappings WHERE twitch_login < ?
                   ) AS present`,
                )
                .bind(input.cursor)
                .first<{ present: number }>()
            )?.present ?? 0,
          ) === 1
        : undefined;
    const lookahead = result.results.length > USER_DIRECTORY_PAGE_SIZE;
    const selected = result.results.slice(0, USER_DIRECTORY_PAGE_SIZE);
    if (reverse) selected.reverse();
    const entries = selected.map((row): StaffUserDirectoryEntry => {
      const entry: StaffUserDirectoryEntry = {
        twitchLogin: row.twitchLogin,
        twitchIdentityObserved: row.twitchUserId !== null,
      };
      if (row.twitchUserId !== null) entry.twitchUserId = row.twitchUserId;
      if (row.discordUserId !== null) entry.discordUserId = row.discordUserId;
      if (row.discordDisplayName !== null) entry.discordDisplayName = row.discordDisplayName;
      if (row.inGameName !== null) entry.inGameName = row.inGameName;
      return entry;
    });
    let hasPrevious: boolean;
    if (input.direction === "first") {
      hasPrevious = false;
    } else if (input.direction === "at") {
      hasPrevious = hasRowsBeforeCursor ?? false;
    } else if (reverse) {
      hasPrevious = lookahead;
    } else {
      hasPrevious = true;
    }
    return {
      entries,
      hasPrevious,
      hasNext: reverse || lookahead,
    };
  }

  async findUserMappingByTwitchLogin(
    twitchLogin: string,
  ): Promise<StaffUserDirectoryEntry | undefined> {
    const normalized = normalizeTwitchLogin(twitchLogin);
    if (normalized === undefined) return undefined;
    const row = await this.database
      .prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
                in_game_name AS inGameName FROM user_mappings WHERE twitch_login = ?`,
      )
      .bind(normalized)
      .first<UserMappingRow>();
    return row === null ? undefined : directoryEntry(row);
  }

  async completeMissingDiscord(input: {
    twitchLogin: string;
    discordUserId: string;
    discordDisplayName?: string;
    changedAt: Date;
  }): Promise<"updated" | "stale"> {
    const normalized = normalizeTwitchLogin(input.twitchLogin);
    if (normalized === undefined) return "stale";
    const result = await this.database
      .prepare(
        `UPDATE user_mappings
         SET discord_user_id = ?, discord_display_name = ?, updated_at = ?
         WHERE twitch_login = ? AND discord_user_id IS NULL`,
      )
      .bind(
        input.discordUserId,
        input.discordDisplayName ?? null,
        epoch(input.changedAt),
        normalized,
      )
      .run();
    return result.meta.changes === 1 ? "updated" : "stale";
  }

  async completeMissingInGameName(input: {
    twitchLogin: string;
    inGameName: string;
    changedAt: Date;
  }): Promise<"updated" | "stale"> {
    const normalized = normalizeTwitchLogin(input.twitchLogin);
    const inGameName = input.inGameName.trim();
    if (normalized === undefined || inGameName.length < 1 || inGameName.length > 64) return "stale";
    const result = await this.database
      .prepare(
        `UPDATE user_mappings SET in_game_name = ?, updated_at = ?
         WHERE twitch_login = ? AND in_game_name IS NULL`,
      )
      .bind(inGameName, epoch(input.changedAt), normalized)
      .run();
    return result.meta.changes === 1 ? "updated" : "stale";
  }

  async completeMissingDiscordAndGet(input: {
    twitchLogin: string;
    discordUserId: string;
    discordDisplayName?: string;
    changedAt: Date;
  }): Promise<{ outcome: "updated" | "stale"; entry?: StaffUserDirectoryEntry }> {
    const normalized = normalizeTwitchLogin(input.twitchLogin);
    if (normalized === undefined) return { outcome: "stale" };
    const row = await this.database
      .prepare(
        `UPDATE user_mappings
         SET discord_user_id = ?, discord_display_name = ?, updated_at = ?
         WHERE twitch_login = ? AND discord_user_id IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM user_mappings AS conflict
             WHERE conflict.discord_user_id = ? AND conflict.twitch_login <> ?
           )
         RETURNING twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                   discord_user_id AS discordUserId,
                   discord_display_name AS discordDisplayName,
                   in_game_name AS inGameName`,
      )
      .bind(
        input.discordUserId,
        input.discordDisplayName ?? null,
        epoch(input.changedAt),
        normalized,
        input.discordUserId,
        normalized,
      )
      .first<UserMappingRow>();
    if (row !== null) return { outcome: "updated", entry: directoryEntry(row) };
    const entry = await this.findUserMappingByTwitchLogin(normalized);
    return { outcome: "stale", ...(entry === undefined ? {} : { entry }) };
  }

  async completeMissingInGameNameAndGet(input: {
    twitchLogin: string;
    inGameName: string;
    changedAt: Date;
  }): Promise<{ outcome: "updated" | "stale"; entry?: StaffUserDirectoryEntry }> {
    const normalized = normalizeTwitchLogin(input.twitchLogin);
    const inGameName = input.inGameName.trim();
    if (normalized === undefined || inGameName.length < 1 || inGameName.length > 64) {
      return { outcome: "stale" };
    }
    const row = await this.database
      .prepare(
        `UPDATE user_mappings SET in_game_name = ?, updated_at = ?
         WHERE twitch_login = ? AND in_game_name IS NULL
         RETURNING twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                   discord_user_id AS discordUserId,
                   discord_display_name AS discordDisplayName,
                   in_game_name AS inGameName`,
      )
      .bind(inGameName, epoch(input.changedAt), normalized)
      .first<UserMappingRow>();
    if (row !== null) return { outcome: "updated", entry: directoryEntry(row) };
    const entry = await this.findUserMappingByTwitchLogin(normalized);
    return { outcome: "stale", ...(entry === undefined ? {} : { entry }) };
  }

  observeTwitchIdentity(input: {
    twitchLogin: string;
    twitchUserId: string;
    observedAt: Date;
  }): Promise<void> {
    return this.identities.observe(input);
  }

  async markBoardDirty(changedAt: Date): Promise<number> {
    const row = await this.database
      .prepare(
        `INSERT INTO community_state
           (community_id, board_dirty_version, created_at, updated_at)
         VALUES ('butcoffee', 1, ?, ?)
         ON CONFLICT(community_id) DO UPDATE SET
           board_dirty_version = community_state.board_dirty_version + 1,
           board_page_number = 1, board_page_direction = 0,
           board_page_lane = 0, board_page_key = 0, board_page_id = 0,
           updated_at = excluded.updated_at
         RETURNING board_dirty_version AS dirtyVersion`,
      )
      .bind(epoch(changedAt), epoch(changedAt))
      .first<{ dirtyVersion: number }>();
    if (row === null) throw new RepositoryInvariantError("the board state is unavailable");
    return Number(row.dirtyVersion);
  }

  async acquireBoardDrainLease(input: {
    token: string;
    changedAt: Date;
    createIfMissing: boolean;
  }): Promise<BoardDrainLease | undefined> {
    const timestamp = epoch(input.changedAt);
    const projection = `RETURNING board_dirty_version AS dirtyVersion,
                                  board_rendered_version AS renderedVersion,
                                  board_lease_token AS token,
                                  staff_board_message_id AS canonicalMessageId`;
    const statement = input.createIfMissing
      ? this.database
          .prepare(
            `INSERT INTO community_state
               (community_id, board_lease_token, board_lease_until, created_at, updated_at)
             VALUES ('butcoffee', ?, ?, ?, ?)
             ON CONFLICT(community_id) DO UPDATE SET
               board_lease_token = excluded.board_lease_token,
               board_lease_until = excluded.board_lease_until,
               updated_at = excluded.updated_at
             WHERE (community_state.board_dirty_version > community_state.board_rendered_version
                    OR community_state.staff_board_message_id IS NULL)
               AND (community_state.board_lease_until <= ?
                    OR community_state.board_lease_token = ?)
             ${projection}`,
          )
          .bind(
            input.token,
            timestamp + BOARD_DRAIN_LEASE_MS,
            timestamp,
            timestamp,
            timestamp,
            input.token,
          )
      : this.database
          .prepare(
            `UPDATE community_state
             SET board_lease_token = ?, board_lease_until = ?, updated_at = ?
             WHERE community_id = 'butcoffee'
               AND board_dirty_version > board_rendered_version
               AND staff_board_message_id IS NOT NULL
               AND (board_lease_until <= ? OR board_lease_token = ?)
             ${projection}`,
          )
          .bind(input.token, timestamp + BOARD_DRAIN_LEASE_MS, timestamp, timestamp, input.token);
    const row = await statement.first<{
      dirtyVersion: number;
      renderedVersion: number;
      token: string;
      canonicalMessageId: string | null;
    }>();
    return row === null
      ? undefined
      : {
          dirtyVersion: Number(row.dirtyVersion),
          renderedVersion: Number(row.renderedVersion),
          token: row.token,
          ...(row.canonicalMessageId === null
            ? {}
            : { canonicalMessageId: row.canonicalMessageId }),
        };
  }

  async completeBoardDrain(input: {
    token: string;
    renderedVersion: number;
    expectedMessageId: string | null;
    messageId?: string;
    changedAt: Date;
  }): Promise<{
    applied: boolean;
    current: boolean;
    hasMore: boolean;
    canonicalMessageId?: string;
  }> {
    const row = await this.database
      .prepare(
        `UPDATE community_state
         SET board_rendered_version = max(board_rendered_version, ?),
             staff_board_message_id = coalesce(?, staff_board_message_id),
             board_lease_until = 0, board_lease_token = NULL, updated_at = ?
         WHERE community_id = 'butcoffee' AND board_lease_token = ?
           AND ((? IS NULL AND staff_board_message_id IS NULL)
                OR staff_board_message_id = ?)
         RETURNING board_dirty_version = ? AS current,
                   board_dirty_version > board_rendered_version AS hasMore,
                   staff_board_message_id AS canonicalMessageId`,
      )
      .bind(
        input.renderedVersion,
        input.messageId ?? null,
        epoch(input.changedAt),
        input.token,
        input.expectedMessageId,
        input.expectedMessageId,
        input.renderedVersion,
      )
      .first<{ current: number; hasMore: number; canonicalMessageId: string | null }>();
    return {
      applied: row !== null,
      current: Number(row?.current ?? 0) === 1,
      hasMore: Number(row?.hasMore ?? 0) === 1,
      ...(row?.canonicalMessageId == null ? {} : { canonicalMessageId: row.canonicalMessageId }),
    };
  }

  async getCanonicalBoardMessageId(): Promise<string | undefined> {
    const row = await this.database
      .prepare(
        `SELECT staff_board_message_id AS canonicalMessageId
         FROM community_state WHERE community_id = 'butcoffee'`,
      )
      .first<{ canonicalMessageId: string | null }>();
    return row?.canonicalMessageId ?? undefined;
  }

  async releaseBoardDrainLease(token: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE community_state SET board_lease_until = 0, board_lease_token = NULL
         WHERE community_id = 'butcoffee' AND board_lease_token = ?`,
      )
      .bind(token)
      .run();
  }

  linkDiscordToTwitch(input: {
    twitchLogin: string;
    discordUserId: string;
    discordDisplayName?: string;
    inGameName?: string;
    linkedAt: Date;
    canReplaceDiscordLink?: boolean;
  }): Promise<void> {
    const twitchLogin = normalizeTwitchLogin(input.twitchLogin);
    if (twitchLogin === undefined) throw new RepositoryInvariantError("Enter a valid Twitch name.");
    return this.database
      .batch([
        ...(input.canReplaceDiscordLink === true
          ? []
          : [this.identities.discordAttachmentGuard(twitchLogin, input.discordUserId)]),
        ...this.identities.mappingStatements({
          twitchLogin,
          discordUserId: input.discordUserId,
          ...(input.discordDisplayName === undefined
            ? {}
            : { discordDisplayName: input.discordDisplayName }),
          ...(input.inGameName === undefined ? {} : { inGameName: input.inGameName }),
          timestamp: epoch(input.linkedAt),
        }),
      ])
      .then(() => undefined)
      .catch(rethrowDiscordAttachmentConflict);
  }

  async claimTwitchCommand(input: {
    deliveryId: string;
    eventType: string;
    receivedAt: Date;
    claimedAt: Date;
  }): Promise<TwitchCommandClaim> {
    const existing = await this.findTwitchCommand(input.deliveryId);
    const claimTimestamp = epoch(input.claimedAt);
    if (existing?.outcome === "ready") return existing;
    if (
      existing?.outcome === "processing" &&
      existing.processingUntil !== null &&
      existing.processingUntil > claimTimestamp
    ) {
      return { outcome: "processing" };
    }
    const claimToken = crypto.randomUUID();
    if (existing?.outcome === "processing") {
      const reclaimed = await this.database
        .prepare(
          `UPDATE event_receipts
           SET twitch_processing_token = ?, twitch_processing_until = ?
           WHERE platform = 1 AND delivery_id = ? AND reply_status IS NULL
             AND twitch_processing_until <= ?
           RETURNING twitch_processing_token AS claimToken`,
        )
        .bind(
          claimToken,
          claimTimestamp + TWITCH_COMMAND_CLAIM_MS,
          input.deliveryId,
          claimTimestamp,
        )
        .first<{ claimToken: string }>();
      return reclaimed === null
        ? { outcome: "processing" }
        : { outcome: "claimed", claimToken: reclaimed.claimToken };
    }
    const inserted = await this.database
      .prepare(
        `INSERT INTO event_receipts
         (platform, delivery_id, event_type, received_at,
          twitch_processing_until, twitch_processing_token)
         VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, delivery_id) DO NOTHING
         RETURNING twitch_processing_token AS claimToken`,
      )
      .bind(
        input.deliveryId,
        input.eventType,
        epoch(input.receivedAt),
        claimTimestamp + TWITCH_COMMAND_CLAIM_MS,
        claimToken,
      )
      .first<{ claimToken: string }>();
    if (inserted !== null) return { outcome: "claimed", claimToken: inserted.claimToken };
    return (await this.findTwitchCommand(input.deliveryId)) ?? { outcome: "processing" };
  }

  async findTwitchCommand(
    deliveryId: string,
  ): Promise<
    | { outcome: "processing"; processingUntil: number | null }
    | { outcome: "ready"; receipt: TwitchReplyReceipt }
    | undefined
  > {
    const row = await this.database
      .prepare(
        `SELECT twitch_reply_text AS replyText, twitch_reply_to_message_id AS replyToMessageId,
              CASE reply_status WHEN 0 THEN 'pending' WHEN 1 THEN 'sent'
                                WHEN 2 THEN 'failed' END AS replyStatus,
              twitch_processing_until AS processingUntil,
              twitch_processing_token AS processingToken,
              twitch_send_token AS sendToken
       FROM event_receipts WHERE platform = 1 AND delivery_id = ?`,
      )
      .bind(deliveryId)
      .first<TwitchReceiptRow>();
    if (row === null) return undefined;
    if (row.replyText === null || row.replyStatus === null) {
      return { outcome: "processing", processingUntil: row.processingUntil };
    }
    return { outcome: "ready", receipt: twitchReplyReceipt(row) };
  }

  async completeTwitchCommand(input: {
    deliveryId: string;
    claimToken: string;
    replyText: string;
    replyToMessageId?: string;
  }): Promise<TwitchReplyDeliveryClaim> {
    // Fence the first send in the same write as command completion. Retries still claim separately.
    const sendToken = crypto.randomUUID();
    const row = await this.database
      .prepare(
        `UPDATE event_receipts
         SET twitch_reply_text = ?, twitch_reply_to_message_id = ?, reply_status = 0,
             twitch_processing_until = NULL, twitch_processing_token = NULL,twitch_send_token=?
         WHERE platform = 1 AND delivery_id = ? AND reply_status IS NULL
           AND twitch_processing_token = ?
         RETURNING twitch_reply_text AS replyText,
                   twitch_reply_to_message_id AS replyToMessageId,
                   'pending' AS replyStatus,
                   twitch_processing_until AS processingUntil,
                   twitch_processing_token AS processingToken,
                   twitch_send_token AS sendToken`,
      )
      .bind(
        input.replyText,
        input.replyToMessageId ?? null,
        sendToken,
        input.deliveryId,
        input.claimToken,
      )
      .first<TwitchReceiptRow>();
    if (row === null) {
      throw new RepositoryInvariantError("The Twitch command processing claim expired.");
    }
    return { sendToken, receipt: twitchReplyReceipt(row) };
  }

  async releaseTwitchCommand(deliveryId: string, claimToken: string): Promise<void> {
    await this.database
      .prepare(
        `DELETE FROM event_receipts
         WHERE platform = 1 AND delivery_id = ? AND reply_status IS NULL
           AND twitch_processing_token = ?`,
      )
      .bind(deliveryId, claimToken)
      .run();
  }

  async claimTwitchReplyDelivery(
    deliveryId: string,
  ): Promise<TwitchReplyDeliveryClaim | undefined> {
    const sendToken = crypto.randomUUID();
    const row = await this.database
      .prepare(
        `UPDATE event_receipts SET twitch_send_token = ?
         WHERE platform = 1 AND delivery_id = ? AND reply_status IN (0, 2)
           AND twitch_send_token IS NULL AND twitch_reply_text IS NOT NULL
         RETURNING twitch_reply_text AS replyText,
                   twitch_reply_to_message_id AS replyToMessageId,
                   CASE reply_status WHEN 0 THEN 'pending' ELSE 'failed' END AS replyStatus,
                   twitch_processing_until AS processingUntil,
                   twitch_processing_token AS processingToken,
                   twitch_send_token AS sendToken`,
      )
      .bind(sendToken, deliveryId)
      .first<TwitchReceiptRow>();
    return row === null ? undefined : { sendToken, receipt: twitchReplyReceipt(row) };
  }

  async markTwitchReplySent(
    deliveryId: string,
    sendToken: string,
    platformMessageId: string,
  ): Promise<void> {
    await this.database
      .prepare(
        `UPDATE event_receipts SET reply_status = 1, reply_attempts = reply_attempts + 1,
         platform_message_id = ?, last_error_code = NULL, twitch_send_token = NULL
         WHERE platform = 1 AND delivery_id = ? AND twitch_send_token = ?`,
      )
      .bind(platformMessageId, deliveryId, sendToken)
      .run();
  }

  async markTwitchReplyFailed(
    deliveryId: string,
    sendToken: string,
    errorCode: string,
  ): Promise<void> {
    await this.database
      .prepare(
        `UPDATE event_receipts SET reply_status = 2, reply_attempts = reply_attempts + 1,
         last_error_code = ?, twitch_send_token = NULL
         WHERE platform = 1 AND delivery_id = ? AND twitch_send_token = ?`,
      )
      .bind(errorCode, deliveryId, sendToken)
      .run();
  }

  async markTwitchReplyAmbiguous(
    deliveryId: string,
    sendToken: string,
    errorCode: string,
  ): Promise<void> {
    await this.database
      .prepare(
        `UPDATE event_receipts SET reply_attempts = reply_attempts + 1,
         last_error_code = ?
         WHERE platform = 1 AND delivery_id = ? AND twitch_send_token = ?`,
      )
      .bind(errorCode, deliveryId, sendToken)
      .run();
  }

  async claimDiscordMutation(
    deliveryId: string,
    eventType: string,
    receivedAt: Date,
    claimedAt: Date,
  ): Promise<string | undefined> {
    const receivedTimestamp = epoch(receivedAt);
    const claimTimestamp = epoch(claimedAt);
    const claimToken = crypto.randomUUID();
    const row = await this.database
      .prepare(
        `INSERT INTO event_receipts
           (platform, delivery_id, event_type, received_at,
            discord_mutation_status, discord_claim_until, discord_claim_token)
         VALUES (0, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(platform, delivery_id) DO UPDATE SET
           event_type = excluded.event_type,
           discord_mutation_status = 0,
           discord_claim_until = excluded.discord_claim_until,
           discord_claim_token = excluded.discord_claim_token
         WHERE event_receipts.discord_mutation_status = 0
           AND event_receipts.discord_claim_until <= ?
         RETURNING discord_claim_token AS claimToken`,
      )
      .bind(
        deliveryId,
        eventType,
        receivedTimestamp,
        claimTimestamp + DISCORD_MUTATION_CLAIM_MS,
        claimToken,
        claimTimestamp,
      )
      .first<{ claimToken: string }>();
    return row?.claimToken;
  }

  async completeDiscordMutation(deliveryId: string, claimToken: string): Promise<void> {
    await this.database
      .prepare(
        `UPDATE event_receipts
         SET discord_mutation_status = 1, discord_claim_until = NULL,
             discord_claim_token = NULL
         WHERE platform = 0 AND delivery_id = ? AND discord_mutation_status = 0
           AND discord_claim_token = ?`,
      )
      .bind(deliveryId, claimToken)
      .run();
  }

  async releaseDiscordMutation(deliveryId: string, claimToken: string): Promise<void> {
    await this.database
      .prepare(
        `DELETE FROM event_receipts
         WHERE platform = 0 AND delivery_id = ? AND discord_mutation_status = 0
           AND discord_claim_token = ?`,
      )
      .bind(deliveryId, claimToken)
      .run();
  }

  async maintainExpiredReceipts(now: Date): Promise<{ ran: boolean; deleted: number }> {
    const timestamp = epoch(now);
    const lease = await this.database
      .prepare(
        `UPDATE community_state
         SET receipt_cleanup_after = ?, updated_at = ?
         WHERE community_id = 'butcoffee' AND receipt_cleanup_after <= ?
         RETURNING receipt_cleanup_after`,
      )
      .bind(timestamp + RECEIPT_CLEANUP_INTERVAL_MS, timestamp, timestamp)
      .first<{ receiptCleanupAfter: number }>();
    if (lease === null) return { ran: false, deleted: 0 };
    const result = await this.database
      .prepare(
        `DELETE FROM event_receipts WHERE (platform, delivery_id) IN (
           SELECT platform, delivery_id FROM event_receipts WHERE received_at < ?
           ORDER BY received_at, platform, delivery_id LIMIT ?
         )`,
      )
      .bind(timestamp - RECEIPT_TTL_MS, RECEIPT_CLEANUP_BATCH_SIZE)
      .run();
    return { ran: true, deleted: Number(result.meta.changes ?? 0) };
  }

  async getDiagnostics(): Promise<{
    hasLegacyUnassignedRequests: boolean;
    tableCount: number;
    requestCount: number;
    stableIdentityRepairCount: number;
  }> {
    const results = await this.database.batch([
      this.database.prepare(
        `SELECT count(*) AS count FROM pragma_table_list WHERE schema='main' AND type = 'table'
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`,
      ),
      this.database.prepare(
        `SELECT statistics.submitted_requests AS count,
                state.stable_identity_repair_count AS stableIdentityRepairCount
         FROM staff_statistics_summary AS statistics
         JOIN community_state AS state ON state.community_id = 'butcoffee'
         WHERE statistics.singleton = 1`,
      ),
      this.database.prepare(`SELECT EXISTS(SELECT 1 FROM help_requests WHERE state = 0) AS count`),
    ]);
    const count = (index: number) =>
      Number((results[index]?.results[0] as { count?: number } | undefined)?.count ?? 0);
    return {
      tableCount: count(0),
      requestCount: count(1),
      stableIdentityRepairCount: Number(
        (results[1]?.results[0] as { stableIdentityRepairCount?: number } | undefined)
          ?.stableIdentityRepairCount ?? 0,
      ),
      hasLegacyUnassignedRequests: count(2) === 1,
    };
  }
}
