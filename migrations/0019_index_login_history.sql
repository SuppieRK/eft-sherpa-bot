-- One index covers the foreign key cascade and the open booking constraint.
-- Closed requests have a NULL key so the same viewer can book again.
DROP INDEX help_requests_one_active_mode_map_per_twitch;
CREATE UNIQUE INDEX help_requests_one_active_mode_map_per_twitch
  ON help_requests(twitch_login,game_mode,map_id,CASE WHEN state IN (0,1) THEN 1 END);
