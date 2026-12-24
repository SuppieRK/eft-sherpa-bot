import {
  RepositoryInvariantError,
  StableTwitchIdentityConflictError,
} from "../../domain/sherpa-repository";
import { isRetiredLogin, normalizeTwitchLogin, retiredLogin } from "../../domain/user-identity";

export const verifiedMapping =
  "twitch_link_verified_at IS NOT NULL AND twitch_user_id IS NOT NULL AND twitch_login NOT GLOB 'retired-*'";

export interface UserMappingRow {
  twitchLogin: string;
  twitchUserId: string | null;
  discordUserId: string | null;
  discordDisplayName: string | null;
  inGameName: string | null;
  twitchObservedAt?: number;
  verifiedAt?: number | null;
}

interface IdentityObservation {
  twitchLogin: string;
  twitchUserId: string;
  timestamp: number;
}

const mappingProjection = `twitch_login AS twitchLogin, twitch_user_id AS twitchUserId,
  discord_user_id AS discordUserId, discord_display_name AS discordDisplayName,
  in_game_name AS inGameName, twitch_observed_at AS twitchObservedAt,twitch_link_verified_at AS verifiedAt`;

function isOlderObservation(stable: UserMappingRow | undefined, timestamp: number): boolean {
  return stable !== undefined && Number(stable.twitchObservedAt ?? 0) > timestamp;
}

export type LoginResolver = (
  login: string,
  owner: string,
  former: string,
) => Promise<string | undefined>;

async function resolveObservation(
  input: IdentityObservation,
  stable: UserMappingRow | undefined,
  target: UserMappingRow | undefined,
  resolveLogin?: LoginResolver,
) {
  if (isOlderObservation(stable, input.timestamp)) {
    return { twitchLogin: (stable as UserMappingRow).twitchLogin, kind: "stale" as const };
  }
  if (target?.twitchUserId != null && target.twitchUserId !== input.twitchUserId) {
    if (resolveLogin && input.timestamp > Number(target.twitchObservedAt ?? 0)) {
      const login = await resolveLogin(input.twitchLogin, input.twitchUserId, target.twitchUserId);
      if (login && login !== input.twitchLogin)
        return {
          kind: "reused" as const,
          twitchLogin: input.twitchLogin,
          former: target.twitchUserId,
          login,
        };
    }
    throw new StableTwitchIdentityConflictError(
      "That Twitch login belongs to another verified Twitch identity. Staff must resolve it.",
    );
  }
  return {
    twitchLogin: input.twitchLogin,
    kind:
      stable !== undefined && stable.twitchLogin !== input.twitchLogin && target !== undefined
        ? ("merge" as const)
        : ("current" as const),
  };
}

export class D1IdentityTransitions {
  constructor(
    private readonly database: D1Database,
    private readonly resolveLogin?: LoginResolver,
  ) {}

  private reassign(input: IdentityObservation, former: string, login: string) {
    // The FK cascade keeps the previous owner's requests with that account.
    // A manual profile has no verified Twitch owner. Keep its Discord bookings
    // separate. The following guard rolls this back if either owner changed.
    const manual = retiredLogin();
    return [
      this.database
        .prepare(`UPDATE user_mappings SET twitch_login=?,updated_at=?
        WHERE twitch_login=? AND twitch_user_id IS NULL AND twitch_link_verified_at IS NULL AND updated_at<=?`)
        .bind(manual, input.timestamp, login, input.timestamp),
      this.database
        .prepare(`UPDATE user_mappings SET twitch_login=?1,twitch_observed_at=?2,updated_at=max(updated_at,?2)
        WHERE twitch_login=?3 AND twitch_user_id=?4 AND twitch_observed_at<?2
          AND NOT EXISTS(SELECT 1 FROM user_mappings WHERE twitch_login=?1)
          AND NOT EXISTS(SELECT 1 FROM user_mappings WHERE twitch_user_id=?5 AND twitch_observed_at>?2)`)
        .bind(login, input.timestamp, input.twitchLogin, former, input.twitchUserId),
      this.database.prepare(
        "SELECT json_extract('{}',CASE WHEN changes()=1 THEN '$' ELSE 'identity_changed' END)",
      ),
      // Two equality seeks avoid a source-wide scan through the union view.
      this.database
        .prepare(`UPDATE activity_board_messages SET version=version+1
        WHERE version>0 AND game_mode IN (SELECT game_mode FROM help_requests
          WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=1 AND user_id=?
            UNION ALL SELECT request_id FROM open_request_sources WHERE platform=1 AND user_id=?
            UNION ALL SELECT id FROM help_requests WHERE source_platform=0 AND state IN (0,1)
              AND discord_user_id=(SELECT discord_user_id FROM user_mappings WHERE twitch_login=?)))`)
        .bind(former, input.twitchUserId, manual),
    ];
  }

