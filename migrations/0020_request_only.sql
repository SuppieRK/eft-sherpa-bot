-- Deploy the request-only Worker before this transaction. Never restore an
-- older Worker without the matching pre-upgrade database.
CREATE TABLE cutover_checks (
  requests INTEGER, identities INTEGER, assignments INTEGER, credit INTEGER,
  valid INTEGER NOT NULL CHECK (valid = 1)
);
INSERT INTO cutover_checks SELECT
  (SELECT count(*) FROM help_requests),
  (SELECT count(*) FROM user_mappings),
  (SELECT count(*) FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL),
  (SELECT coalesce(sum(helped_requests),0) FROM staff_leader_statistics),
  NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check);

-- Dropping the membership tables releases even live groups on skipped upgrades.
-- Only this detach trigger belongs to the surviving request table.
DROP TRIGGER individual_detach;
DROP TRIGGER community_state_board_count_backfill;
DROP TRIGGER individual_credit;
DROP TRIGGER individual_credit_delete;
DROP TRIGGER count_booking;
DROP TRIGGER uncount_booking;
DROP TRIGGER validate_mode_counts;
DROP TRIGGER activity_dirty;
DROP TRIGGER activity_take;
DROP TRIGGER activity_release;
DROP TRIGGER activity_arrival;
DROP TRIGGER activity_renewal;
DROP TRIGGER revoke_link;
DROP TRIGGER verify_link;
DROP VIEW open_request_review;
DROP VIEW raid_member_bookings;
DROP VIEW open_booking_protection;
DROP VIEW request_eligibility;
DROP VIEW unavailable_requesters;
DROP INDEX help_requests_waiting_idx;
DROP TABLE raid_group_follow_ups;
DROP TABLE raid_group_members;
DROP TABLE raid_groups;

