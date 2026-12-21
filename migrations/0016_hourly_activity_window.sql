-- Keep the existing partial index small and make the live count a per-leader seek.
DROP INDEX live_assignments;
CREATE INDEX live_assignments ON help_requests(taken_by_discord_user_id)
  WHERE state=1 AND taken_by_discord_user_id IS NOT NULL;

-- Check before the Take triggers detach a requester. Keep all existing assignments.
CREATE TRIGGER activity_capacity BEFORE UPDATE OF taken_by_discord_user_id ON help_requests
WHEN NEW.state=1 AND NEW.taken_by_discord_user_id IS NOT NULL
  AND NEW.taken_by_discord_user_id IS NOT OLD.taken_by_discord_user_id
  AND (SELECT count(*) FROM (
    SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id=NEW.taken_by_discord_user_id LIMIT 4
  ))=4
BEGIN
  SELECT RAISE(ABORT,'sherpa at capacity');
END;

-- Match the Worker's 60-minute window on release, identity changes and raid transitions.
-- Keep original observation times. Restore bookings aged 45-60 minutes if their activity expired.
DROP TRIGGER activity_release;
CREATE TRIGGER activity_release AFTER UPDATE OF taken_by_discord_user_id,state ON help_requests
WHEN OLD.state IN (0,1) AND (NEW.state IN (2,3) OR
  (OLD.taken_by_discord_user_id IS NOT NULL AND NEW.taken_by_discord_user_id IS NULL))
BEGIN
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=OLD.source_platform
              AND user_id=CASE OLD.source_platform WHEN 0 THEN OLD.discord_user_id ELSE OLD.twitch_user_id END)
    AND board_visible IS NULL AND id<>NEW.id
    AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
                WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-3600000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

DROP TRIGGER revoke_link;
CREATE TRIGGER revoke_link AFTER UPDATE OF twitch_user_id,discord_user_id ON user_mappings
WHEN OLD.discord_user_id IS NOT NULL AND (NEW.discord_user_id IS NOT OLD.discord_user_id OR NEW.twitch_user_id IS NOT OLD.twitch_user_id)
BEGIN
  DELETE FROM twitch_link_attempts WHERE discord_user_id=OLD.discord_user_id;
  UPDATE user_mappings SET twitch_link_verified_at=NULL WHERE twitch_login=NEW.twitch_login AND twitch_link_verified_at IS NOT NULL;
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR
      (NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)
       AND EXISTS(SELECT 1 FROM recent_activity WHERE platform=help_requests.source_platform AND last_active_at>NEW.updated_at-3600000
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
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR (
      EXISTS(SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
        WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.twitch_link_verified_at-3600000)
      AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)),1,NULL)
    WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=NEW.discord_user_id);
END;

DROP TRIGGER activity_end_review;
CREATE TRIGGER activity_end_review AFTER UPDATE OF staff_message_id,state ON raid_groups
WHEN NEW.state=0 AND NEW.staff_message_id IS NULL AND (OLD.staff_message_id IS NOT NULL OR OLD.state=1)
  AND EXISTS(SELECT 1 FROM recent_activity)
BEGIN
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM raid_member_bookings WHERE group_id=NEW.id)
    AND board_visible IS NULL AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-3600000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

DROP TRIGGER activity_member_arrived;
CREATE TRIGGER activity_member_arrived AFTER INSERT ON raid_group_members
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM recent_activity)
BEGIN
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE EXISTS (SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND
    (automatic_fill=0 OR state=1 OR leader_discord_user_id IS NOT NULL OR staff_message_id IS NOT NULL))
    AND id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL
    AND EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id)
    AND board_visible IS NULL AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-3600000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

INSERT INTO recent_activity(platform,user_id,last_active_at)
SELECT source_platform,owner,max(created_at) FROM (
  SELECT state,source_platform,iif(source_platform=0,discord_user_id,twitch_user_id) owner,created_at
  FROM help_requests ORDER BY id DESC LIMIT 1000
) WHERE owner IS NOT NULL AND state IN (0,1)
  AND created_at BETWEEN unixepoch('now')*1000-3599999 AND unixepoch('now')*1000-2700000
GROUP BY source_platform,owner
ON CONFLICT(platform,user_id) DO UPDATE SET last_active_at=excluded.last_active_at
WHERE last_active_at<excluded.last_active_at;

-- Refresh the existing mode titles through the normal publisher.
UPDATE activity_board_messages SET version=version+1 WHERE version=rendered OR lease_token IS NOT NULL;