  private mappingStatements(
    input: IdentityObservation & { discordUserId?: string },
    previousLogin?: string,
  ): D1PreparedStatement[] {
    const { twitchLogin, twitchUserId, discordUserId, timestamp } = input;
    const statements: D1PreparedStatement[] = [];
    if (previousLogin !== undefined && previousLogin !== twitchLogin) {
      statements.push(
        this.database
          .prepare(`UPDATE user_mappings SET twitch_login=?1,twitch_observed_at=?2,updated_at=?2
          WHERE twitch_user_id=?3 AND twitch_login<>?1 AND twitch_observed_at<=?2
          AND NOT EXISTS(SELECT 1 FROM user_mappings WHERE twitch_login=?1)`)
          .bind(twitchLogin, timestamp, twitchUserId),
        this.database
          .prepare(`UPDATE user_mappings SET twitch_user_id=NULL,updated_at=?1
          WHERE twitch_user_id=?2 AND twitch_login<>?3 AND twitch_observed_at<=?1`)
          .bind(timestamp, twitchUserId, twitchLogin),
      );
    }
    if (discordUserId !== undefined) {
      statements.push(
        this.database
          .prepare(`UPDATE user_mappings
        SET discord_user_id=NULL,discord_display_name=NULL,updated_at=?
        WHERE discord_user_id=? AND twitch_login<>?`)
          .bind(timestamp, discordUserId, twitchLogin),
      );
    }
    statements.push(
      this.database
        .prepare(`INSERT INTO user_mappings
      (twitch_login,twitch_user_id,discord_user_id,created_at,updated_at,twitch_observed_at)
      VALUES (?1,?2,?3,?4,?4,?4)
      ON CONFLICT(twitch_login) DO UPDATE SET
        twitch_user_id=iif(twitch_observed_at<=?4,?2,twitch_user_id),
        discord_user_id=coalesce(?3,discord_user_id),
        twitch_observed_at=max(twitch_observed_at,?4),updated_at=max(updated_at,?4)
      WHERE twitch_observed_at<?4 OR (twitch_observed_at=?4 AND twitch_user_id IS NOT ?2)
        OR (?3 IS NOT NULL AND discord_user_id IS NOT ?3)`)
        .bind(twitchLogin, twitchUserId, discordUserId ?? null, timestamp),
    );
    return statements;
  }

  private mergeStatements(
    input: IdentityObservation,
    stable: UserMappingRow,
    target: UserMappingRow,
  ): D1PreparedStatement[] {
    const { twitchLogin, timestamp } = input;
    const discordUserId =
      stable.verifiedAt != null
        ? stable.discordUserId
        : (target.discordUserId ?? stable.discordUserId);
    const discordDisplayName =
      stable.verifiedAt != null
        ? stable.discordDisplayName
        : (target.discordDisplayName ?? stable.discordDisplayName);
    const inGameName = target.inGameName ?? stable.inGameName;
    return [
      this.database
        .prepare(
          `UPDATE user_mappings
             SET twitch_user_id = NULL, discord_user_id = NULL,
                 discord_display_name = NULL, in_game_name = NULL, updated_at = ?
             WHERE twitch_login = ? AND twitch_user_id = ? AND twitch_observed_at <= ? AND twitch_link_verified_at IS ?`,
        )
        .bind(
          timestamp,
          stable.twitchLogin,
          input.twitchUserId,
          timestamp,
          stable.verifiedAt ?? null,
        ),
      this.database.prepare(
        "SELECT json(CASE WHEN changes()=1 THEN 'true' ELSE 'identity changed' END)",
      ),
      this.database
        .prepare(
          `UPDATE user_mappings
             SET twitch_user_id = ?, discord_user_id = ?, discord_display_name = ?,
                 in_game_name = ?, twitch_observed_at = ?, updated_at = max(updated_at, ?)
             WHERE twitch_login = ? AND twitch_observed_at <= ? AND twitch_user_id IS NULL`,
        )
        .bind(
          input.twitchUserId,
          discordUserId,
          discordDisplayName,
          inGameName,
          timestamp,
          timestamp,
          twitchLogin,
          timestamp,
        ),
      this.database.prepare(
        "SELECT json(CASE WHEN changes()=1 THEN 'true' ELSE 'identity changed' END)",
      ),
      ...(stable.verifiedAt == null
        ? []
        : [
            this.database
              .prepare(
                "UPDATE user_mappings SET twitch_link_verified_at=? WHERE twitch_user_id=? AND discord_user_id=?",
              )
              .bind(stable.verifiedAt, input.twitchUserId, discordUserId),
          ]),
      this.database
        .prepare(
          `UPDATE help_requests AS request
             SET twitch_login = ?, updated_at = ?
             WHERE request.twitch_user_id = ? AND request.twitch_login <> ?
               AND NOT EXISTS (
                 SELECT 1 FROM help_requests AS conflict
                 WHERE conflict.id <> request.id
                   AND conflict.twitch_login = ?
                   AND conflict.game_mode = request.game_mode
                   AND conflict.map_id = request.map_id
                   AND (CASE WHEN conflict.state IN (0,1) THEN 1 END)=1
               )`,
        )
        .bind(twitchLogin, timestamp, input.twitchUserId, twitchLogin, twitchLogin),
      this.database
        .prepare(
          `DELETE FROM user_mappings
             WHERE twitch_login = ? AND twitch_user_id IS NULL
               AND discord_user_id IS NULL AND in_game_name IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM help_requests
                 WHERE help_requests.twitch_login = user_mappings.twitch_login
               )`,
        )
        .bind(stable.twitchLogin),
    ];
  }

