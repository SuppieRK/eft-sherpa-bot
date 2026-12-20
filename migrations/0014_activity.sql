-- Existing manual associations do not prove control of both accounts.
ALTER TABLE user_mappings ADD COLUMN twitch_link_verified_at INTEGER;
ALTER TABLE help_requests ADD COLUMN taken_by_discord_user_id TEXT;
ALTER TABLE help_requests ADD COLUMN action_revision INTEGER CHECK (action_revision >= 0);
ALTER TABLE help_requests ADD COLUMN board_visible INTEGER CHECK (board_visible = 1);

CREATE TABLE recent_activity (
  platform INTEGER NOT NULL CHECK (platform IN (0,1)),
  user_id TEXT NOT NULL,
  last_active_at INTEGER NOT NULL,
  PRIMARY KEY (platform,user_id)
) WITHOUT ROWID;
CREATE INDEX recent_activity_expiry ON recent_activity(last_active_at);

CREATE TABLE activity_board_messages (
  game_mode INTEGER PRIMARY KEY CHECK (game_mode IN (0,1,2)),
  message_id TEXT UNIQUE,
  direction INTEGER NOT NULL DEFAULT 1 CHECK (direction IN (-1,1)),
  anchor_map TEXT,
  anchor_time INTEGER,
  anchor_id INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  rendered INTEGER NOT NULL DEFAULT 0,
  lease_token TEXT,
  lease_until INTEGER
);

CREATE TABLE twitch_link_attempts (
  discord_user_id TEXT PRIMARY KEY,
  state_digest TEXT NOT NULL UNIQUE,
  browser_digest TEXT,
  phase TEXT NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX twitch_link_expiry ON twitch_link_attempts(expires_at);

CREATE INDEX open_discord_requests ON help_requests(discord_user_id,id)
  WHERE source_platform=0 AND state IN (0,1);

-- Only the submitting ID is authoritative. A manual secondary ID grants no access.
CREATE VIEW open_request_sources AS
SELECT 0 AS platform, discord_user_id AS user_id, id AS request_id
FROM help_requests WHERE source_platform=0 AND state IN (0,1)
UNION ALL
SELECT 1, twitch_user_id, id FROM help_requests
WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id IS NOT NULL
UNION ALL
SELECT 1, u.twitch_user_id, r.id FROM user_mappings u
JOIN help_requests r ON r.discord_user_id=u.discord_user_id AND r.source_platform=0
WHERE u.twitch_link_verified_at IS NOT NULL AND r.state IN (0,1)
UNION ALL
SELECT 0, u.discord_user_id, r.id FROM user_mappings u
JOIN help_requests r ON r.twitch_user_id=u.twitch_user_id AND r.source_platform=1
WHERE u.twitch_link_verified_at IS NOT NULL AND r.state IN (0,1);

CREATE TRIGGER activity_arrival AFTER INSERT ON recent_activity
BEGIN
  UPDATE activity_board_messages SET version=version+1
    WHERE version=rendered AND game_mode IN (SELECT game_mode FROM help_requests
      WHERE board_visible=1 AND taken_by_discord_user_id IS NULL AND id IN (
        SELECT request_id FROM open_request_sources WHERE platform=NEW.platform AND user_id=NEW.user_id));
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=NEW.platform AND user_id=NEW.user_id)
    AND board_visible IS NULL AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

CREATE TRIGGER activity_renewal AFTER UPDATE ON recent_activity
BEGIN
  UPDATE activity_board_messages SET version=version+1
    WHERE version=rendered AND game_mode IN (SELECT game_mode FROM help_requests
      WHERE board_visible=1 AND taken_by_discord_user_id IS NULL AND id IN (
        SELECT request_id FROM open_request_sources WHERE platform=NEW.platform AND user_id=NEW.user_id));
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=NEW.platform AND user_id=NEW.user_id)
    AND board_visible IS NULL AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

