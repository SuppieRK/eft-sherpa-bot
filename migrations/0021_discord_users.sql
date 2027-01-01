-- Incompatible with Worker 0020. Stop writes and save a recovery bookmark first.
-- Discord bookings belong to their submitter. Only a verified ID can carry
-- Twitch history across. Sherpas keep the credit for orphan history deleted here.
DROP VIEW viewer_events;
DROP VIEW individually_busy;
DROP VIEW assigned_sources;
DROP VIEW open_request_sources;
DROP TRIGGER revoke_link;
DROP TRIGGER verify_link;
DROP TRIGGER uncount_booking;
DROP TRIGGER individual_credit_delete;
DELETE FROM help_requests WHERE (source_platform=0 AND discord_user_id IS NULL)
 OR (source_platform=1 AND NOT EXISTS(SELECT 1 FROM user_mappings u
   WHERE u.twitch_user_id=help_requests.twitch_user_id AND u.discord_user_id IS NOT NULL
     AND u.twitch_link_verified_at IS NOT NULL));

CREATE TABLE users (
 discord_user_id TEXT PRIMARY KEY,
 discord_display_name TEXT,
 twitch_user_id TEXT UNIQUE,
 twitch_login TEXT,
 twitch_prompted INTEGER NOT NULL DEFAULT 0 CHECK(twitch_prompted IN (0,1)),
 last_active_at INTEGER,
 expiry_processed INTEGER CHECK(expiry_processed=1),
 CHECK((twitch_user_id IS NULL)=(twitch_login IS NULL))
) WITHOUT ROWID;
CREATE TABLE bookings (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 source_delivery_id TEXT NOT NULL UNIQUE,
 discord_user_id TEXT NOT NULL REFERENCES users(discord_user_id),
 in_game_name TEXT NOT NULL CHECK(length(trim(in_game_name)) BETWEEN 1 AND 64),
 game_mode INTEGER NOT NULL CHECK(game_mode IN (0,1,2)),
 map_id TEXT NOT NULL CHECK(length(trim(map_id))>0),
 objective TEXT NOT NULL CHECK(length(trim(objective)) BETWEEN 1 AND 150),
 notes TEXT CHECK(notes IS NULL OR length(trim(notes)) BETWEEN 1 AND 250),
 state INTEGER NOT NULL DEFAULT 1 CHECK(state IN (1,2,3)),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 taken_by_discord_user_id TEXT,
 action_revision INTEGER NOT NULL DEFAULT 0 CHECK(action_revision>=0),
 board_visible INTEGER CHECK(board_visible=1)
);

CREATE VIEW owned_history AS
 SELECT r.*,u.in_game_name saved_name,iif(source_platform=0,r.discord_user_id,u.discord_user_id) owner
 FROM help_requests r LEFT JOIN user_mappings u ON r.twitch_user_id=u.twitch_user_id;

INSERT INTO users
 SELECT h.owner,u.discord_display_name,
  iif(u.twitch_link_verified_at IS NOT NULL,u.twitch_user_id,NULL),
  iif(u.twitch_link_verified_at IS NOT NULL AND u.twitch_user_id IS NOT NULL,u.twitch_login,NULL),
  u.twitch_link_verified_at IS NOT NULL AND u.twitch_user_id IS NOT NULL,
  CASE WHEN h.has_open THEN nullif(max(coalesce(d.last_active_at,0),coalesce(t.last_active_at,0)),0) END,NULL
 FROM (SELECT owner,max(state IN (0,1)) has_open FROM owned_history GROUP BY owner) h
 LEFT JOIN user_mappings u ON u.discord_user_id=h.owner
 LEFT JOIN recent_activity d ON d.platform=0 AND d.user_id=h.owner
 LEFT JOIN recent_activity t ON t.platform=1 AND t.user_id=u.twitch_user_id AND u.twitch_link_verified_at IS NOT NULL;
CREATE TABLE activity_cutoff (at_ms INTEGER NOT NULL);
INSERT INTO activity_cutoff VALUES(unixepoch()*1000-3600000);
UPDATE users SET expiry_processed=1 WHERE last_active_at<=(SELECT at_ms FROM activity_cutoff);
INSERT INTO bookings
 SELECT id,iif(source_platform=0,source_delivery_id,'twitch:'||source_delivery_id),owner,
  CASE WHEN source_platform=1 AND lower(in_game_name)=twitch_login THEN coalesce(saved_name,in_game_name) ELSE in_game_name END,
  game_mode,map_id,objective,notes,max(state,1),created_at,updated_at,
  taken_by_discord_user_id,coalesce(action_revision,0)+1,NULL
 FROM owned_history;
