# Installer setup

This guide is for the technical installer. The streamer must own all production accounts and applications.

## Prepare the accounts

Prepare these items:

- a streamer-owned [GitHub account](https://docs.github.com/en/get-started/start-your-journey/creating-an-account-on-github);
- a streamer-owned [Cloudflare account](https://developers.cloudflare.com/fundamentals/account/create-account/);
- a Twitch owner account with two-factor authentication;
- a separate Twitch bot account;
- a streamer-owned Discord application.

Use the [Twitch Developer Console](https://dev.twitch.tv/console/apps) to create the Twitch application. Use the [Discord Developer Portal](https://discord.com/developers/applications) to create the Discord application.

## Prepare Cloudflare

1. Sign in to the streamer-owned Cloudflare account.
2. Open **Workers & Pages**.
3. Select **Create application**.
4. Select a basic Worker template. Do not connect a Git repository.
5. Enter `eft-sherpa-bot` as the Worker name.
6. Deploy the template.
7. Record the `workers.dev` HTTPS URL.
8. Create a D1 database named `eft-sherpa-bot`.
9. Select the database and record its **Database ID**.
10. Open **Workers & Pages** and record the **Account ID** in **Account Details**.
11. Create a custom API token for the streamer account.
12. Give the token `Workers Scripts:Write` and `D1:Edit`.
13. Copy the token value when Cloudflare shows it.
14. Do not put the token in a repository file.

The first GitHub deployment replaces the template Worker. GitHub Actions controls later deployments.

Use the official Cloudflare instructions to [find the account ID](https://developers.cloudflare.com/fundamentals/account/find-account-and-zone-ids/), [create the D1 database](https://developers.cloudflare.com/d1/get-started/), and [create the API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/).

## Prepare Twitch

1. Create the Twitch application with the streamer owner account.
2. Record the client ID and client secret.
3. Put the client ID, client secret, bot login, and broadcaster login in `.dev.vars.operator`.
4. Run `npm run twitch:authorize` on the installer computer.
5. Open the URL that the command shows.
6. Sign in with the Twitch bot account.
7. Approve the requested scopes.
8. Ask the streamer to make the bot account a moderator.
9. Keep the Twitch IDs that the command adds to `.dev.vars.operator`.
10. Keep `.dev.vars` and `.dev.vars.operator` on the installer computer.

The user approval is a one-time action. GitHub creates a new application token during each deployment.

The [Twitch application guide](https://dev.twitch.tv/docs/authentication/register-app/) explains the client ID and client secret. A new client secret invalidates the previous client secret.

## Prepare Discord

Warning: **Reset Token** invalidates the previous Discord bot token. If you reset the token, replace every stored copy.

1. Create the Discord application with the streamer owner account.
2. Record **Application ID** and **Public Key** from **General Information**.
3. Open **Bot** and record the bot token. If Discord does not show a token, select **Reset Token** and record the new value.
4. Keep only **Guild Install** on the **Installation** page.
5. Set **Install Link** to **None**.
6. Install the application in the streamer server.
7. In Discord, open **User Settings**, then **Advanced**, and enable **Developer Mode**.
8. Create one request channel.
9. Create one staff channel.
10. Create one volunteer sherpa role.
11. Give the bot **View Channel**, **Send Messages**, and **Embed Links** in both channels.
12. Confirm that the bot can view both channels before you record their IDs.

The [Discord Developer Mode guide](https://support.discord.com/hc/en-us/articles/206346498) explains how to copy server, channel, role, and user IDs.

## Add GitHub environment values

Use the streamer fork for the streamer deployment. Use
[SuppieRK/eft-sherpa-bot](https://github.com/SuppieRK/eft-sherpa-bot) only for the maintainer test
deployment.

Each table has these columns:

- **GitHub type** tells you to use **Environment variables** or **Environment secrets**.
- **Enter this value** identifies the exact value to paste.
- **Get it here** gives the exact page, control, file key, or command-output field.
- **Format/check** identifies the expected format and a common incorrect value.

Do not add quotation marks, labels, or spaces around a value. A numeric Twitch or Discord ID is not a login name, display name, or mention.

1. Open the repository that will deploy the bot.
2. Select **Settings**.
3. Select **Environments**.
4. Select `production`.
5. For a `Variable` row, select **Add environment variable** under **Environment variables**.
6. For a `Secret` row, select **Add environment secret** under **Environment secrets**.
7. Enter the table value from **Name** in the GitHub **Name** field.
8. Enter the table value from **Enter this value** in the GitHub **Value** field.
9. Save the value.
10. Repeat these steps for each table row.

Do not use repository-level variables or secrets. Do not show a secret in a screenshot or message. Do not put a secret in a tracked file.

### Cloudflare values

| Name | GitHub type | Enter this value | Get it here | Format/check |
|---|---|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | `Variable` | The value labeled **Account ID** | Cloudflare dashboard: **Workers & Pages** → **Account Details** | Exactly 32 hexadecimal characters; do not use the account name |
| `D1_DATABASE_ID` | `Variable` | The value labeled **Database ID** for `eft-sherpa-bot` | Cloudflare dashboard: **D1 SQL database** → `eft-sherpa-bot` | UUID with hyphens; do not use the database name |
| `D1_DATABASE_NAME` | `Variable` | `eft-sherpa-bot` | Use this exact fixed value | Must match the D1 database name |
| `WORKER_NAME` | `Variable` | `eft-sherpa-bot` | Use this exact fixed value | Must match the placeholder Worker name |
| `WORKER_BASE_URL` | `Variable` | The complete public URL of the placeholder Worker | Cloudflare dashboard: **Workers & Pages** → `eft-sherpa-bot` → public route | Starts with `https://` and ends with `.workers.dev`; do not add a path |
| `CLOUDFLARE_API_TOKEN` | `Secret` | The token value that Cloudflare showed after creation | Cloudflare custom API token result page | Use the token value; do not use the token name or token ID |

### Twitch values

Run `npm run twitch:authorize` before you add these values. The command creates or updates the ignored files `.dev.vars` and `.dev.vars.operator`.

| Name | GitHub type | Enter this value | Get it here | Format/check |
|---|---|---|---|---|
| `TWITCH_BROADCASTER_USER_ID` | `Variable` | The value after `TWITCH_BROADCASTER_USER_ID=` | `.dev.vars.operator` on the installer computer | Digits only; do not use the broadcaster login |
| `TWITCH_BOT_USER_ID` | `Variable` | The value after `TWITCH_BOT_USER_ID=` | `.dev.vars.operator` on the installer computer | Digits only; do not use the bot login |
| `TWITCH_CLIENT_ID` | `Variable` | The value after `TWITCH_CLIENT_ID=` | `.dev.vars.operator` on the installer computer | Letters and digits; do not use a user ID |
| `TWITCH_CLIENT_SECRET` | `Secret` | The value after `TWITCH_CLIENT_SECRET=` | `.dev.vars.operator` on the installer computer | Use the application client secret; do not use an access token or refresh token |
| `TWITCH_EVENTSUB_SECRET` | `Secret` | The value after `TWITCH_EVENTSUB_SECRET=` | `.dev.vars` on the installer computer | The authorization command generates 64 hexadecimal characters |
| `SPIKE_DIAGNOSTICS_TOKEN` | `Secret` | The value after `SPIKE_DIAGNOSTICS_TOKEN=` | `.dev.vars` on the installer computer | The authorization command generates a different 64-character value |

### Discord values

Enable Discord Developer Mode before you copy a server, channel, role, or user ID.

| Name | GitHub type | Enter this value | Get it here | Format/check |
|---|---|---|---|---|
| `DISCORD_APPLICATION_ID` | `Variable` | The value labeled **Application ID** | Discord Developer Portal: the bot application → **General Information** | 17 to 20 digits; do not use the application name |
| `DISCORD_PUBLIC_KEY` | `Variable` | The value labeled **Public Key** | Discord Developer Portal: the bot application → **General Information** | Exactly 64 hexadecimal characters; this is not the bot token |
| `DISCORD_GUILD_ID` | `Variable` | The server ID | Discord: open the server menu → **Copy Server ID** | 17 to 20 digits; do not use the server name |
| `DISCORD_REQUEST_CHANNEL_ID` | `Variable` | The request channel ID | Discord: open the request channel menu → **Copy Channel ID** | 17 to 20 digits; the bot must have access to this channel |
| `DISCORD_STAFF_CHANNEL_ID` | `Variable` | The staff channel ID | Discord: open the staff channel menu → **Copy Channel ID** | 17 to 20 digits; use a different channel from the request channel |
| `DISCORD_VOLUNTEER_ROLE_ID` | `Variable` | The volunteer sherpa role ID | Discord: open the volunteer role menu → **Copy Role ID** | 17 to 20 digits; do not use the role name |
| `DISCORD_STREAMER_USER_ID` | `Variable` | The streamer's Discord user ID | Discord: open the streamer user menu → **Copy User ID** | 17 to 20 digits; do not use the display name or mention |
| `DISCORD_BOT_TOKEN` | `Secret` | The bot token that you recorded during Discord setup | Discord Developer Portal: the bot application → **Bot** → **Token** or **Reset Token** | Use the bot token; do not use the public key or client secret |
| `DISCORD_CLIENT_SECRET` | `Secret` | The client secret for the same application | Discord Developer Portal → **OAuth2** → **Client Secret** | Use at least 20 characters. Keep the bot token separate. |

### Bot settings

| Name | GitHub type | Enter this value | Get it here | Format/check |
|---|---|---|---|---|
| `COMMUNITY_ID` | `Variable` | `butcoffee` | Use this exact fixed value | Lowercase text |
| `RECIPIENT_LIMIT` | `Variable` | `4` | Use this exact fixed value | Positive integer; the raid leader uses a separate seat |

The legacy word `SPIKE` remains in one secret name. It does not enable a spike command.

## Complete the first deployment

Use [Streamer setup](STREAMER_SETUP.md) to run the configuration check and deployment. Then use [Upstream and deployment verification](UPSTREAM_RELEASE.md) for the smoke test.

## Upgrade to migrations 0017 through 0019

**Warning** Workers before migration 0017 delete old activity times. A Worker rollback alone cannot restore these times or undo the database changes. Pause requests and scheduled work before a database restore. A restore can discard later changes.

1. Save a D1 Time Travel bookmark. Record the number of open requests, raids and accounts.
2. Apply the pending migrations in order before you deploy the new Worker. Migration 0017 counts every open request by mode. It stops if the totals do not match. Migration 0018 replaces the page index, adds an index for raids without a leader and adds a view for all open requests. Migration 0019 indexes login history and updates activity times on assigned rows. It excludes retired accounts without a Discord contact from the ready count. It keeps the limit of one open request per login, mode and map. If a migration fails, stop the deployment and check the migration history.
3. Check that the request, raid and account counts did not change. Check that the sum of `activity_board_messages.open_count` equals the number of requests in state 0 or 1. Run `PRAGMA foreign_key_check`. It must return no rows.
4. Deploy the same revision and register the Discord commands again. Check `/activity` and `/requests` in the staff channel. No new setting is necessary. A previous activity time can be unavailable if the old Worker deleted it.
5. Before any login is retired, you can return to the 0018 Worker and keep the new indexes. After a retirement, use a forward fix. Older Workers can send calls to retired names. The 0017 Worker hides reserved requests. If you must return to 0016, pause writes and use the saved pre-0017 bookmark with the matching Worker and command list. Check the counts again before you resume service.

## Account links and staff activity

**Warning** Before an upgrade, check the bot permissions in Discord. The bot now checks all server channels and active threads where it can read messages. A previous channel list or an empty setting no longer limits activity checks. This includes private channels that the bot can read.

The technical installer must complete these steps before the first deployment with migration 0014.

1. Copy the HTTPS origin from `WORKER_BASE_URL`. Remove the final slash. The deployment uses this value for `OAUTH_ORIGIN`.
2. In Discord Developer Portal, open the bot application. Select **OAuth2** and **Redirects**. Add the origin followed by `/oauth/discord`. Save the change.
3. In Twitch Developer Console, open **Applications** and **Manage**. Add the origin followed by `/oauth/twitch` to the redirect URLs. Keep the existing URLs. Save the change.
4. Give the bot **View Channel** and **Read Message History** where activity should count. For voice channel chat, the bot also needs **Connect**. Keep the staff channel private. Tell members which channels count for activity. The Worker needs no Gateway connection or Message Content intent.
5. Check the two client secrets in the production environment. Keep Worker invocation logs off to exclude callback URLs. The bot uses each grant once. It stores the verified IDs and discards the access tokens.
6. Record a D1 Time Travel bookmark and the open request and raid counts. Apply the numbered migrations in order. Check that the counts stay the same. Existing manual links need verification before Discord booking. Migration 0014 checks the latest 1,000 bookings for initial activity.

Migration 0015 keeps all bookings and reservations. It restores eligible requests for viewers with activity in the last 45 minutes. It reuses existing staff messages in time order. After the next update, run `/activity` and check for PvE, PvP Seasonal and PvP in that order. Replace saved links. A Worker rollback alone keeps the new database rules and message assignments.

Migration 0016 extends the activity window to 60 minutes. It checks the latest 1,000 bookings for open requests that are 45 to 60 minutes old. It keeps newer activity times and existing assignments. It cannot recover expired chat times. A sherpa with four or more assignments must finish or release requests before taking another. A Worker rollback alone leaves the database limit and the 60-minute rules in place. The previous Worker can still expire activity after 45 minutes.

For a manual upgrade, set `triggers.crons` to `["* * * * *"]` in your local Wrangler configuration. After deployment, check that the Worker has one trigger that runs every minute.

Every minute the Worker discovers text, announcement, voice and stage channels and accessible active threads. It checks up to 18 channels per run and rotates through larger lists. It reads up to 100 recent messages per channel. It can miss older messages in busy channels. It stores only the latest activity time and source ID for open requesters. Messages from bots and webhooks do not count.

**Warning** An older Worker cannot manage individual assignments. Before rollback, pause new bookings, release each assignment, and stop the activity trigger. Restore the previous Worker and command list together. Keep the additive schema. A database restore can remove later bookings.