CREATE TRIGGER activity_expiry AFTER DELETE ON recent_activity
BEGIN
  UPDATE help_requests SET board_visible=NULL
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=OLD.platform AND user_id=OLD.user_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a
                    USING(platform,user_id) WHERE s.request_id=help_requests.id);
END;

-- Bound a person's bookings by the indexed source sets, including verified pairs.
CREATE VIEW related_open_requests AS
SELECT owner.request_id, sibling.id AS related_id
FROM open_request_sources owner
JOIN help_requests sibling INDEXED BY open_discord_requests ON sibling.discord_user_id=owner.user_id
WHERE owner.platform=0 AND sibling.source_platform=0 AND sibling.state IN (0,1)
UNION ALL
SELECT owner.request_id, sibling.id
FROM open_request_sources owner
JOIN help_requests sibling INDEXED BY help_requests_one_active_mode_map_per_twitch_id
  ON sibling.twitch_user_id=owner.user_id
WHERE owner.platform=1 AND sibling.source_platform=1 AND sibling.state IN (0,1);

CREATE VIEW unavailable_requesters AS
SELECT related.request_id FROM related_open_requests related
JOIN help_requests r ON r.id=related.related_id
LEFT JOIN raid_group_members m ON m.request_id=r.id AND m.state=0
LEFT JOIN raid_groups g ON g.id=m.group_id
WHERE r.taken_by_discord_user_id IS NOT NULL OR g.state=1 OR g.automatic_fill=0
   OR g.leader_discord_user_id IS NOT NULL OR g.staff_message_id IS NOT NULL;

CREATE TRIGGER individual_detach AFTER UPDATE OF taken_by_discord_user_id, state ON help_requests
WHEN (OLD.taken_by_discord_user_id IS NULL AND NEW.taken_by_discord_user_id IS NOT NULL)
  OR (OLD.state IN (0,1) AND NEW.state=3)
BEGIN
  UPDATE raid_groups SET state=3,outcome=1,staff_message_id=NULL,completed_at=NEW.updated_at,updated_at=NEW.updated_at
  WHERE id=(SELECT group_id FROM raid_group_members WHERE request_id=NEW.id AND state=0)
    AND current_member_count=1 AND state IN (0,1);
  UPDATE raid_group_members SET state=2,updated_at=NEW.updated_at WHERE request_id=NEW.id AND state=0;
END;

CREATE TRIGGER individual_credit AFTER UPDATE OF state ON help_requests
WHEN OLD.state=1 AND NEW.state=2 AND NEW.taken_by_discord_user_id IS NOT NULL
BEGIN
  INSERT INTO staff_leader_statistics(discord_user_id,helped_requests,successful_raids)
    VALUES(NEW.taken_by_discord_user_id,1,0)
    ON CONFLICT(discord_user_id) DO UPDATE SET helped_requests=helped_requests+1;
END;

CREATE TRIGGER individual_credit_delete AFTER DELETE ON help_requests
WHEN OLD.state=2 AND OLD.taken_by_discord_user_id IS NOT NULL
BEGIN
  DELETE FROM staff_leader_statistics WHERE discord_user_id=OLD.taken_by_discord_user_id
    AND helped_requests=1 AND successful_raids=0;
  UPDATE staff_leader_statistics SET helped_requests=helped_requests-1
    WHERE discord_user_id=OLD.taken_by_discord_user_id;
END;

CREATE TRIGGER activity_closed AFTER UPDATE OF state ON help_requests
WHEN OLD.state IN (0,1) AND NEW.state IN (2,3)
BEGIN
  UPDATE help_requests SET board_visible=NULL WHERE id=NEW.id AND board_visible=1;
  DELETE FROM recent_activity WHERE (platform,user_id) IN
    (SELECT OLD.source_platform,iif(OLD.source_platform=0,OLD.discord_user_id,OLD.twitch_user_id)
     UNION ALL SELECT 1,twitch_user_id FROM user_mappings WHERE OLD.source_platform=0
       AND discord_user_id=OLD.discord_user_id AND twitch_link_verified_at IS NOT NULL
     UNION ALL SELECT 0,discord_user_id FROM user_mappings WHERE OLD.source_platform=1
       AND twitch_user_id=OLD.twitch_user_id AND twitch_link_verified_at IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM open_request_sources s
      WHERE s.platform=recent_activity.platform AND s.user_id=recent_activity.user_id AND s.request_id<>OLD.id);