DROP VIEW owned_history;
-- Never recycle an ID from a discarded request into an existing control.
UPDATE sqlite_sequence SET seq=max(seq,(SELECT seq FROM sqlite_sequence WHERE name='help_requests'))
 WHERE name='bookings' AND EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='help_requests');
DROP TABLE help_requests;
DROP TABLE recent_activity;
DROP TABLE user_mappings;
ALTER TABLE bookings RENAME TO help_requests;
DELETE FROM twitch_link_attempts;

-- A receipt only marks a delivery as handled. Signed deliveries expire after ten minutes.
CREATE TABLE receipts (
 platform INTEGER NOT NULL CHECK(platform IN (0,1)),
 delivery_id TEXT NOT NULL,
 event_type TEXT NOT NULL,
 received_at INTEGER NOT NULL,
 PRIMARY KEY(platform,delivery_id)
) WITHOUT ROWID;
INSERT INTO receipts SELECT platform,delivery_id,event_type,received_at FROM event_receipts
 WHERE received_at>(unixepoch()-3600)*1000;
DROP TABLE event_receipts;
ALTER TABLE receipts RENAME TO event_receipts;
CREATE INDEX event_receipts_received_idx ON event_receipts(received_at);

CREATE INDEX expiry_due ON users(last_active_at) WHERE expiry_processed IS NULL AND last_active_at IS NOT NULL;
CREATE INDEX latest_booking ON help_requests(discord_user_id,created_at DESC,id DESC);
CREATE INDEX open_discord_requests ON help_requests(discord_user_id,game_mode) WHERE state=1;
CREATE UNIQUE INDEX assigned_discord ON help_requests(discord_user_id)
 WHERE state=1 AND taken_by_discord_user_id IS NOT NULL;
CREATE INDEX activity_page ON help_requests(game_mode,map_id,created_at,id) WHERE board_visible=1;
CREATE INDEX live_assignments ON help_requests(taken_by_discord_user_id)
  WHERE state=1 AND taken_by_discord_user_id IS NOT NULL;
CREATE TRIGGER activity_capacity BEFORE UPDATE OF taken_by_discord_user_id ON help_requests
WHEN NEW.state=1 AND NEW.taken_by_discord_user_id IS NOT NULL
  AND NEW.taken_by_discord_user_id IS NOT OLD.taken_by_discord_user_id
  AND (SELECT count(*) FROM (
    SELECT 1 FROM help_requests WHERE state=1 AND taken_by_discord_user_id=NEW.taken_by_discord_user_id LIMIT 4
  ))=4
BEGIN
  SELECT RAISE(ABORT,'sherpa at capacity');
END;
CREATE INDEX reviewable_requests ON help_requests(game_mode,created_at,id)
  WHERE state=1;
CREATE TRIGGER staff_statistics_request_insert
AFTER INSERT ON help_requests
BEGIN
  UPDATE staff_statistics_summary
  SET submitted_requests = submitted_requests + 1,
      helped_requests = helped_requests + (NEW.state = 2),
      open_requests = open_requests + (NEW.state=1),
      canceled_requests = canceled_requests + (NEW.state = 3)
  WHERE singleton = 1;
END;
CREATE TRIGGER staff_statistics_request_delete
AFTER DELETE ON help_requests
BEGIN
  UPDATE staff_statistics_summary
  SET submitted_requests = submitted_requests - 1,
      helped_requests = helped_requests - (OLD.state = 2),
      open_requests = open_requests - (OLD.state=1),
      canceled_requests = canceled_requests - (OLD.state = 3)
  WHERE singleton = 1;
END;
CREATE TRIGGER staff_statistics_request_state_update
AFTER UPDATE OF state ON help_requests
WHEN (OLD.state = 2) <> (NEW.state = 2)
  OR (OLD.state=1) <> (NEW.state=1)
  OR (OLD.state = 3) <> (NEW.state = 3)
BEGIN
  UPDATE staff_statistics_summary
  SET helped_requests = helped_requests - (OLD.state = 2) + (NEW.state = 2),
      open_requests = open_requests - (OLD.state=1) + (NEW.state=1),
      canceled_requests = canceled_requests - (OLD.state = 3) + (NEW.state = 3)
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

