-- One mode row owns its totals even before staff open /activity.
ALTER TABLE activity_board_messages ADD COLUMN open_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activity_board_messages ADD COLUMN available_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activity_board_messages ADD COLUMN protected_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE help_requests ADD COLUMN protected INTEGER CHECK(protected=1);
ALTER TABLE recent_activity ADD COLUMN expiry_processed INTEGER CHECK(expiry_processed=1);

DROP TRIGGER activity_dirty;
DROP TRIGGER activity_renewal;
DROP INDEX recent_activity_expiry;
-- Older resets could leave an observation without any authoritative booking.
DELETE FROM recent_activity WHERE NOT EXISTS(SELECT 1 FROM open_request_sources s
  WHERE s.platform=recent_activity.platform AND s.user_id=recent_activity.user_id);
UPDATE recent_activity SET expiry_processed=1 WHERE last_active_at<=unixepoch('now')*1000-3600000;
CREATE INDEX recent_activity_expiry ON recent_activity(last_active_at) WHERE expiry_processed IS NULL;

-- One seek per platform. Resolve the other identity only for verified pairs.
DROP VIEW related_open_requests;
CREATE VIEW related_open_requests AS
SELECT r.id request_id,s.id related_id FROM help_requests r
LEFT JOIN user_mappings u ON u.twitch_user_id=r.twitch_user_id AND r.source_platform=1 AND u.twitch_link_verified_at IS NOT NULL
CROSS JOIN help_requests s INDEXED BY open_discord_requests
  ON s.discord_user_id=iif(r.source_platform=0,r.discord_user_id,u.discord_user_id)
WHERE r.state IN (0,1) AND s.source_platform=0 AND s.state IN (0,1)
UNION ALL
SELECT r.id,s.id FROM help_requests r
LEFT JOIN user_mappings u ON u.discord_user_id=r.discord_user_id AND r.source_platform=0 AND u.twitch_link_verified_at IS NOT NULL
CROSS JOIN help_requests s INDEXED BY help_requests_one_active_mode_map_per_twitch_id
  ON s.twitch_user_id=iif(r.source_platform=1,r.twitch_user_id,u.twitch_user_id)
WHERE r.state IN (0,1) AND s.source_platform=1 AND s.state IN (0,1);

-- LEGACY_RAID_BOARD: retire reservations and reviews with /board. Keep individual
-- assignments and the other open requests of an assigned viewer protected.
CREATE VIEW request_eligibility AS
SELECT r.id,
  iif(r.taken_by_discord_user_id IS NOT NULL OR EXISTS(
    SELECT 1 FROM unavailable_requesters u WHERE u.request_id=r.id),1,NULL) AS blocked,
  (SELECT max(a.last_active_at) FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
    WHERE s.request_id=r.id AND a.expiry_processed IS NULL) AS latest
FROM help_requests r WHERE r.state IN (0,1);

-- Backfill the entire open set. An assignment remains visible even after expiry.
UPDATE help_requests SET (protected,board_visible)=(
  SELECT blocked,iif(taken_by_discord_user_id IS NOT NULL OR (blocked IS NULL AND latest IS NOT NULL),1,NULL)
  FROM request_eligibility e WHERE e.id=help_requests.id
) WHERE state IN (0,1);
CREATE INDEX reviewable_requests ON help_requests(game_mode,created_at,id)
  WHERE state IN (0,1) AND protected IS NULL;

-- Membership changes need not rewrite the mode ordering. Queue prefix reads
-- already cap the number of groups before summing their member counts.
DROP INDEX raid_groups_mode_service_order_idx;
CREATE INDEX raid_groups_mode_service_order_idx ON raid_groups(game_mode,service_lane,service_key,id)
  WHERE state IN (0,1);

INSERT OR IGNORE INTO activity_board_messages(game_mode,version,rendered) VALUES(0,0,0),(1,0,0),(2,0,0);
UPDATE activity_board_messages SET (open_count,available_count,protected_count)=(
  SELECT count(*),count(board_visible) FILTER (WHERE protected IS NULL),count(protected)
  FROM help_requests r WHERE r.game_mode=activity_board_messages.game_mode AND r.state IN (0,1)
),version=version+(version>0);

-- Fail the migration on a discrepancy. Verify against original relationships,
-- independently of the three materialized totals and visibility bits.
SELECT json_extract('{}',CASE WHEN EXISTS(
  SELECT 1 FROM activity_board_messages b WHERE
  (b.open_count,b.available_count,b.protected_count) IS NOT (
    SELECT count(*),count(*) FILTER(WHERE e.blocked IS NULL AND e.latest IS NOT NULL),
      count(*) FILTER(WHERE e.blocked IS 1)
    FROM request_eligibility e JOIN help_requests r ON r.id=e.id WHERE r.game_mode=b.game_mode
  )
) THEN 'invalid request totals' ELSE '$' END);

