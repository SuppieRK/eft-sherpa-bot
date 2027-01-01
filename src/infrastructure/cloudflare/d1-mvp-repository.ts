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

const atLimit = `EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=?1 AND state=1 LIMIT 1 OFFSET 9)`;
const RECEIPT_TTL_MS = 24 * 60 * 60 * 1_000;
const RECEIPT_CLEANUP_BATCH_SIZE = 100;
const RECEIPT_CLEANUP_INTERVAL_MS = 15 * 60 * 1_000;
const DISCORD_MUTATION_CLAIM_MS = 5 * 60 * 1_000;
const TWITCH_COMMAND_CLAIM_MS = 2 * 60 * 1_000;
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
  runs: number;
  leaderLogin: string | null;
  leaderDiscordUserId: string | null;
  gameMode: GameMode;
  mapId: string;
}
function runLabel(row: QueueSelectionRow) {
  const name = resolveTarkovMap(row.mapId)?.name ?? row.mapId;
  return row.runs > 1 ? `${name} ×${row.runs}` : name;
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

export class D1MvpRepository implements QueueQueryRepository, StaffStatisticsRepository {
  constructor(private readonly database: D1Database) {}
  bookingForm(owner: string) {
    return this.database
      .prepare(`SELECT ${atLimit} AS full,
 (SELECT in_game_name FROM help_requests WHERE discord_user_id=?1 ORDER BY created_at DESC,id DESC LIMIT 1) name`)
      .bind(owner)
      .first<{ full: number; name: string | null }>();
  }
  async createRequest(input: CreateHelpRequest): Promise<CreateHelpRequestOutcome> {
    const { discordUserId: owner, sourceDeliveryId: delivery } = input;
    const at = epoch(input.observedAt);
    const db = this.database;
    // A replay cannot create a profile after a transfer. The cap and the offer
    // are decided inside the same transaction as the booking.
    const [, inserted, prompt] = await db.batch([
      db
        .prepare(`INSERT INTO users(discord_user_id,discord_display_name,last_active_at)
 SELECT ?1,?2,?3 WHERE NOT EXISTS(SELECT 1 FROM help_requests WHERE source_delivery_id=?4) AND NOT ${atLimit}
 ON CONFLICT(discord_user_id) DO UPDATE SET discord_display_name=coalesce(?2,discord_display_name),
 last_active_at=max(coalesce(last_active_at,0),?3),expiry_processed=NULL`)
        .bind(owner, input.discordDisplayName ?? null, at, delivery),
      db
        .prepare(`INSERT INTO help_requests(discord_user_id,source_delivery_id,in_game_name,game_mode,map_id,objective,notes,created_at,updated_at,board_visible)
 SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?8,iif(EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=?1 AND state=1 AND taken_by_discord_user_id IS NOT NULL),NULL,1)
 WHERE changes()=1`)
        .bind(
          owner,
          delivery,
          input.inGameName,
          gameModeCode(input.gameMode),
          input.mapId,
          input.objective,
          input.notes ?? null,
          at,
        ),
      db
        .prepare(
          "UPDATE users SET twitch_prompted=1 WHERE changes()=1 AND discord_user_id=? AND twitch_prompted=0 AND twitch_user_id IS NULL",
        )
        .bind(owner),
    ]);
    if (inserted?.meta.changes) return { outcome: "created", prompt: !!prompt?.meta.changes };
    const replay = await db
      .prepare("SELECT 1 FROM help_requests WHERE source_delivery_id=?")
      .bind(delivery)
      .first();
    return { outcome: replay ? "duplicate_delivery" : "full" };
  }
  async getQueueFacts(caller: QueueCaller): Promise<QueueFacts> {
    const { results: bookings } = await this.database
      .prepare(`
      SELECT r.map_id AS mapId, max(r.taken_by_discord_user_id) AS leaderDiscordUserId,count(*) runs,
        max((SELECT twitch_login FROM users WHERE discord_user_id=r.taken_by_discord_user_id)) AS leaderLogin,
 CASE r.game_mode WHEN 0 THEN 'pvp-seasonal' WHEN 1 THEN 'pvp' ELSE 'pve' END AS gameMode
      FROM help_requests r WHERE r.discord_user_id=${caller.platform === "discord" ? "?" : "(SELECT discord_user_id FROM users WHERE twitch_user_id=?)"} AND state=1
 GROUP BY game_mode,map_id
 ORDER BY leaderDiscordUserId IS NULL,min(created_at),min(id) LIMIT 39`)
      .bind(caller.userId)
      .all<QueueSelectionRow>();
    const selected = bookings.shift();
    if (!selected) return {};
    const common = {
      gameMode: selected.gameMode,
      mapName: runLabel(selected),
      otherActiveModeMapNames: bookings.map(
        (row) => `${gameModeLabel(row.gameMode)} · ${runLabel(row)}`,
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
        action_revision=action_revision+1,updated_at=?
        WHERE id=? AND game_mode=? AND action_revision=? AND state=1`)
      .bind(input.now, input.requestId, input.mode, input.revision)
      .run();
    return result.meta.changes > 0;
  }

  private async cancelRequest(input: AssignmentChange) {
    const { actor, requestId, revision, now, action } = input;
    if (action !== "withdraw" && action !== "cancel") return false;
    const permission = {
      withdraw: "discord_user_id=?4",
      cancel: "taken_by_discord_user_id IS NOT NULL AND (taken_by_discord_user_id=?4 OR ?5)",
    }[action];
    const change = this.database
      .prepare(`UPDATE help_requests SET state=3,board_visible=NULL,taken_by_discord_user_id=NULL,
        action_revision=action_revision+1,updated_at=?1
        WHERE id=?2 AND state=1 AND action_revision=?3 AND ${permission}`)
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
          .prepare(`UPDATE users SET last_active_at=?2,expiry_processed=NULL WHERE changes()=1 AND discord_user_id=?1
 AND coalesce(last_active_at,0)<?2 AND EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=?1 AND state=1)`)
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
        action_revision=action_revision+1,updated_at=?
        WHERE id=? AND state=1 AND action_revision=? AND taken_by_discord_user_id IS NOT NULL
          AND (taken_by_discord_user_id=? OR ?)`)
        .bind(now, requestId, revision, actor, Number(input.streamer))
        .run();
      return result.meta.changes > 0;
    }
    const change = this.database
      .prepare(`/* d1:assignment.take */ UPDATE help_requests SET taken_by_discord_user_id=?,board_visible=1,
      action_revision=action_revision+1,state=1,updated_at=?
      WHERE id=? AND state=1 AND action_revision=?
        AND taken_by_discord_user_id IS NULL
 AND NOT EXISTS(SELECT 1 FROM help_requests a WHERE a.discord_user_id=help_requests.discord_user_id AND a.state=1 AND a.taken_by_discord_user_id IS NOT NULL)
 AND EXISTS(SELECT 1 FROM activity_board_messages b WHERE b.game_mode=help_requests.game_mode AND b.message_id IS coalesce(?,b.message_id))`)
      .bind(actor, now, requestId, revision, input.messageId ?? null);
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
        board_visible=iif(EXISTS(SELECT 1 FROM users u WHERE u.discord_user_id=help_requests.discord_user_id AND u.last_active_at>?1-3600000),1,NULL),
        action_revision=action_revision+1,updated_at=?1
        WHERE id=? AND state=1 AND action_revision=?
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
          count(*) FILTER(WHERE type='table' AND name='users')=1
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