UPDATE help_requests SET board_visible=1 WHERE state=1 AND
 (taken_by_discord_user_id IS NOT NULL OR (
    EXISTS(SELECT 1 FROM users u WHERE u.discord_user_id=help_requests.discord_user_id AND u.last_active_at IS NOT NULL AND u.expiry_processed IS NULL)
    AND NOT EXISTS(SELECT 1 FROM help_requests a WHERE a.discord_user_id=help_requests.discord_user_id AND a.state=1 AND a.taken_by_discord_user_id IS NOT NULL)));
UPDATE activity_board_messages AS b SET
 (open_count,available_count)=(SELECT count(*),count(board_visible) FILTER(WHERE taken_by_discord_user_id IS NULL)
 FROM help_requests WHERE game_mode=b.game_mode AND state=1),
 version=version+(version>0),anchor_map=NULL,anchor_time=NULL,anchor_id=NULL,direction=1;
CREATE TABLE integrity_check_21 (valid INTEGER NOT NULL CHECK(valid=1));
INSERT INTO integrity_check_21 SELECT
 NOT EXISTS(SELECT 1 FROM pragma_foreign_key_check)
 AND (SELECT count(*) FROM activity_board_messages)=3
 AND NOT EXISTS (
   SELECT 1 FROM activity_board_messages b
   WHERE b.open_count<>(SELECT count(*) FROM help_requests WHERE game_mode=b.game_mode AND state=1)
    OR b.available_count<>(SELECT count(*) FROM help_requests r JOIN users u USING(discord_user_id)
      WHERE r.game_mode=b.game_mode AND r.state=1 AND r.taken_by_discord_user_id IS NULL
      AND u.last_active_at>(SELECT at_ms FROM activity_cutoff)
      AND u.discord_user_id NOT IN (SELECT discord_user_id FROM help_requests WHERE state=1 AND taken_by_discord_user_id IS NOT NULL)))
 AND NOT EXISTS (
   SELECT 1 FROM help_requests r JOIN users u USING(discord_user_id)
   WHERE (r.board_visible IS 1)<>(r.state=1 AND (r.taken_by_discord_user_id IS NOT NULL OR
     (coalesce(u.last_active_at,0)>(SELECT at_ms FROM activity_cutoff) AND NOT EXISTS(
       SELECT 1 FROM help_requests a WHERE a.discord_user_id=r.discord_user_id AND a.state=1 AND a.taken_by_discord_user_id IS NOT NULL)))))

 AND (SELECT submitted_requests,helped_requests,open_requests,canceled_requests,credited_leader_count FROM staff_statistics_summary)=
 (SELECT count(*),count(*) FILTER(WHERE state=2),count(*) FILTER(WHERE state=1),count(*) FILTER(WHERE state=3),
 (SELECT count(*) FROM staff_leader_statistics) FROM help_requests);
DROP TABLE integrity_check_21;
DROP TABLE activity_cutoff;

CREATE TRIGGER count_booking AFTER INSERT ON help_requests WHEN NEW.state=1
BEGIN
  UPDATE activity_board_messages SET open_count=open_count+1,
    available_count=available_count+(NEW.board_visible IS 1 AND NEW.taken_by_discord_user_id IS NULL),
    version=version+(version>0)
  WHERE game_mode=NEW.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;
CREATE TRIGGER uncount_booking AFTER DELETE ON help_requests WHEN OLD.state=1
BEGIN
  UPDATE activity_board_messages SET open_count=open_count-1,
    available_count=available_count-(OLD.board_visible IS 1 AND OLD.taken_by_discord_user_id IS NULL),
    version=version+(version>0)
  WHERE game_mode=OLD.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;
CREATE TRIGGER activity_dirty AFTER UPDATE OF state,taken_by_discord_user_id,action_revision ON help_requests
WHEN (OLD.state=1)<>(NEW.state=1)
 OR (NEW.state=1 AND (OLD.board_visible IS NOT NEW.board_visible
      OR OLD.taken_by_discord_user_id IS NOT NEW.taken_by_discord_user_id
      OR (NEW.board_visible=1 AND NEW.action_revision IS NOT OLD.action_revision)))
BEGIN
  UPDATE activity_board_messages SET
    open_count=open_count-(OLD.state=1)+(NEW.state=1),
    available_count=available_count
      -(OLD.state=1 AND OLD.board_visible IS 1 AND OLD.taken_by_discord_user_id IS NULL)
      +(NEW.state=1 AND NEW.board_visible IS 1 AND NEW.taken_by_discord_user_id IS NULL),
    version=version+(version>0)
  WHERE game_mode=NEW.game_mode;
  SELECT CASE WHEN changes()<>1 THEN RAISE(ABORT,'missing mode counts') END;