-- A counter constraint violation must abort even inside an outer INSERT OR IGNORE.
CREATE TRIGGER keep_mode_counts BEFORE DELETE ON activity_board_messages
BEGIN
  SELECT RAISE(ABORT,'permanent mode counts');
END;

CREATE TRIGGER validate_mode_counts BEFORE UPDATE OF open_count,available_count,protected_count ON activity_board_messages
WHEN NEW.available_count<0 OR NEW.protected_count<0 OR NEW.available_count+NEW.protected_count>NEW.open_count
BEGIN
  SELECT RAISE(ABORT,'invalid mode counts');
END;

CREATE TRIGGER count_booking AFTER INSERT ON help_requests WHEN NEW.state IN (0,1)
BEGIN
  UPDATE activity_board_messages SET open_count=open_count+1,
    available_count=available_count+(NEW.board_visible IS 1 AND NEW.protected IS NULL),
    protected_count=protected_count+(NEW.protected IS 1),version=version+(version>0)
  WHERE game_mode=NEW.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
  -- New bookings from a busy requester count as protected from the outset.
  UPDATE help_requests SET protected=1,board_visible=iif(taken_by_discord_user_id IS NULL,NULL,1)
  WHERE id=NEW.id AND NEW.protected IS NULL AND (NEW.taken_by_discord_user_id IS NOT NULL OR
    (EXISTS(SELECT 1 FROM activity_board_messages WHERE protected_count>0)
     AND EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=NEW.id)));
END;

CREATE TRIGGER uncount_booking AFTER DELETE ON help_requests WHEN OLD.state IN (0,1)
BEGIN
  UPDATE activity_board_messages SET open_count=open_count-1,
    available_count=available_count-(OLD.board_visible IS 1 AND OLD.protected IS NULL),
    protected_count=protected_count-(OLD.protected IS 1),version=version+(version>0)
  WHERE game_mode=OLD.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;

-- Closed requests contribute zero, including any subsequent visibility cleanup.
-- Version zero is dormant until /activity. A count change also dirties hidden rows.
CREATE TRIGGER activity_dirty AFTER UPDATE OF state,board_visible,protected,action_revision ON help_requests
WHEN (OLD.state IN (0,1))<>(NEW.state IN (0,1))
 OR (NEW.state IN (0,1) AND (OLD.protected IS NOT NEW.protected OR OLD.board_visible IS NOT NEW.board_visible
      OR (NEW.board_visible=1 AND NEW.action_revision IS NOT OLD.action_revision)))
BEGIN
  UPDATE activity_board_messages SET
    open_count=open_count-(OLD.state IN (0,1))+(NEW.state IN (0,1)),
    available_count=available_count
      -(OLD.state IN (0,1) AND OLD.board_visible IS 1 AND OLD.protected IS NULL)
      +(NEW.state IN (0,1) AND NEW.board_visible IS 1 AND NEW.protected IS NULL),
    protected_count=protected_count-(OLD.state IN (0,1) AND OLD.protected IS 1)
      +(NEW.state IN (0,1) AND NEW.protected IS 1),
    version=version+(version>0)
  WHERE game_mode=NEW.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;

DROP TRIGGER activity_take;
CREATE TRIGGER activity_take AFTER UPDATE OF taken_by_discord_user_id ON help_requests
WHEN OLD.taken_by_discord_user_id IS NULL AND NEW.taken_by_discord_user_id IS NOT NULL
BEGIN
  UPDATE help_requests SET protected=1,board_visible=iif(id=NEW.id,1,NULL),
    action_revision=coalesce(action_revision,0)+(id<>NEW.id)
  WHERE id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.id)
    AND protected IS NULL;
END;

DROP TRIGGER activity_release;
CREATE TRIGGER activity_release AFTER UPDATE OF taken_by_discord_user_id,state ON help_requests
WHEN OLD.state IN (0,1) AND (NEW.state IN (2,3) OR
  (OLD.taken_by_discord_user_id IS NOT NULL AND NEW.taken_by_discord_user_id IS NULL))
BEGIN
  UPDATE help_requests SET protected=NULL,
    board_visible=(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL AND a.last_active_at>NEW.updated_at-3600000 LIMIT 1)
  WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=OLD.source_platform
              AND user_id=iif(OLD.source_platform=0,OLD.discord_user_id,OLD.twitch_user_id))
    AND protected=1 AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

