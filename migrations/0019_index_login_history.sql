-- One index covers the foreign key cascade and the open booking constraint.
-- Closed requests have a NULL key so the same viewer can book again.
DROP INDEX help_requests_one_active_mode_map_per_twitch;
CREATE UNIQUE INDEX help_requests_one_active_mode_map_per_twitch
  ON help_requests(twitch_login,game_mode,map_id,CASE WHEN state IN (0,1) THEN 1 END);

-- Assigned rows also show last activity. Refresh the time without changing eligibility.
DROP TRIGGER activity_renewal;
DROP TRIGGER activity_arrival;
CREATE TRIGGER activity_arrival AFTER INSERT ON recent_activity
BEGIN
  UPDATE activity_board_messages SET version=version+1
    WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL) AND game_mode IN (SELECT game_mode FROM help_requests
      WHERE board_visible=1 AND id IN (
        SELECT request_id FROM open_request_sources WHERE platform=NEW.platform AND user_id=NEW.user_id));
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=NEW.platform AND user_id=NEW.user_id)
    AND board_visible IS NULL AND protected IS NULL;
END;

-- An unreachable Twitch account cannot be taken. Keep the last known time for
-- /requests and use the normal expiry path so existing assignments stay visible.
CREATE TRIGGER retire_twitch_activity AFTER UPDATE OF twitch_login,discord_user_id ON user_mappings
WHEN NEW.twitch_login GLOB 'retired-*' AND (NEW.twitch_link_verified_at IS NULL OR NEW.discord_user_id IS NULL)
BEGIN
  UPDATE recent_activity SET expiry_processed=1
    WHERE platform=1 AND user_id=NEW.twitch_user_id AND expiry_processed IS NULL;
END;

-- Ignore delayed chat deliveries until the stable ID has a usable login again.
CREATE TRIGGER ignore_retired_chat BEFORE INSERT ON recent_activity
WHEN NEW.platform=1 AND EXISTS(SELECT 1 FROM user_mappings
  WHERE twitch_user_id=NEW.user_id AND twitch_login GLOB 'retired-*'
    AND (twitch_link_verified_at IS NULL OR discord_user_id IS NULL))
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER activity_renewal AFTER UPDATE OF last_active_at ON recent_activity
BEGIN
  -- The 0016 Worker updates only the time during a rolling upgrade.
  UPDATE recent_activity SET expiry_processed=NULL
    WHERE NEW.expiry_processed IS 1 AND platform=NEW.platform AND user_id=NEW.user_id;
  UPDATE activity_board_messages SET version=version+1
    WHERE version>0 AND (version=rendered OR lease_token IS NOT NULL) AND game_mode IN (SELECT game_mode FROM help_requests
      WHERE board_visible=1 AND id IN (
        SELECT request_id FROM open_request_sources WHERE platform=NEW.platform AND user_id=NEW.user_id));
  UPDATE help_requests SET board_visible=1
  WHERE id IN (SELECT request_id FROM open_request_sources
               WHERE platform=NEW.platform AND user_id=NEW.user_id)
    AND board_visible IS NULL AND protected IS NULL;
END;