-- Preserve shared diagnostics and receipt maintenance.
CREATE TABLE request_community_state (
  community_id TEXT PRIMARY KEY CHECK (community_id = 'butcoffee'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  receipt_cleanup_after INTEGER NOT NULL DEFAULT 0,
  stable_identity_repair_count INTEGER NOT NULL DEFAULT 0 CHECK (stable_identity_repair_count >= 0)
) WITHOUT ROWID;
INSERT INTO request_community_state
  SELECT community_id,created_at,updated_at,receipt_cleanup_after,stable_identity_repair_count
  FROM community_state;
DROP TABLE community_state;
ALTER TABLE request_community_state RENAME TO community_state;

-- Keep all earned request credit, including credit from former group members.
CREATE TABLE request_leaders (
  discord_user_id TEXT PRIMARY KEY,
  helped_requests INTEGER NOT NULL CHECK (helped_requests > 0)
) WITHOUT ROWID;
INSERT INTO request_leaders SELECT discord_user_id,helped_requests
  FROM staff_leader_statistics WHERE helped_requests>0;
DROP TABLE staff_leader_statistics;
ALTER TABLE request_leaders RENAME TO staff_leader_statistics;
CREATE INDEX staff_leader_statistics_rank_idx
  ON staff_leader_statistics(helped_requests DESC,discord_user_id);
ALTER TABLE staff_statistics_summary DROP COLUMN successful_raids;
UPDATE staff_statistics_summary SET credited_leader_count=(SELECT count(*) FROM staff_leader_statistics);
CREATE TRIGGER staff_statistics_leader_insert
AFTER INSERT ON staff_leader_statistics
BEGIN
  UPDATE staff_statistics_summary
  SET credited_leader_count = credited_leader_count + 1
  WHERE singleton = 1;
END;
CREATE TRIGGER staff_statistics_leader_delete
AFTER DELETE ON staff_leader_statistics
BEGIN
  UPDATE staff_statistics_summary
  SET credited_leader_count = credited_leader_count - 1
  WHERE singleton = 1;
END;
CREATE TRIGGER individual_credit AFTER UPDATE OF state ON help_requests
WHEN OLD.state=1 AND NEW.state=2 AND NEW.taken_by_discord_user_id IS NOT NULL
BEGIN
  INSERT INTO staff_leader_statistics(discord_user_id,helped_requests)
    VALUES(NEW.taken_by_discord_user_id,1)
    ON CONFLICT(discord_user_id) DO UPDATE SET helped_requests=helped_requests+1;
END;
CREATE TRIGGER individual_credit_delete AFTER DELETE ON help_requests
WHEN OLD.state=2 AND OLD.taken_by_discord_user_id IS NOT NULL
BEGIN
  DELETE FROM staff_leader_statistics WHERE discord_user_id=OLD.taken_by_discord_user_id
    AND helped_requests=1;
  UPDATE staff_leader_statistics SET helped_requests=helped_requests-1
    WHERE discord_user_id=OLD.taken_by_discord_user_id;
END;

-- Invalidate old reservation controls only. Keep individual Manage revisions.
UPDATE help_requests SET state=1,action_revision=coalesce(action_revision,0)+1
  WHERE state IN (0,1) AND (state=0 OR (protected=1 AND taken_by_discord_user_id IS NULL
    AND NOT EXISTS(SELECT 1 FROM individually_busy WHERE request_id=help_requests.id)));
ALTER TABLE help_requests DROP COLUMN is_priority;
ALTER TABLE help_requests DROP COLUMN protected;
ALTER TABLE activity_board_messages DROP COLUMN protected_count;

-- A busy viewer can have a booking on every map in every mode. Look up
-- the one assigned mode before visiting any of their hidden siblings.
CREATE INDEX assigned_discord ON help_requests(discord_user_id,game_mode)
  WHERE state=1 AND source_platform=0 AND taken_by_discord_user_id IS NOT NULL;
CREATE INDEX assigned_twitch ON help_requests(twitch_user_id,game_mode)
  WHERE state=1 AND source_platform=1 AND taken_by_discord_user_id IS NOT NULL;
CREATE VIEW assigned_sources AS
SELECT 0 platform,discord_user_id user_id,game_mode FROM help_requests
  WHERE state=1 AND source_platform=0 AND taken_by_discord_user_id IS NOT NULL
UNION ALL
SELECT 1,twitch_user_id,game_mode FROM help_requests
  WHERE state=1 AND source_platform=1 AND taken_by_discord_user_id IS NOT NULL
UNION ALL
SELECT 1,u.twitch_user_id,r.game_mode FROM user_mappings u JOIN help_requests r USING(discord_user_id)
  WHERE u.twitch_link_verified_at IS NOT NULL AND r.state=1 AND r.source_platform=0 AND r.taken_by_discord_user_id IS NOT NULL
UNION ALL
SELECT 0,u.discord_user_id,r.game_mode FROM user_mappings u JOIN help_requests r USING(twitch_user_id)
  WHERE u.twitch_link_verified_at IS NOT NULL AND r.state=1 AND r.source_platform=1 AND r.taken_by_discord_user_id IS NOT NULL;

-- An indexed lookup by the booking's authoritative source also covers
-- assignments made through a verified link on the other platform.
DROP VIEW individually_busy;
CREATE VIEW individually_busy AS
SELECT r.id AS request_id FROM help_requests r
  WHERE r.state IN (0,1) AND EXISTS(
    SELECT 1 FROM assigned_sources s WHERE s.platform=r.source_platform
      AND s.user_id=iif(r.source_platform=0,r.discord_user_id,r.twitch_user_id));

-- Use one clock for the whole cutover, even for large backlogs.
UPDATE recent_activity SET expiry_processed=1
  WHERE expiry_processed IS NULL AND last_active_at<=unixepoch()*1000-3600000;
CREATE VIEW ready_requests AS
SELECT r.id FROM help_requests r
WHERE r.state=1 AND r.taken_by_discord_user_id IS NULL
  AND EXISTS(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
    WHERE s.request_id=r.id AND a.expiry_processed IS NULL)
  AND NOT EXISTS(SELECT 1 FROM individually_busy WHERE request_id=r.id);
UPDATE help_requests SET board_visible=iif(taken_by_discord_user_id IS NOT NULL
  OR EXISTS(SELECT 1 FROM ready_requests WHERE id=help_requests.id),1,NULL)
WHERE state IN (0,1) AND board_visible IS NOT iif(taken_by_discord_user_id IS NOT NULL
  OR EXISTS(SELECT 1 FROM ready_requests WHERE id=help_requests.id),1,NULL);
DROP VIEW ready_requests;
UPDATE activity_board_messages AS b SET
  (open_count,available_count)=(SELECT count(*),count(board_visible) FILTER(WHERE taken_by_discord_user_id IS NULL)
    FROM help_requests WHERE game_mode=b.game_mode AND state IN (0,1)),
  version=version+(version>0),anchor_map=NULL,anchor_time=NULL,anchor_id=NULL,direction=1;

-- Verify the totals against observations and assignments, independently of
-- board_visible. Abort the entire migration on an inconsistent snapshot.
UPDATE cutover_checks SET valid=
  requests=(SELECT count(*) FROM help_requests)
  AND identities=(SELECT count(*) FROM user_mappings)
  AND assignments=(SELECT count(*) FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL)
  AND credit=(SELECT coalesce(sum(helped_requests),0) FROM staff_leader_statistics)
  AND NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
  AND (SELECT count(*) FROM activity_board_messages)=3
  AND NOT EXISTS(
    SELECT 1 FROM activity_board_messages b
    WHERE b.open_count<>(SELECT count(*) FROM help_requests WHERE game_mode=b.game_mode AND state IN (0,1))
    OR b.available_count<>(
      SELECT count(*) FROM help_requests r WHERE r.game_mode=b.game_mode AND r.state IN (0,1)
        AND r.taken_by_discord_user_id IS NULL
        AND EXISTS(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
          WHERE s.request_id=r.id AND a.expiry_processed IS NULL)
        AND NOT EXISTS(SELECT 1 FROM related_open_requests rel JOIN help_requests other ON other.id=rel.related_id
          WHERE rel.request_id=r.id AND other.taken_by_discord_user_id IS NOT NULL)));
DROP TABLE cutover_checks;
DROP VIEW related_open_requests;
-- The mode is part of the key, so one viewer's bookings group without a sort.
DROP INDEX open_discord_requests;
CREATE INDEX open_discord_requests ON help_requests(discord_user_id,game_mode)
  WHERE source_platform=0 AND state IN (0,1);

CREATE TRIGGER validate_mode_counts BEFORE UPDATE OF open_count,available_count ON activity_board_messages
WHEN NEW.available_count<0 OR NEW.available_count>NEW.open_count
BEGIN
  SELECT RAISE(ABORT,'invalid mode counts');
END;
CREATE TRIGGER count_booking AFTER INSERT ON help_requests WHEN NEW.state IN (0,1)
BEGIN
  UPDATE activity_board_messages SET open_count=open_count+1,
    available_count=available_count+(NEW.board_visible IS 1 AND NEW.taken_by_discord_user_id IS NULL),
    version=version+(version>0)
  WHERE game_mode=NEW.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
  UPDATE help_requests SET board_visible=NULL,updated_at=updated_at
    WHERE id=NEW.id AND NEW.board_visible IS 1 AND NEW.taken_by_discord_user_id IS NULL
      AND EXISTS(SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL)
      AND EXISTS(SELECT 1 FROM assigned_sources WHERE platform=NEW.source_platform
        AND user_id=iif(NEW.source_platform=0,NEW.discord_user_id,NEW.twitch_user_id));
END;
CREATE TRIGGER uncount_booking AFTER DELETE ON help_requests WHEN OLD.state IN (0,1)
BEGIN
  UPDATE activity_board_messages SET open_count=open_count-1,
    available_count=available_count-(OLD.board_visible IS 1 AND OLD.taken_by_discord_user_id IS NULL),
    version=version+(version>0)
  WHERE game_mode=OLD.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;
-- Actions name updated_at and count one booking here. Viewer events leave it alone and
-- count each mode in the same transaction.
CREATE TRIGGER activity_dirty AFTER UPDATE OF state,taken_by_discord_user_id,updated_at ON help_requests
WHEN (OLD.state IN (0,1))<>(NEW.state IN (0,1))
 OR (NEW.state IN (0,1) AND (OLD.board_visible IS NOT NEW.board_visible
      OR OLD.taken_by_discord_user_id IS NOT NEW.taken_by_discord_user_id
      OR (NEW.board_visible=1 AND NEW.action_revision IS NOT OLD.action_revision)))
BEGIN
  UPDATE activity_board_messages SET
    open_count=open_count-(OLD.state IN (0,1))+(NEW.state IN (0,1)),
    available_count=available_count
      -(OLD.state IN (0,1) AND OLD.board_visible IS 1 AND OLD.taken_by_discord_user_id IS NULL)
      +(NEW.state IN (0,1) AND NEW.board_visible IS 1 AND NEW.taken_by_discord_user_id IS NULL),
    version=version+(version>0)
  WHERE game_mode=NEW.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;

-- The empty view passes both verified account IDs between triggers without storing events.
-- Group visibility changes by source and mode so each group writes its counter once.
-- value is a count delta, a taken request ID, or the activity cutoff for a closed assignment.
CREATE VIEW viewer_events(kind,discord_user_id,twitch_user_id,value,game_mode) AS SELECT NULL,NULL,NULL,NULL,NULL WHERE 0;

CREATE TRIGGER count_mode INSTEAD OF INSERT ON viewer_events WHEN NEW.kind IN ('count','refresh')
BEGIN
  UPDATE activity_board_messages SET available_count=available_count+NEW.value,version=version+(version>0)
    WHERE game_mode=NEW.game_mode AND (NEW.value<>0
      OR (NEW.kind='refresh' AND version>0 AND (version=rendered OR lease_token IS NOT NULL)));
  SELECT CASE WHEN NEW.value<>0 AND changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
  UPDATE help_requests SET board_visible=1
    WHERE NEW.value>0 AND source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id AND game_mode=NEW.game_mode AND board_visible IS NULL;
  UPDATE help_requests SET board_visible=1
    WHERE NEW.value>0 AND source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id AND game_mode=NEW.game_mode AND board_visible IS NULL;
END;
-- Show every hidden booking of a viewer whom no sherpa has. A sighting also refreshes the shown ones.
CREATE TRIGGER show_viewer INSTEAD OF INSERT ON viewer_events
WHEN NEW.kind IN ('seen','show')
  AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=0 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND discord_user_id=NEW.discord_user_id)
  AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=1 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND twitch_user_id=NEW.twitch_user_id)
