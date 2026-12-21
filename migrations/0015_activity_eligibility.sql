-- A closed plan protects its members' specific bookings. Only live work occupies a person.
DROP VIEW unavailable_requesters;
CREATE VIEW unavailable_requesters AS
SELECT related.request_id FROM related_open_requests related
JOIN help_requests r ON r.id=related.related_id
LEFT JOIN raid_group_members m ON m.request_id=r.id AND m.state=0
LEFT JOIN raid_groups g ON g.id=m.group_id
WHERE r.taken_by_discord_user_id IS NOT NULL OR g.state=1 OR g.staff_message_id IS NOT NULL
   OR (related.request_id=r.id AND (g.automatic_fill=0 OR g.leader_discord_user_id IS NOT NULL));

DROP TRIGGER activity_review;
CREATE TRIGGER activity_freeze AFTER UPDATE OF automatic_fill,leader_discord_user_id ON raid_groups
WHEN NEW.state=0 AND EXISTS(SELECT 1 FROM recent_activity) AND ((OLD.automatic_fill=1 AND NEW.automatic_fill=0)
  OR (NEW.leader_discord_user_id IS NOT NULL AND OLD.leader_discord_user_id IS NULL))
BEGIN
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE board_visible=1 AND id IN (SELECT request_id FROM raid_group_members WHERE group_id=NEW.id AND state=0);
END;

-- Drive the join from current group members. A nested IN over related_open_requests
-- makes SQLite read all historical requests from each platform.
CREATE VIEW raid_member_bookings AS
SELECT m.group_id, s.id AS request_id
FROM raid_group_members m CROSS JOIN help_requests r ON r.id=m.request_id
CROSS JOIN help_requests s INDEXED BY open_discord_requests ON s.discord_user_id=r.discord_user_id
WHERE m.state=0 AND r.source_platform=0 AND s.source_platform=0 AND s.state IN (0,1)
UNION ALL
SELECT m.group_id, s.id
FROM raid_group_members m CROSS JOIN help_requests r ON r.id=m.request_id
CROSS JOIN help_requests s INDEXED BY help_requests_one_active_mode_map_per_twitch_id ON s.twitch_user_id=r.twitch_user_id
WHERE m.state=0 AND r.source_platform=1 AND s.source_platform=1 AND s.state IN (0,1)
UNION ALL
SELECT m.group_id, s.id
FROM raid_group_members m CROSS JOIN help_requests r ON r.id=m.request_id
CROSS JOIN user_mappings u ON u.discord_user_id=r.discord_user_id AND u.twitch_link_verified_at IS NOT NULL
CROSS JOIN help_requests s INDEXED BY help_requests_one_active_mode_map_per_twitch_id ON s.twitch_user_id=u.twitch_user_id
WHERE m.state=0 AND r.source_platform=0 AND s.source_platform=1 AND s.state IN (0,1)
UNION ALL
SELECT m.group_id, s.id
FROM raid_group_members m CROSS JOIN help_requests r ON r.id=m.request_id
CROSS JOIN user_mappings u ON u.twitch_user_id=r.twitch_user_id AND u.twitch_link_verified_at IS NOT NULL
CROSS JOIN help_requests s INDEXED BY open_discord_requests ON s.discord_user_id=u.discord_user_id
WHERE m.state=0 AND r.source_platform=1 AND s.source_platform=0 AND s.state IN (0,1);

-- The message save races with Take. Check the assignment again when the review becomes live.
CREATE TRIGGER activity_review AFTER UPDATE OF staff_message_id,state ON raid_groups
WHEN (NEW.state=0 AND OLD.staff_message_id IS NULL AND NEW.staff_message_id IS NOT NULL)
  OR (NEW.state=1 AND OLD.state=0)
