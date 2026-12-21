-- Keep the same bounded seek for every open booking, including reserved ones.
DROP INDEX reviewable_requests;
CREATE INDEX reviewable_requests ON help_requests(game_mode,created_at,id)
  WHERE state IN (0,1);

-- Busy viewers and released assignments must seek past leader-reserved follow-ups.
CREATE INDEX unreserved_raid ON raid_groups(game_mode,map_id,sort_key)
  WHERE state=0 AND automatic_fill=1 AND leader_discord_user_id IS NULL
    AND current_member_count<requester_capacity;

-- LEGACY_RAID_BOARD: only protected rows need a lookup of the current raid.
-- Use the same status for display and the final confirmation guard.
CREATE VIEW open_request_review AS
SELECT r.*, m.group_id, g.staff_message_id,
  CASE WHEN r.protected IS NULL THEN 0
       WHEN r.taken_by_discord_user_id IS NOT NULL THEN 1
       WHEN g.state=1 THEN 2
       WHEN g.staff_message_id IS NOT NULL THEN 3
       WHEN g.automatic_fill=0 OR g.leader_discord_user_id IS NOT NULL THEN 4
       ELSE 5 END AS status
FROM help_requests r
LEFT JOIN raid_group_members m ON m.request_id=r.id AND m.state=0 AND r.protected=1
LEFT JOIN raid_groups g ON g.id=m.group_id
WHERE r.state IN (0,1);