BEGIN
  INSERT INTO viewer_events SELECT iif(NEW.kind='seen','refresh','count'),NEW.discord_user_id,NULL,sum(board_visible IS NULL),game_mode
    FROM help_requests WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id GROUP BY game_mode;
  INSERT INTO viewer_events SELECT iif(NEW.kind='seen','refresh','count'),NULL,NEW.twitch_user_id,sum(board_visible IS NULL),game_mode
    FROM help_requests WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id GROUP BY game_mode;
END;
-- An assigned viewer refreshes only that booking. The others stay hidden.
CREATE TRIGGER refresh_assigned INSTEAD OF INSERT ON viewer_events WHEN NEW.kind='seen'
BEGIN
  INSERT INTO viewer_events SELECT 'refresh',NULL,NULL,0,game_mode FROM help_requests WHERE source_platform=0 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND discord_user_id=NEW.discord_user_id;
  INSERT INTO viewer_events SELECT 'refresh',NULL,NULL,0,game_mode FROM help_requests WHERE source_platform=1 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND twitch_user_id=NEW.twitch_user_id;
END;
-- Hide the other bookings of a taken viewer and invalidate their old controls.
CREATE TRIGGER hide_siblings INSTEAD OF INSERT ON viewer_events WHEN NEW.kind='taken'
BEGIN
  INSERT INTO viewer_events SELECT 'count',NULL,NULL,-count(*),game_mode FROM help_requests
    WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id AND board_visible=1 AND id<>NEW.value GROUP BY game_mode;
  INSERT INTO viewer_events SELECT 'count',NULL,NULL,-count(*),game_mode FROM help_requests
    WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id AND board_visible=1 AND id<>NEW.value GROUP BY game_mode;
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
    WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id AND id<>NEW.value;
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
    WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id AND id<>NEW.value;