BEGIN
  SELECT CASE WHEN EXISTS(SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL) AND EXISTS(
    SELECT 1 FROM raid_group_members m WHERE group_id=NEW.id AND state=0
      AND EXISTS(SELECT 1 FROM individually_busy WHERE request_id=m.request_id)
  ) THEN RAISE(ABORT,'requester taken') END;
END;

CREATE TRIGGER activity_begin_review AFTER UPDATE OF staff_message_id,state ON raid_groups
WHEN OLD.staff_message_id IS NULL AND OLD.state=0
  AND (NEW.state=1 OR (NEW.state=0 AND NEW.staff_message_id IS NOT NULL))
  AND EXISTS(SELECT 1 FROM recent_activity)
BEGIN
  UPDATE help_requests SET board_visible=NULL,action_revision=coalesce(action_revision,0)+1
  WHERE id IN (SELECT request_id FROM raid_member_bookings WHERE group_id=NEW.id)
    AND board_visible=1;
END;

CREATE TRIGGER activity_end_review AFTER UPDATE OF staff_message_id,state ON raid_groups
WHEN NEW.state=0 AND NEW.staff_message_id IS NULL AND (OLD.staff_message_id IS NOT NULL OR OLD.state=1)
  AND EXISTS(SELECT 1 FROM recent_activity)
BEGIN
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM raid_member_bookings WHERE group_id=NEW.id)
    AND board_visible IS NULL AND EXISTS (SELECT 1 FROM open_request_sources s JOIN recent_activity a USING(platform,user_id)
      WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-2700000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

-- A move ends the old membership and creates a new one. Only update bookings that changed eligibility.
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
      WHERE s.request_id=help_requests.id AND a.last_active_at>NEW.updated_at-2700000)
    AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);
END;

-- Seed the indexed owner lookups from live observations only. Do not scan retained bookings.
WITH owners(platform,user_id) AS MATERIALIZED (
  SELECT platform,user_id FROM recent_activity WHERE last_active_at>unixepoch('now')*1000-2700000
), contacts(platform,user_id) AS (
  SELECT platform,user_id FROM owners
  UNION ALL SELECT 1,u.twitch_user_id FROM owners a CROSS JOIN user_mappings u
    WHERE a.platform=0 AND u.discord_user_id=a.user_id AND u.twitch_link_verified_at IS NOT NULL
  UNION ALL SELECT 0,u.discord_user_id FROM owners a CROSS JOIN user_mappings u
    WHERE a.platform=1 AND u.twitch_user_id=a.user_id AND u.twitch_link_verified_at IS NOT NULL
)
UPDATE help_requests SET board_visible=1 WHERE id IN (
  SELECT r.id FROM contacts c CROSS JOIN help_requests r INDEXED BY open_discord_requests
    WHERE c.platform=0 AND r.discord_user_id=c.user_id AND r.source_platform=0 AND r.state IN (0,1)
  UNION ALL
  SELECT r.id FROM contacts c CROSS JOIN help_requests r INDEXED BY help_requests_one_active_mode_map_per_twitch_id
    WHERE c.platform=1 AND r.twitch_user_id=c.user_id AND r.source_platform=1 AND r.state IN (0,1)
) AND board_visible IS NULL AND NOT EXISTS(SELECT 1 FROM unavailable_requesters WHERE request_id=help_requests.id);

-- Discord orders posts by snowflake. Keep posts and cursors, and invalidate old page controls.
CREATE TABLE migration_0015_posts AS
SELECT message_id,row_number() OVER (ORDER BY length(message_id),message_id) AS position
FROM activity_board_messages WHERE message_id IS NOT NULL;
UPDATE activity_board_messages SET message_id=NULL,lease_token=NULL,lease_until=NULL,version=version+1;
UPDATE activity_board_messages SET message_id=(
  SELECT message_id FROM migration_0015_posts WHERE position=CASE game_mode WHEN 2 THEN 1 WHEN 0 THEN 2 ELSE 3 END
);
DROP TABLE migration_0015_posts;