DROP TRIGGER activity_arrival;
CREATE TRIGGER activity_arrival AFTER INSERT ON recent_activity
BEGIN
  UPDATE activity_board_messages SET version=version+1
    WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL) AND game_mode IN (SELECT game_mode FROM help_requests
      WHERE board_visible=1 AND taken_by_discord_user_id IS NULL AND id IN (
        SELECT request_id FROM open_request_sources WHERE platform=NEW.platform AND user_id=NEW.user_id));
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=NEW.platform AND user_id=NEW.user_id)
    AND board_visible IS NULL AND protected IS NULL;
END;

CREATE TRIGGER activity_renewal AFTER UPDATE OF last_active_at ON recent_activity
BEGIN
  -- The 0016 Worker updates only the time during a rolling upgrade.
  UPDATE recent_activity SET expiry_processed=NULL
    WHERE NEW.expiry_processed IS 1 AND platform=NEW.platform AND user_id=NEW.user_id;
  UPDATE activity_board_messages SET version=version+1
    WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL) AND game_mode IN (SELECT game_mode FROM help_requests
      WHERE board_visible=1 AND taken_by_discord_user_id IS NULL AND id IN (
        SELECT request_id FROM open_request_sources WHERE platform=NEW.platform AND user_id=NEW.user_id));
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=NEW.platform AND user_id=NEW.user_id)
    AND board_visible IS NULL AND protected IS NULL;
END;

DROP TRIGGER activity_expiry;
CREATE TRIGGER activity_expiry AFTER DELETE ON recent_activity
BEGIN
  UPDATE help_requests SET board_visible=NULL
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=OLD.platform AND user_id=OLD.user_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a
                    USING(platform,user_id) WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL);
END;

CREATE TRIGGER process_expiry AFTER UPDATE OF expiry_processed ON recent_activity
WHEN OLD.expiry_processed IS NULL AND NEW.expiry_processed=1
BEGIN
  UPDATE help_requests SET board_visible=NULL
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=OLD.platform AND user_id=OLD.user_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a
                    USING(platform,user_id) WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL);
END;

-- LEGACY_RAID_BOARD: only an actual review or active raid blocks other bookings.
-- No activity prerequisite: an idle reservation is protected too.
DROP TRIGGER activity_freeze;
DROP TRIGGER activity_begin_review;
DROP TRIGGER activity_end_review;
DROP TRIGGER activity_member_arrived;

DROP VIEW raid_member_bookings;
CREATE VIEW raid_member_bookings AS
SELECT m.group_id,related.related_id request_id FROM raid_group_members m
CROSS JOIN related_open_requests related ON related.request_id=m.request_id WHERE m.state=0;

CREATE TRIGGER reserve_members AFTER UPDATE OF automatic_fill,leader_discord_user_id ON raid_groups
WHEN NEW.state=0 AND NEW.staff_message_id IS NULL
  AND OLD.automatic_fill=1 AND OLD.leader_discord_user_id IS NULL
  AND (NEW.automatic_fill=0 OR NEW.leader_discord_user_id IS NOT NULL)
BEGIN
  UPDATE help_requests SET protected=1,board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE id IN (SELECT request_id FROM raid_group_members WHERE group_id=NEW.id AND state=0)
    AND protected IS NULL AND state IN (0,1);
END;

CREATE TRIGGER activity_begin_review AFTER UPDATE OF staff_message_id,state ON raid_groups
WHEN OLD.state=0 AND OLD.staff_message_id IS NULL
 AND (NEW.state=1 OR (NEW.state=0 AND NEW.staff_message_id IS NOT NULL))
BEGIN
  UPDATE help_requests SET protected=1,board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE id IN (SELECT request_id FROM raid_member_bookings WHERE group_id=NEW.id)
    AND protected IS NULL;
END;

CREATE TRIGGER activity_end_review AFTER UPDATE OF staff_message_id,state,automatic_fill,leader_discord_user_id ON raid_groups
WHEN NEW.state=0 AND NEW.staff_message_id IS NULL AND (OLD.staff_message_id IS NOT NULL OR OLD.state=1
 OR (NEW.automatic_fill=1 AND NEW.leader_discord_user_id IS NULL AND coalesce(OLD.last_action_key,'') NOT LIKE 'materialize:%' AND
     (OLD.automatic_fill=0 OR OLD.leader_discord_user_id IS NOT NULL)))