END;

CREATE INDEX live_assignments ON help_requests(id) WHERE state=1 AND taken_by_discord_user_id IS NOT NULL;
CREATE VIEW individually_busy AS
SELECT related.request_id FROM related_open_requests related
JOIN help_requests r ON r.id=related.related_id WHERE r.taken_by_discord_user_id IS NOT NULL AND r.state=1;

CREATE TRIGGER activity_take AFTER UPDATE OF taken_by_discord_user_id ON help_requests
WHEN OLD.taken_by_discord_user_id IS NULL AND NEW.taken_by_discord_user_id IS NOT NULL
BEGIN
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.id)
    AND id<>NEW.id;
END;

CREATE TRIGGER activity_release AFTER UPDATE OF taken_by_discord_user_id,state ON help_requests
WHEN OLD.state IN (0,1) AND (NEW.state IN (2,3) OR
  (OLD.taken_by_discord_user_id IS NOT NULL AND NEW.taken_by_discord_user_id IS NULL))
BEGIN
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=OLD.source_platform
              AND user_id=CASE OLD.source_platform WHEN 0 THEN OLD.discord_user_id ELSE OLD.twitch_user_id END)
    AND board_visible IS NULL AND id<>NEW.id
    AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
                WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-2700000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

CREATE TRIGGER activity_review AFTER UPDATE OF automatic_fill,state,leader_discord_user_id ON raid_groups
WHEN (OLD.automatic_fill=1 AND NEW.automatic_fill=0) OR (NEW.state=1 AND OLD.state=0)
  OR (NEW.state=0 AND NEW.leader_discord_user_id IS NOT NULL AND OLD.leader_discord_user_id IS NULL)
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL) AND EXISTS(
    SELECT 1 FROM raid_group_members m WHERE group_id=NEW.id AND state=0
      AND EXISTS(SELECT 1 FROM individually_busy WHERE request_id=m.request_id)
  ) THEN RAISE(ABORT,'requester taken') END;
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE OLD.automatic_fill=1 AND id IN (SELECT related_id FROM related_open_requests WHERE request_id IN
    (SELECT request_id FROM raid_group_members WHERE group_id=NEW.id AND state=0))
    AND board_visible=1;
END;

CREATE INDEX activity_page ON help_requests(game_mode,map_id,created_at,id) WHERE board_visible=1;
CREATE TRIGGER activity_dirty AFTER UPDATE OF board_visible,taken_by_discord_user_id,action_revision ON help_requests
WHEN NEW.board_visible IS NOT OLD.board_visible OR (NEW.board_visible=1 AND NEW.action_revision IS NOT OLD.action_revision)
BEGIN
  UPDATE activity_board_messages SET version=version+1 WHERE game_mode=NEW.game_mode;
END;

CREATE TRIGGER revoke_link AFTER UPDATE OF twitch_user_id,discord_user_id ON user_mappings
WHEN OLD.discord_user_id IS NOT NULL AND (NEW.discord_user_id IS NOT OLD.discord_user_id OR NEW.twitch_user_id IS NOT OLD.twitch_user_id)
BEGIN
  DELETE FROM twitch_link_attempts WHERE discord_user_id=OLD.discord_user_id;
  UPDATE user_mappings SET twitch_link_verified_at=NULL WHERE twitch_login=NEW.twitch_login AND twitch_link_verified_at IS NOT NULL;
  UPDATE help_requests SET action_revision=coalesce(action_revision,0)+1,
    board_visible=iif(taken_by_discord_user_id IS NOT NULL OR
      (board_visible=1 AND EXISTS(SELECT 1 FROM recent_activity WHERE platform=help_requests.source_platform
        AND user_id=iif(platform=0,help_requests.discord_user_id,help_requests.twitch_user_id))),1,NULL)
    WHERE id IN (SELECT id FROM help_requests WHERE source_platform=0 AND state IN (0,1) AND discord_user_id=OLD.discord_user_id
      UNION ALL SELECT id FROM help_requests WHERE source_platform=1 AND state IN (0,1) AND twitch_user_id=OLD.twitch_user_id);
