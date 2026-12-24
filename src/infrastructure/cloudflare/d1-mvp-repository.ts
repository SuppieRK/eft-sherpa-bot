import { type GameMode, gameModeCode, gameModeLabel } from "../../domain/game-mode";
import { resolveTarkovMap } from "../../domain/maps/catalog";
import type { QueueCaller, QueueFacts, QueueQueryRepository } from "../../domain/queue-queries";
import {
  type CreateHelpRequest,
  type CreateHelpRequestOutcome,
  RepositoryInvariantError,
} from "../../domain/sherpa-repository";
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
import { directoryKey, isRetiredLogin } from "../../domain/user-identity";
import { bookingContact, hasOpenBooking, openBookings, seenSince } from "./viewer-sql";
import {
  D1IdentityTransitions,
  type LoginResolver,
  verifiedMapping,
  type UserMappingRow,
} from "./d1-identity-transitions";

const PLATFORM = { discord: 0, twitch: 1 } as const;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1_000;
const RECEIPT_CLEANUP_BATCH_SIZE = 100;
const RECEIPT_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;
const DISCORD_MUTATION_CLAIM_MS = 5 * 60 * 1_000;
const TWITCH_COMMAND_CLAIM_MS = 2 * 60 * 1_000;
interface SelectedRequestRow {
  createdAt: number;
  sourceDeliveryId: string;
  sourcePlatform: number;
}