  // The two unique keys resolve to at most two rows in one consistent snapshot.
  private async lookup(twitchUserId: string, twitchLogin: string) {
    const { results } = await this.database
      .prepare(`SELECT ${mappingProjection} FROM user_mappings WHERE twitch_user_id=?1
       UNION ALL SELECT ${mappingProjection} FROM user_mappings WHERE twitch_login=?2 AND twitch_user_id IS NOT ?1`)
      .bind(twitchUserId, twitchLogin)
      .all<UserMappingRow>();
    return {
      stable: results.find((row) => row.twitchUserId === twitchUserId),
      target: results.find((row) => row.twitchLogin === twitchLogin),
    };
  }

  async prepareVerifiedLink(
    input: IdentityObservation & { discordUserId: string },
  ): Promise<D1PreparedStatement[]> {
    const { stable, target } = await this.lookup(input.twitchUserId, input.twitchLogin);
    const resolution = await resolveObservation(input, stable, target, this.resolveLogin);
    if (resolution.kind === "stale" && isRetiredLogin(resolution.twitchLogin))
      throw new StableTwitchIdentityConflictError(
        "This link predates the Twitch account retirement.",
      );
    const mapping = { ...input, twitchLogin: resolution.twitchLogin };
    if (resolution.kind === "reused")
      return [
        ...this.reassign(input, resolution.former, resolution.login),
        ...this.mappingStatements(mapping, stable?.twitchLogin),
      ];
    if (resolution.kind === "merge")
      return [
        ...this.mergeStatements(input, stable as UserMappingRow, target as UserMappingRow),
        ...this.mappingStatements(mapping),
      ];
    return this.mappingStatements(mapping, stable?.twitchLogin);
  }

  async observe(input: {
    twitchLogin: string;
    twitchUserId: string;
    observedAt: Date;
  }): Promise<void> {
    const twitchLogin = normalizeTwitchLogin(input.twitchLogin);
    if (twitchLogin === undefined) throw new RepositoryInvariantError("Enter a valid Twitch name.");
    const timestamp = input.observedAt.getTime();
    // An unchanged login matches one row on both unique keys, so it needs no lookup.
    const refresh = this.database
      .prepare(`UPDATE user_mappings SET twitch_observed_at=?1,updated_at=max(updated_at,?1)
        WHERE twitch_user_id=?2 AND twitch_login=?3 AND twitch_observed_at<?1 RETURNING 1`)
      .bind(timestamp, input.twitchUserId, twitchLogin);
    if (await refresh.first()) return;
    const { stable, target } = await this.lookup(input.twitchUserId, twitchLogin);
    const observation = { twitchLogin, twitchUserId: input.twitchUserId, timestamp };
    const resolution = await resolveObservation(observation, stable, target, this.resolveLogin);
    if (resolution.kind === "stale") return;
    if (resolution.kind === "reused") {
      await this.database.batch([
        ...this.reassign(observation, resolution.former, resolution.login),
        ...this.mappingStatements(observation, stable?.twitchLogin),
      ]);
      return;
    }
    if (resolution.kind === "merge") {
      await this.database.batch(
        this.mergeStatements(observation, stable as UserMappingRow, target as UserMappingRow),
      );
      return;
    }
    if (
      stable?.twitchLogin === twitchLogin &&
      stable.twitchUserId === input.twitchUserId &&
      target?.twitchUserId === input.twitchUserId
    ) {
      // A concurrent insert can appear between the guarded update and the lookup.
      if (Number(stable.twitchObservedAt) < timestamp) await refresh.run();
      return;
    }
    if (stable !== undefined && stable.twitchLogin !== twitchLogin && target === undefined) {
      await this.database
        .prepare(`UPDATE user_mappings
        SET twitch_login = ?, twitch_observed_at = ?, updated_at = max(updated_at, ?)
        WHERE twitch_user_id = ? AND twitch_login = ? AND twitch_observed_at <= ?`)
        .bind(twitchLogin, timestamp, timestamp, input.twitchUserId, stable.twitchLogin, timestamp)
        .run();
      return;
    }
    await this.database.batch(this.mappingStatements(observation));
  }
}