END;

-- Batch the change in availability once per affected mode. Individual actions
-- update action_revision and count their own row via activity_dirty.
-- A newer activity time alone redraws a list at most once every five minutes.
-- A higher seen value redraws it at once.
ALTER TABLE activity_board_messages ADD COLUMN rendered_at INTEGER NOT NULL DEFAULT 0;
CREATE VIEW visibility(owner,show,seen) AS SELECT NULL,NULL,NULL WHERE 0;
CREATE TRIGGER sync_visibility INSTEAD OF INSERT ON visibility
BEGIN
 UPDATE activity_board_messages SET available_count=available_count+delta,version=version+(version>0)
 FROM (SELECT game_mode AS mode,sum(NEW.show-(board_visible IS 1)) AS delta
 FROM help_requests WHERE discord_user_id=NEW.owner AND state=1 AND taken_by_discord_user_id IS NULL
 GROUP BY game_mode)
 WHERE game_mode=mode AND (delta<>0 OR (version>0 AND NEW.seen-rendered_at>=300000 AND (version=rendered OR lease_token IS NOT NULL)));
 UPDATE help_requests SET board_visible=nullif(NEW.show,0)
 WHERE state=1 AND discord_user_id=NEW.owner AND taken_by_discord_user_id IS NULL AND (board_visible IS 1)<>NEW.show;
END;
CREATE TRIGGER activity_take AFTER UPDATE OF taken_by_discord_user_id ON help_requests
WHEN NEW.state=1 AND OLD.taken_by_discord_user_id IS NULL AND NEW.taken_by_discord_user_id IS NOT NULL
BEGIN
 INSERT INTO visibility VALUES(NEW.discord_user_id,0,0);
END;
CREATE TRIGGER activity_release AFTER UPDATE OF taken_by_discord_user_id,state ON help_requests
WHEN OLD.discord_user_id=NEW.discord_user_id AND OLD.state=1 AND OLD.taken_by_discord_user_id IS NOT NULL AND (NEW.state<>1 OR NEW.taken_by_discord_user_id IS NULL)
BEGIN
 INSERT INTO visibility SELECT NEW.discord_user_id,1,0 FROM users
  WHERE discord_user_id=NEW.discord_user_id AND last_active_at>NEW.updated_at-3600000;
END;
CREATE TRIGGER activity_closed AFTER UPDATE OF state ON help_requests
WHEN OLD.state=1 AND NEW.state<>1
BEGIN
 UPDATE users SET last_active_at=NULL,expiry_processed=NULL WHERE discord_user_id=NEW.discord_user_id
 AND last_active_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1);
END;
CREATE TRIGGER activity_renewal AFTER UPDATE OF last_active_at,expiry_processed,twitch_user_id,twitch_login ON users
WHEN NEW.last_active_at IS NOT NULL OR NEW.twitch_user_id IS NOT OLD.twitch_user_id
BEGIN
 INSERT INTO visibility SELECT NEW.discord_user_id,NEW.expiry_processed IS NULL,
  CASE WHEN NEW.expiry_processed=1 THEN 0 WHEN NEW.twitch_login IS NOT OLD.twitch_login THEN 9e15 ELSE NEW.last_active_at END
 WHERE NEW.last_active_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1 AND taken_by_discord_user_id IS NOT NULL);
 -- Assigned rows stay on the list after expiry, so expiry alone changes nothing to draw.
 UPDATE activity_board_messages SET version=version+1 WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL)
 AND (NEW.expiry_processed IS NULL OR OLD.expiry_processed=1)
 AND (NEW.last_active_at-rendered_at>=300000 OR OLD.last_active_at IS NULL OR OLD.expiry_processed=1 OR NEW.twitch_login IS NOT OLD.twitch_login)
 AND game_mode IN (SELECT game_mode FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1 AND taken_by_discord_user_id IS NOT NULL);
END;

CREATE INDEX search_discord ON users(discord_display_name COLLATE NOCASE);
CREATE INDEX search_twitch ON users(twitch_login COLLATE NOCASE) WHERE twitch_login IS NOT NULL;
CREATE INDEX search_eft ON help_requests(in_game_name COLLATE NOCASE,discord_user_id);
CREATE TRIGGER forget_link BEFORE DELETE ON users BEGIN
 DELETE FROM twitch_link_attempts WHERE discord_user_id=OLD.discord_user_id;
END;