function directoryEntry(row: UserMappingRow): StaffUserDirectoryEntry {
  return {
    twitchLogin: row.twitchLogin,
    twitchIdentityObserved: row.twitchUserId !== null,
    ...(row.verifiedAt == null ? {} : { linkVerified: true }),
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
  creditedLeaderCount: number;
}

type LeaderStatisticRow = StaffLeaderStatistic;

interface TwitchReceiptRow {
  replyText: string | null;
  replyToMessageId: string | null;
  replyStatus: "pending" | "sent" | "failed" | null;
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

interface QueueSelectionRow {
  leaderLogin: string | null;
  leaderDiscordUserId: string | null;
  gameMode: GameMode;
  mapId: string;
}
interface AssignmentChange {
  action: "take" | "release" | "complete" | "cancel" | "withdraw";
  requestId: number;
  revision: number;
  actor: string;
  streamer: boolean;
  now: number;
  messageId?: string;
}

function epoch(date: Date): number {
  return date.getTime();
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

  constructor(
    private readonly database: D1Database,
    resolveLogin?: LoginResolver,
  ) {
    this.identities = new D1IdentityTransitions(database, resolveLogin);
  }

  async createRequest(input: CreateHelpRequest): Promise<CreateHelpRequestOutcome | undefined> {
    const { discordUserId, sourceDeliveryId, inGameName, mapId } = input;
    const timestamp = epoch(input.observedAt);
    const mode = gameModeCode(input.gameMode);
    const db = this.database;
    // Resolve the verified owner inside the batch. A reset after the form opened
    // must prevent every write, including the activity update.
    const [, inserted, selected] = await db.batch<SelectedRequestRow>([
      db
        .prepare(`UPDATE user_mappings
        SET discord_display_name=coalesce(?1,discord_display_name),in_game_name=?2,updated_at=max(updated_at,?3)
        WHERE discord_user_id=?4 AND ${verifiedMapping} AND
          ((?1 IS NOT NULL AND discord_display_name IS NOT ?1) OR in_game_name IS NOT ?2)`)
        .bind(input.discordDisplayName ?? null, inGameName, timestamp, discordUserId),
      db
        .prepare(`INSERT OR IGNORE INTO help_requests
        (source_platform,source_delivery_id,discord_user_id,twitch_user_id,twitch_login,
         in_game_name,game_mode,map_id,objective,notes,state,created_at,updated_at,board_visible)
        SELECT 0,?1,discord_user_id,twitch_user_id,twitch_login,in_game_name,?2,?3,?4,?5,1,?6,?6,1
        FROM user_mappings WHERE discord_user_id=?7 AND ${verifiedMapping}`)
        .bind(
          sourceDeliveryId,
          mode,
          mapId,
          input.objective,
          input.notes ?? null,
          timestamp,
          discordUserId,
        ),
      // Skip the lookup after a successful insert. SELECT preserves changes() for the activity write.
      // A replay of a closed booking wins over a newer booking on the same map.
      // Keep both indexed fallbacks for bookings made before account verification.
      db
        .prepare(`SELECT created_at AS createdAt,source_platform AS sourcePlatform,
          source_delivery_id AS sourceDeliveryId FROM help_requests WHERE id=iif(changes()=0,(SELECT coalesce(
          (SELECT id FROM help_requests WHERE source_platform=0 AND source_delivery_id=?1),
          (SELECT id FROM help_requests WHERE twitch_user_id=u.twitch_user_id
            AND game_mode=?2 AND map_id=?3 AND state IN (0,1)),
          (SELECT id FROM help_requests WHERE twitch_login=u.twitch_login
            AND game_mode=?2 AND map_id=?3 AND (CASE WHEN state IN (0,1) THEN 1 END)=1))
        FROM user_mappings u WHERE discord_user_id=?4 AND ${verifiedMapping}),NULL)`)
        .bind(sourceDeliveryId, mode, mapId, discordUserId),
      db
        .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at)
        SELECT 0,?1,?2 WHERE changes()=1 OR (
          EXISTS(SELECT 1 FROM user_mappings WHERE discord_user_id=?1 AND ${verifiedMapping})
          AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=0 AND source_delivery_id=?3))
        ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at,expiry_processed=NULL
        WHERE last_active_at<=excluded.last_active_at`)
        .bind(discordUserId, timestamp, sourceDeliveryId),
    ]);
    if (inserted?.meta.changes) return { outcome: "created" };
    const request = selected?.results[0];
    if (!request) return undefined;
    if (request.sourcePlatform === 0 && request.sourceDeliveryId === sourceDeliveryId)
      return { outcome: "duplicate_delivery" };
    return { outcome: "already_active", createdAt: request.createdAt };
  }

  async getQueueFacts(caller: QueueCaller): Promise<QueueFacts> {
    const { results: bookings } = await this.database
      .prepare(`
      SELECT r.map_id AS mapId, r.taken_by_discord_user_id AS leaderDiscordUserId,
        CASE WHEN ?1=1 AND r.taken_by_discord_user_id IS NOT NULL THEN (SELECT twitch_login FROM user_mappings WHERE discord_user_id=r.taken_by_discord_user_id AND twitch_link_verified_at IS NOT NULL) END AS leaderLogin,
        CASE r.game_mode WHEN 0 THEN 'pvp-seasonal' WHEN 1 THEN 'pvp' ELSE 'pve' END AS gameMode
      FROM (${openBookings("id,map_id,game_mode,created_at,taken_by_discord_user_id", "?1", "?2")}) r
      ORDER BY r.taken_by_discord_user_id IS NULL,r.created_at,r.id LIMIT 39`)
      .bind(PLATFORM[caller.platform], caller.userId)
      .all<QueueSelectionRow>();
    const selected = bookings.shift();
    if (!selected) return {};
    const common = {
      gameMode: selected.gameMode,
      mapName: resolveTarkovMap(selected.mapId)?.name ?? selected.mapId,
      otherActiveModeMapNames: bookings.map(
        (row) =>
          `${gameModeLabel(row.gameMode)} · ${resolveTarkovMap(row.mapId)?.name ?? row.mapId}`,
      ),
    };
    if (selected.leaderDiscordUserId !== null)
      return {
        caller: {
          ...common,
          leaderDiscordUserId: selected.leaderDiscordUserId,
          ...(selected.leaderLogin && !isRetiredLogin(selected.leaderLogin)
            ? { leaderLogin: selected.leaderLogin }
            : {}),
        },
      };
    return { caller: common };
  }

  async removeOpenRequest(input: {
    streamer: boolean;
    requestId: number;
    mode: number;
    revision: number;
    now: number;
  }) {
    if (!input.streamer) return false;
    const result = await this.database
      .prepare(`UPDATE help_requests SET state=3,board_visible=NULL,taken_by_discord_user_id=NULL,
        action_revision=coalesce(action_revision,0)+1,updated_at=?
        WHERE id=? AND game_mode=? AND coalesce(action_revision,0)=? AND state IN (0,1)`)
      .bind(input.now, input.requestId, input.mode, input.revision)
      .run();
    return result.meta.changes > 0;
  }

  private async cancelRequest(input: AssignmentChange) {
    const { actor, requestId, revision, now, action } = input;
    if (action !== "withdraw" && action !== "cancel") return false;
    const permission = {
      withdraw: `${bookingContact("help_requests")}=?4`,
      cancel: "taken_by_discord_user_id IS NOT NULL AND (taken_by_discord_user_id=?4 OR ?5)",
    }[action];
    const change = this.database
      .prepare(`UPDATE help_requests SET state=3,board_visible=NULL,taken_by_discord_user_id=NULL,
        action_revision=coalesce(action_revision,0)+1,updated_at=?1
        WHERE id=?2 AND state IN (0,1) AND coalesce(action_revision,0)=?3 AND ${permission}`)
      .bind(
        now,
        requestId,
        revision,
        actor,
        ...(action === "cancel" ? [Number(input.streamer)] : []),
      );
    const statements = [change];
    if (action === "withdraw") {
      // Observe the confirmation only if the requester still has another open booking.
      statements.push(
        this.database
          .prepare(`INSERT INTO recent_activity(platform,user_id,last_active_at)
          SELECT 0,?1,?2 WHERE changes()=1 AND ${hasOpenBooking("0", "?1")}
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
    if (input.action === "withdraw" || input.action === "cancel") return this.cancelRequest(input);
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
      .prepare(`/* d1:assignment.take */ UPDATE help_requests SET taken_by_discord_user_id=?,
      action_revision=coalesce(action_revision,0)+1,state=1,updated_at=?
      WHERE id=? AND state IN (0,1) AND coalesce(action_revision,0)=?
        AND (${bookingContact("help_requests")} IS NOT NULL OR (? AND twitch_login NOT GLOB 'retired-*'))
        AND NOT EXISTS(SELECT 1 FROM individually_busy WHERE request_id=help_requests.id)
        AND EXISTS(SELECT 1 FROM activity_board_messages b WHERE b.game_mode=help_requests.game_mode AND b.message_id IS coalesce(?,b.message_id))`)
      .bind(actor, now, requestId, revision, Number(input.streamer), input.messageId ?? null);
    try {
      const result = await change.run();
      return Number(result?.meta.changes) > 0;
    } catch (error) {
      if (error instanceof Error && error.message.includes("sherpa at capacity"))
        return "at_capacity";
      throw error;
    }
  }

  private async releaseRequest(input: AssignmentChange) {
    const { actor, requestId, revision, now } = input;
    const result = await this.database
      .prepare(`UPDATE help_requests SET taken_by_discord_user_id=NULL,
        board_visible=iif(${seenSince("help_requests", "?1-3600000")},1,NULL),
        action_revision=coalesce(action_revision,0)+1,updated_at=?1
        WHERE id=? AND state=1 AND coalesce(action_revision,0)=?
          AND taken_by_discord_user_id IS NOT NULL AND (taken_by_discord_user_id=? OR ?)`)
      .bind(now, requestId, revision, actor, Number(input.streamer))
      .run();
    return result.meta.changes > 0;
  }

  async getStaffStatistics(): Promise<StaffStatistics> {
    const results = await this.database.batch([
      this.database.prepare(
        `SELECT submitted_requests AS submittedRequests,
                helped_requests AS helpedRequests,
                open_requests AS openRequests,
                canceled_requests AS canceledRequests,
                credited_leader_count AS creditedLeaderCount
         FROM staff_statistics_summary WHERE singleton = 1`,
      ),
      this.database.prepare(
        `SELECT discord_user_id AS discordUserId,
                helped_requests AS helpedRequests
         FROM staff_leader_statistics
         ORDER BY helped_requests DESC, discord_user_id ASC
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
      leaders: leaders.map((leader) => ({
        discordUserId: leader.discordUserId,
        helpedRequests: Number(leader.helpedRequests),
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
              in_game_name AS inGameName,twitch_link_verified_at AS verifiedAt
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
    const entries = selected.map(directoryEntry);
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
    const normalized = directoryKey(twitchLogin);
    if (normalized === undefined) return undefined;
    const row = await this.database
      .prepare(
        `SELECT twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
                in_game_name AS inGameName,twitch_link_verified_at AS verifiedAt FROM user_mappings WHERE twitch_login = ?`,
      )
      .bind(normalized)
      .first<UserMappingRow>();
    return row === null ? undefined : directoryEntry(row);
  }

  async completeMissingInGameNameAndGet(input: {
    expectedTwitchId: string | null;
    correct: boolean;
    twitchLogin: string;
    inGameName: string;
    changedAt: Date;
  }): Promise<{ outcome: "updated" | "stale"; entry?: StaffUserDirectoryEntry }> {
    const normalized = directoryKey(input.twitchLogin);
    const inGameName = input.inGameName.trim();
    if (normalized === undefined || inGameName.length < 1 || inGameName.length > 64) {
      return { outcome: "stale" };
    }
    const row = await this.database
      .prepare(
        `UPDATE user_mappings SET in_game_name = ?, updated_at = ?
         WHERE twitch_login = ? AND twitch_user_id IS ? AND in_game_name IS ?
         RETURNING twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
                   discord_user_id AS discordUserId,
                   discord_display_name AS discordDisplayName,
                   in_game_name AS inGameName,twitch_link_verified_at AS verifiedAt`,
      )
      .bind(
        inGameName,
        epoch(input.changedAt),
        normalized,
        input.expectedTwitchId,
        input.correct ? normalized : null,
      )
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

  async claimTwitchCommand(input: {
    deliveryId: string;
    eventType: string;
    receivedAt: Date;
    claimedAt: Date;
  }): Promise<TwitchCommandClaim> {
    const claimTimestamp = epoch(input.claimedAt);
    const claimToken = crypto.randomUUID();
    // Claim new and expired deliveries in one write. Look at the receipt only on a replay.
    const claimed = await this.database
      .prepare(
        `INSERT INTO event_receipts
         (platform, delivery_id, event_type, received_at,
          twitch_processing_until, twitch_processing_token)
         VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(platform, delivery_id) DO UPDATE SET
           twitch_processing_token = excluded.twitch_processing_token,
           twitch_processing_until = excluded.twitch_processing_until
         WHERE reply_status IS NULL AND twitch_processing_until <= ?
         RETURNING twitch_processing_token AS claimToken`,
      )
      .bind(
        input.deliveryId,
        input.eventType,
        epoch(input.receivedAt),
        claimTimestamp + TWITCH_COMMAND_CLAIM_MS,
        claimToken,
        claimTimestamp,
      )
      .first<{ claimToken: string }>();
    if (claimed !== null) return { outcome: "claimed", claimToken: claimed.claimToken };
    const existing = await this.findTwitchCommand(input.deliveryId);
    return existing?.outcome === "ready" ? existing : { outcome: "processing" };
  }

  async findTwitchCommand(
    deliveryId: string,
  ): Promise<
    { outcome: "processing" } | { outcome: "ready"; receipt: TwitchReplyReceipt } | undefined
  > {
    const row = await this.database
      .prepare(
        `SELECT twitch_reply_text AS replyText, twitch_reply_to_message_id AS replyToMessageId,
              CASE reply_status WHEN 0 THEN 'pending' WHEN 1 THEN 'sent'
                                WHEN 2 THEN 'failed' END AS replyStatus,
              twitch_send_token AS sendToken
       FROM event_receipts WHERE platform = 1 AND delivery_id = ?`,
      )
      .bind(deliveryId)
      .first<TwitchReceiptRow>();
    if (row === null) return undefined;
    if (row.replyText === null || row.replyStatus === null) {
      return { outcome: "processing" };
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
        `DELETE FROM event_receipts WHERE (received_at,platform,delivery_id)<=(
           SELECT * FROM (SELECT received_at,platform,delivery_id FROM event_receipts WHERE received_at<?1
             ORDER BY received_at,platform,delivery_id LIMIT 1 OFFSET ?2-1)
           UNION ALL SELECT ?1,-1,'' LIMIT 1)`,
      )
      .bind(timestamp - RECEIPT_TTL_MS, RECEIPT_CLEANUP_BATCH_SIZE)
      .run();
    return { ran: true, deleted: Number(result.meta.changes ?? 0) };
  }

  async getDiagnostics(): Promise<{
    tableCount: number;
    requestOnly: boolean;
    requestCount: number;
    stableIdentityRepairCount: number;
  }> {
    const results = await this.database.batch([
      this.database.prepare(
        `SELECT count(*) FILTER(WHERE type='table') AS count,
          count(*) FILTER(WHERE type='view' AND name='assigned_sources')=1
          AND count(*) FILTER(WHERE name='raid_groups')=0 AS requestOnly
          FROM pragma_table_list WHERE schema='main'
         AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name <> 'd1_migrations'`,
      ),
      this.database.prepare(
        `SELECT statistics.submitted_requests AS count,
                state.stable_identity_repair_count AS stableIdentityRepairCount
         FROM staff_statistics_summary AS statistics
         JOIN community_state AS state ON state.community_id = 'butcoffee'
         WHERE statistics.singleton = 1`,
      ),
    ]);
    const count = (index: number) =>
      Number((results[index]?.results[0] as { count?: number } | undefined)?.count ?? 0);
    return {
      tableCount: count(0),
      requestOnly:
        (results[0]?.results[0] as { requestOnly?: number } | undefined)?.requestOnly === 1,
      requestCount: count(1),
      stableIdentityRepairCount: Number(
        (results[1]?.results[0] as { stableIdentityRepairCount?: number } | undefined)
          ?.stableIdentityRepairCount ?? 0,
      ),
    };
  }
}
