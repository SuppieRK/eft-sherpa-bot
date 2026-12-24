// Use only internal SQL expressions here. Bind all account IDs as parameters.

/** The Discord account of a viewer known by one (platform, account) pair. */
const discordAccount = (platform: string, user: string) =>
  `iif(${platform}=0,${user},(SELECT discord_user_id FROM user_mappings
    WHERE twitch_user_id=${user} AND twitch_link_verified_at IS NOT NULL))`;

const twitchAccount = (platform: string, user: string) =>
  `iif(${platform}=1,${user},(SELECT twitch_user_id FROM user_mappings
    WHERE discord_user_id=${user} AND twitch_link_verified_at IS NOT NULL))`;

const booked = (platform: string, user: string) => [
  `source_platform=0 AND state IN (0,1) AND discord_user_id=${discordAccount(platform, user)}`,
  `source_platform=1 AND state IN (0,1) AND twitch_user_id=${twitchAccount(platform, user)}`,
];

/** Every open booking the viewer may act on, from either platform. */
export const openBookings = (columns: string, platform: string, user: string) =>
  booked(platform, user)
    .map((owned) => `SELECT ${columns} FROM help_requests WHERE ${owned}`)
    .join(" UNION ALL ");

export const hasOpenBooking = (platform: string, user: string) =>
  `(${booked(platform, user)
    .map((owned) => `EXISTS(SELECT 1 FROM help_requests WHERE ${owned})`)
    .join(" OR ")})`;

/** The Discord account that can answer for a booking row. */
export const bookingContact = (row: string) =>
  `iif(${row}.source_platform=0,${row}.discord_user_id,(SELECT discord_user_id FROM user_mappings
    WHERE twitch_user_id=${row}.twitch_user_id AND twitch_link_verified_at IS NOT NULL))`;

/** Whether either account of a booking row was seen after the given time. */
export const seenSince = (row: string, time: string) =>
  `(EXISTS(SELECT 1 FROM recent_activity WHERE platform=0 AND expiry_processed IS NULL
      AND last_active_at>${time} AND user_id=${bookingContact(row)})
    OR EXISTS(SELECT 1 FROM recent_activity WHERE platform=1 AND expiry_processed IS NULL
      AND last_active_at>${time} AND user_id=iif(${row}.source_platform=1,${row}.twitch_user_id,
        (SELECT twitch_user_id FROM user_mappings
          WHERE discord_user_id=${row}.discord_user_id AND twitch_link_verified_at IS NOT NULL))))`;
