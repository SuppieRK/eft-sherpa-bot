-- A board edit consumes the pending flag when it claims the page. A newer
-- observation during the Discord call can therefore schedule the next edit.
ALTER TABLE activity_board_messages ADD COLUMN activity_pending INTEGER NOT NULL DEFAULT 0;
-- 0021 did not track skipped timestamp edits. Refresh each existing post
-- once after its wait. Unpublished and already dirty modes need no change.
UPDATE activity_board_messages SET activity_pending=1
WHERE message_id IS NOT NULL AND version>0 AND version=rendered;
DROP TRIGGER activity_renewal;

-- Recompute visibility on expiry or return.
CREATE TRIGGER activity_renewal AFTER UPDATE OF last_active_at,expiry_processed,twitch_login ON users
WHEN (NEW.last_active_at IS NOT NULL AND (OLD.last_active_at IS NULL
 OR NEW.expiry_processed IS NOT OLD.expiry_processed))
 OR ((NEW.last_active_at IS NULL OR NEW.expiry_processed=1) AND NEW.twitch_login IS NOT OLD.twitch_login)
BEGIN
 INSERT INTO visibility SELECT NEW.discord_user_id,NEW.expiry_processed IS NULL,CASE WHEN NEW.expiry_processed IS NULL THEN NEW.last_active_at ELSE 0 END
 WHERE NEW.last_active_at IS NOT NULL AND (OLD.last_active_at IS NULL OR NEW.expiry_processed IS NOT OLD.expiry_processed)
 AND NOT EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1 AND taken_by_discord_user_id IS NOT NULL);
 -- Assigned requests stay visible on expiry.
 UPDATE activity_board_messages SET version=version+1 WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL)
 AND (NEW.expiry_processed IS NULL OR NEW.twitch_login IS NOT OLD.twitch_login)
 AND game_mode IN (SELECT game_mode FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1 AND taken_by_discord_user_id IS NOT NULL);
END;

-- At most one assigned mode, otherwise one indexed existence check per mode.
CREATE TRIGGER activity_refresh AFTER UPDATE OF last_active_at,twitch_login ON users
WHEN OLD.expiry_processed IS NULL AND NEW.expiry_processed IS NULL
 AND OLD.last_active_at IS NOT NULL
 AND (NEW.last_active_at>OLD.last_active_at OR NEW.twitch_login IS NOT OLD.twitch_login)
BEGIN
 -- Release and transfer can hide idle runs before the next expiry sweep.
 -- Without an assignment all open runs have the same visibility.
 INSERT INTO visibility SELECT NEW.discord_user_id,1,0
 WHERE NEW.last_active_at>OLD.last_active_at
 AND (SELECT board_visible IS NULL FROM help_requests
        WHERE discord_user_id=NEW.discord_user_id AND state=1 LIMIT 1)
 AND NOT EXISTS(SELECT 1 FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1 AND taken_by_discord_user_id IS NOT NULL);
 -- While an edit is in flight, rendered_at still belongs to the previous
 -- page. Let the next claim check the interval against the new edit time.
 UPDATE activity_board_messages SET activity_pending=1,
 version=version+(NEW.twitch_login IS NOT OLD.twitch_login OR (lease_token IS NULL AND NEW.last_active_at-rendered_at>=300000))
 WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL)
 AND (activity_pending=0 OR NEW.twitch_login IS NOT OLD.twitch_login OR (lease_token IS NULL AND NEW.last_active_at-rendered_at>=300000))
 AND coalesce((SELECT game_mode FROM help_requests WHERE discord_user_id=NEW.discord_user_id AND state=1 AND taken_by_discord_user_id IS NOT NULL)=activity_board_messages.game_mode,
 EXISTS(SELECT 1 FROM help_requests r WHERE r.discord_user_id=NEW.discord_user_id AND r.state=1 AND r.game_mode=activity_board_messages.game_mode));
END;