END;
CREATE TRIGGER hide_expired INSTEAD OF INSERT ON viewer_events
WHEN NEW.kind='expired'
  AND NOT EXISTS(SELECT 1 FROM recent_activity WHERE platform=0 AND user_id=NEW.discord_user_id AND expiry_processed IS NULL)
  AND NOT EXISTS(SELECT 1 FROM recent_activity WHERE platform=1 AND user_id=NEW.twitch_user_id AND expiry_processed IS NULL)
BEGIN
  INSERT INTO viewer_events SELECT 'count',NULL,NULL,-count(*),game_mode FROM help_requests
    WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id AND board_visible=1 AND taken_by_discord_user_id IS NULL GROUP BY game_mode;
  INSERT INTO viewer_events SELECT 'count',NULL,NULL,-count(*),game_mode FROM help_requests
    WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id AND board_visible=1 AND taken_by_discord_user_id IS NULL GROUP BY game_mode;
  UPDATE help_requests SET board_visible=NULL
    WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id AND board_visible=1 AND taken_by_discord_user_id IS NULL;
  UPDATE help_requests SET board_visible=NULL
    WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id AND board_visible=1 AND taken_by_discord_user_id IS NULL;
END;
-- Closing an assigned booking frees a viewer seen since the given time.
CREATE TRIGGER show_freed INSTEAD OF INSERT ON viewer_events
WHEN NEW.kind='closed' AND NEW.value IS NOT NULL AND (
  EXISTS(SELECT 1 FROM recent_activity WHERE platform=0 AND user_id=NEW.discord_user_id AND expiry_processed IS NULL AND last_active_at>NEW.value)
  OR EXISTS(SELECT 1 FROM recent_activity WHERE platform=1 AND user_id=NEW.twitch_user_id AND expiry_processed IS NULL AND last_active_at>NEW.value))