BEGIN
  UPDATE help_requests SET protected=NULL,
    board_visible=(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL AND a.last_active_at>NEW.updated_at-3600000 LIMIT 1)
  WHERE id IN (SELECT request_id FROM raid_member_bookings WHERE group_id=NEW.id)
    AND ((NEW.automatic_fill=1 AND NEW.leader_discord_user_id IS NULL) OR
      NOT EXISTS(SELECT 1 FROM raid_group_members WHERE group_id=NEW.id AND request_id=help_requests.id AND state=0))
    AND protected=1 AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

-- Legacy recovery stages groups with fill disabled until its batch completes.
-- This temporary state is never a reservation. A move, however, can change
-- both the new member and their other bookings.
CREATE TRIGGER activity_member_arrived AFTER INSERT ON raid_group_members
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND
    (state=1 OR staff_message_id IS NOT NULL OR leader_discord_user_id IS NOT NULL
     OR (automatic_fill=0 AND coalesce(last_action_key,'') NOT LIKE 'materialize:%')
     OR (automatic_fill=1 AND EXISTS(SELECT 1 FROM help_requests WHERE id=NEW.request_id AND protected=1))))
BEGIN
  UPDATE help_requests SET protected=1,board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE protected IS NULL AND id IN (
    SELECT NEW.request_id WHERE EXISTS(SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND
      (automatic_fill=0 OR leader_discord_user_id IS NOT NULL))
    UNION ALL SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id
      AND EXISTS(SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND (state=1 OR staff_message_id IS NOT NULL)));
  UPDATE help_requests SET protected=NULL,
    board_visible=iif(EXISTS(SELECT 1 FROM recent_activity),
      (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
       WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL AND a.last_active_at>NEW.updated_at-3600000 LIMIT 1),NULL)
  WHERE id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id
    AND EXISTS(SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND state=0 AND staff_message_id IS NULL))
    AND protected=1 AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

-- Identity changes can protect or unblock a booking without changing its visibility.
DROP TRIGGER revoke_link;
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
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,
    protected=(SELECT blocked FROM request_eligibility WHERE id=help_requests.id),
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR
      (NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)
       AND EXISTS(SELECT 1 FROM recent_activity WHERE platform=help_requests.source_platform AND expiry_processed IS NULL AND last_active_at>NEW.updated_at-3600000
        AND user_id=iif(platform=0,help_requests.discord_user_id,help_requests.twitch_user_id))),1,NULL)
    WHERE id IN (SELECT id FROM help_requests WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=OLD.discord_user_id
      UNION ALL SELECT id FROM help_requests WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=OLD.twitch_user_id);
END;

DROP TRIGGER verify_link;
CREATE TRIGGER verify_link AFTER UPDATE OF twitch_link_verified_at ON user_mappings
WHEN NEW.twitch_link_verified_at IS NOT NULL AND OLD.twitch_link_verified_at IS NULL
BEGIN
  SELECT CASE WHEN NEW.discord_user_id IS NULL OR NEW.twitch_user_id IS NULL
    THEN RAISE(ABORT,'missing verified identity') END;
  SELECT CASE WHEN EXISTS(
    SELECT 1 FROM open_booking_protection p
    WHERE p.id IN (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=NEW.discord_user_id)
      AND p.protected=1 GROUP BY game_mode,map_id HAVING count(*)>1
  ) OR EXISTS(
    SELECT count(*) FROM open_booking_protection p
    WHERE p.id IN (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=NEW.discord_user_id)
      AND p.protected=1 HAVING count(*)>1 AND count(taken_by_discord_user_id)>0
  ) THEN RAISE(ABORT,'assignment conflict') END;
  UPDATE help_requests SET state=3,board_visible=NULL,action_revision=coalesce(action_revision,0)+1,
    updated_at=NEW.twitch_link_verified_at
  WHERE id IN (SELECT id FROM (
    SELECT id,row_number() OVER (PARTITION BY game_mode,map_id ORDER BY protected DESC,created_at,id) AS position
    FROM open_booking_protection WHERE id IN
      (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=NEW.discord_user_id)
  ) WHERE position>1);
  UPDATE community_state SET board_dirty_version=board_dirty_version+1,board_page_number=1,board_page_direction=0,
    board_page_lane=0,board_page_key=0,board_page_id=0 WHERE changes()>0;
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,
    protected=(SELECT blocked FROM request_eligibility WHERE id=help_requests.id),
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR (
      EXISTS(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
        WHERE s.request_id=help_requests.id AND a.expiry_processed IS NULL AND a.last_active_at>NEW.twitch_link_verified_at-3600000)
      AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)),1,NULL)
    WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=NEW.discord_user_id);
END;