END;

CREATE VIEW open_booking_protection AS
SELECT r.id,r.game_mode,r.map_id,r.created_at,r.taken_by_discord_user_id,
  (r.taken_by_discord_user_id IS NOT NULL OR coalesce(g.state=1 OR g.automatic_fill=0
    OR g.leader_discord_user_id IS NOT NULL OR g.staff_message_id IS NOT NULL,0)) AS protected
FROM help_requests r LEFT JOIN raid_group_members m ON m.request_id=r.id AND m.state=0
LEFT JOIN raid_groups g ON g.id=m.group_id WHERE r.state IN (0,1);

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
        WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.twitch_link_verified_at-2700000)
      AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id)),1,NULL)
    WHERE id IN (SELECT request_id FROM open_request_sources WHERE platform=0 AND user_id=NEW.discord_user_id);
END;

CREATE TRIGGER guard_taken_insert BEFORE INSERT ON raid_group_members
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL)
 AND (EXISTS(SELECT 1 FROM help_requests WHERE id=NEW.request_id AND taken_by_discord_user_id IS NOT NULL)
   OR (EXISTS(SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND (state=1 OR automatic_fill=0 OR leader_discord_user_id IS NOT NULL))
      AND EXISTS(SELECT 1 FROM individually_busy WHERE request_id=NEW.request_id)))
BEGIN
  SELECT RAISE(ABORT,'requester taken');
END;

CREATE TRIGGER guard_taken_move BEFORE UPDATE OF group_id,request_id,state ON raid_group_members
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL)
 AND (EXISTS(SELECT 1 FROM help_requests WHERE id=NEW.request_id AND taken_by_discord_user_id IS NOT NULL)
   OR (EXISTS(SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND (state=1 OR automatic_fill=0 OR leader_discord_user_id IS NOT NULL))
      AND EXISTS(SELECT 1 FROM individually_busy WHERE request_id=NEW.request_id)))
BEGIN
  SELECT RAISE(ABORT,'requester taken');
END;

CREATE TRIGGER activity_member_arrived AFTER INSERT ON raid_group_members
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM recent_activity)
BEGIN
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE EXISTS (SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND
    (automatic_fill=0 OR state=1 OR leader_discord_user_id IS NOT NULL OR staff_message_id IS NOT NULL))
    AND id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL;
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id)
    AND board_visible IS NULL AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-2700000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

CREATE TRIGGER activity_member_moved AFTER UPDATE OF group_id ON raid_group_members
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM recent_activity)
BEGIN
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE EXISTS (SELECT 1 FROM raid_groups WHERE id=NEW.group_id AND
    (automatic_fill=0 OR state=1 OR leader_discord_user_id IS NOT NULL OR staff_message_id IS NOT NULL))
    AND id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id)
    AND board_visible=1 AND taken_by_discord_user_id IS NULL;
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT related_id FROM related_open_requests WHERE request_id=NEW.request_id)
    AND board_visible IS NULL AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-2700000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

-- Bound the one-time backfill to the latest 1,000 bookings. Manual links do not supply a second source.
INSERT INTO recent_activity(platform,user_id,last_active_at)
SELECT source_platform,owner,max(created_at) FROM (
  SELECT state,source_platform,iif(source_platform=0,discord_user_id,twitch_user_id) owner,created_at
  FROM help_requests ORDER BY id DESC LIMIT 1000
) WHERE owner IS NOT NULL AND state IN (0,1)
  AND created_at BETWEEN unixepoch('now')*1000-2699999 AND unixepoch('now')*1000+999
GROUP BY source_platform,owner;