BEGIN
  INSERT INTO viewer_events VALUES('show',NEW.discord_user_id,NEW.twitch_user_id,NULL,NULL);
END;
-- Forget a viewer with no open bookings.
CREATE TRIGGER forget_viewer INSTEAD OF INSERT ON viewer_events
WHEN NEW.kind='closed'
  AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id)
  AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id)
BEGIN
  DELETE FROM recent_activity WHERE platform=0 AND user_id=NEW.discord_user_id;
  DELETE FROM recent_activity WHERE platform=1 AND user_id=NEW.twitch_user_id;
END;

CREATE TRIGGER activity_release AFTER UPDATE OF taken_by_discord_user_id ON help_requests
WHEN OLD.state=1 AND OLD.taken_by_discord_user_id IS NOT NULL
  AND NEW.state=1 AND NEW.taken_by_discord_user_id IS NULL AND NEW.board_visible=1
-- Release checks the last hour in its own statement. A shown booking means the viewer is active.
BEGIN
  INSERT INTO viewer_events SELECT 'show',
    iif(OLD.source_platform=0,OLD.discord_user_id,(SELECT discord_user_id FROM user_mappings WHERE twitch_user_id=OLD.twitch_user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(OLD.source_platform=1,OLD.twitch_user_id,(SELECT twitch_user_id FROM user_mappings WHERE discord_user_id=OLD.discord_user_id AND twitch_link_verified_at IS NOT NULL)),NULL,NULL;
END;
DROP TRIGGER activity_closed;
CREATE TRIGGER activity_closed AFTER UPDATE OF state ON help_requests
WHEN OLD.state IN (0,1) AND NEW.state IN (2,3)
BEGIN
  UPDATE help_requests SET board_visible=NULL WHERE NEW.board_visible=1 AND id=NEW.id;
  INSERT INTO viewer_events SELECT 'closed',
    iif(OLD.source_platform=0,OLD.discord_user_id,(SELECT discord_user_id FROM user_mappings WHERE twitch_user_id=OLD.twitch_user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(OLD.source_platform=1,OLD.twitch_user_id,(SELECT twitch_user_id FROM user_mappings WHERE discord_user_id=OLD.discord_user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(OLD.taken_by_discord_user_id IS NOT NULL,NEW.updated_at-3600000,NULL),NULL;
END;
CREATE TRIGGER activity_take AFTER UPDATE OF taken_by_discord_user_id ON help_requests
WHEN OLD.taken_by_discord_user_id IS NULL AND NEW.taken_by_discord_user_id IS NOT NULL AND NEW.state=1
BEGIN
  UPDATE help_requests SET board_visible=1 WHERE NEW.board_visible IS NULL AND id=NEW.id;
  INSERT INTO viewer_events SELECT 'taken',
    iif(NEW.source_platform=0,NEW.discord_user_id,(SELECT discord_user_id FROM user_mappings WHERE twitch_user_id=NEW.twitch_user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(NEW.source_platform=1,NEW.twitch_user_id,(SELECT twitch_user_id FROM user_mappings WHERE discord_user_id=NEW.discord_user_id AND twitch_link_verified_at IS NOT NULL)),NEW.id,NULL;
END;
CREATE TRIGGER activity_arrival AFTER INSERT ON recent_activity
BEGIN
  INSERT INTO viewer_events SELECT 'seen',
    iif(NEW.platform=0,NEW.user_id,(SELECT discord_user_id FROM user_mappings WHERE twitch_user_id=NEW.user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(NEW.platform=1,NEW.user_id,(SELECT twitch_user_id FROM user_mappings WHERE discord_user_id=NEW.user_id AND twitch_link_verified_at IS NOT NULL)),NULL,NULL;
END;
CREATE TRIGGER activity_renewal AFTER UPDATE OF last_active_at ON recent_activity
BEGIN
  INSERT INTO viewer_events SELECT 'seen',
    iif(NEW.platform=0,NEW.user_id,(SELECT discord_user_id FROM user_mappings WHERE twitch_user_id=NEW.user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(NEW.platform=1,NEW.user_id,(SELECT twitch_user_id FROM user_mappings WHERE discord_user_id=NEW.user_id AND twitch_link_verified_at IS NOT NULL)),NULL,NULL;
END;
DROP TRIGGER process_expiry;
CREATE TRIGGER process_expiry AFTER UPDATE OF expiry_processed ON recent_activity
WHEN OLD.expiry_processed IS NULL AND NEW.expiry_processed=1
BEGIN
  INSERT INTO viewer_events SELECT 'expired',
    iif(OLD.platform=0,OLD.user_id,(SELECT discord_user_id FROM user_mappings WHERE twitch_user_id=OLD.user_id AND twitch_link_verified_at IS NOT NULL)),
    iif(OLD.platform=1,OLD.user_id,(SELECT twitch_user_id FROM user_mappings WHERE discord_user_id=OLD.user_id AND twitch_link_verified_at IS NOT NULL)),NULL,NULL;
END;
-- Deleting the last observation can run inside link verification. Avoid another
-- viewer_events dispatch here so the trigger chain stays within D1's depth limit.
DROP TRIGGER activity_expiry;
CREATE TRIGGER activity_expiry AFTER DELETE ON recent_activity
WHEN OLD.expiry_processed IS NULL
BEGIN
  UPDATE help_requests SET board_visible=NULL,updated_at=updated_at
  WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=OLD.platform AND user_id=OLD.user_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
                    WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL);
END;

CREATE TRIGGER revoke_link AFTER UPDATE OF twitch_user_id,discord_user_id ON user_mappings
WHEN OLD.discord_user_id IS NOT NULL AND (NEW.discord_user_id IS NOT OLD.discord_user_id OR NEW.twitch_user_id IS NOT OLD.twitch_user_id)
BEGIN
  DELETE FROM twitch_link_attempts WHERE discord_user_id=OLD.discord_user_id;
  -- Clearing both IDs is the temporary transfer step of a stable-ID rename.
  DELETE FROM recent_activity WHERE (NEW.twitch_user_id IS NOT NULL OR NEW.discord_user_id IS NOT NULL)
    AND (platform,user_id) IN ((0,OLD.discord_user_id),(1,OLD.twitch_user_id))
    AND NOT EXISTS(SELECT 1 FROM open_request_sources s
      WHERE s.platform=recent_activity.platform AND s.user_id=recent_activity.user_id);
  UPDATE user_mappings SET twitch_link_verified_at=NULL WHERE twitch_login=NEW.twitch_login AND twitch_link_verified_at IS NOT NULL;
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,updated_at=updated_at,
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR (
      EXISTS(SELECT 1 FROM recent_activity WHERE platform=0 AND user_id=OLD.discord_user_id AND expiry_processed IS NULL AND last_active_at>NEW.updated_at-3600000)
      AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=0 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND discord_user_id=OLD.discord_user_id)),1,NULL)
    WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=OLD.discord_user_id;
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,updated_at=updated_at,
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR (
      EXISTS(SELECT 1 FROM recent_activity WHERE platform=1 AND user_id=OLD.twitch_user_id AND expiry_processed IS NULL AND last_active_at>NEW.updated_at-3600000)
      AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=1 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND twitch_user_id=OLD.twitch_user_id)),1,NULL)
    WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=OLD.twitch_user_id;
END;

CREATE TRIGGER verify_link AFTER UPDATE OF twitch_link_verified_at ON user_mappings
WHEN NEW.twitch_link_verified_at IS NOT NULL AND OLD.twitch_link_verified_at IS NULL
BEGIN
  SELECT CASE WHEN NEW.discord_user_id IS NULL OR NEW.twitch_user_id IS NULL
    THEN RAISE(ABORT,'missing verified identity') END;
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM help_requests WHERE source_platform=0 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND discord_user_id=NEW.discord_user_id
    UNION ALL SELECT 1 FROM help_requests WHERE source_platform=1 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND twitch_user_id=NEW.twitch_user_id LIMIT 1 OFFSET 1
  ) THEN RAISE(ABORT,'assignment conflict') END;
  UPDATE help_requests SET state=3,board_visible=NULL,action_revision=coalesce(action_revision,0)+1,
    updated_at=NEW.twitch_link_verified_at
  WHERE id IN (SELECT id FROM (
    SELECT id,row_number() OVER (PARTITION BY game_mode,map_id ORDER BY taken_by_discord_user_id IS NULL,created_at,id) AS position
    FROM (SELECT id,game_mode,map_id,taken_by_discord_user_id,created_at FROM help_requests WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id
      UNION ALL SELECT id,game_mode,map_id,taken_by_discord_user_id,created_at FROM help_requests WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id)
  ) WHERE position>1);
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,updated_at=updated_at,
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR (
      (EXISTS(SELECT 1 FROM recent_activity WHERE platform=0 AND user_id=NEW.discord_user_id AND expiry_processed IS NULL AND last_active_at>NEW.twitch_link_verified_at-3600000)
        OR EXISTS(SELECT 1 FROM recent_activity WHERE platform=1 AND user_id=NEW.twitch_user_id AND expiry_processed IS NULL AND last_active_at>NEW.twitch_link_verified_at-3600000))
      AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=0 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND discord_user_id=NEW.discord_user_id)
      AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=1 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND twitch_user_id=NEW.twitch_user_id)),1,NULL)
    WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=NEW.discord_user_id;
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,updated_at=updated_at,
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR (
      (EXISTS(SELECT 1 FROM recent_activity WHERE platform=0 AND user_id=NEW.discord_user_id AND expiry_processed IS NULL AND last_active_at>NEW.twitch_link_verified_at-3600000)
        OR EXISTS(SELECT 1 FROM recent_activity WHERE platform=1 AND user_id=NEW.twitch_user_id AND expiry_processed IS NULL AND last_active_at>NEW.twitch_link_verified_at-3600000))
      AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=0 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND discord_user_id=NEW.discord_user_id)
      AND NOT EXISTS(SELECT 1 FROM help_requests WHERE source_platform=1 AND state=1 AND taken_by_discord_user_id IS NOT NULL AND twitch_user_id=NEW.twitch_user_id)),1,NULL)
    WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=NEW.twitch_user_id;
END;
