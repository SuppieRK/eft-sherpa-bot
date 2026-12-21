# staff-user-directory Specification

## Purpose
TBD - created by archiving change add-staff-stats-command. Update Purpose after archive.
## Requirements
### Requirement: Staff can inspect Twitch-first user identity state
Discord SHALL expose `/users` only to the configured streamer and current volunteer sherpas in the configured staff channel. It SHALL list retained `user_mappings` records in normalized Twitch-login order. Each row SHALL show the Twitch login or a retired account label, whether a stable Twitch user ID has been observed, the linked Discord member with a verified or unverified label or `Not linked`, and the stored Escape from Tarkov name or `Missing`. Leader and member mentions SHALL render without sending notifications.

The command SHALL NOT call the list a mandatory registration, require a Discord link, or expose a user record to an unauthorized caller. It SHALL NOT expose stable Twitch or Discord numeric IDs as plain text.

#### Scenario: Staff inspect a complete identity
- **WHEN** an authorized caller views a user with observed Twitch identity, linked Discord member, and Escape from Tarkov name
- **THEN** the row shows the Twitch login, observed Twitch state, rendered Discord member, and in-game name without pinging the member

#### Scenario: Optional identity details are absent
- **WHEN** a retained Twitch login has no stable Twitch ID, Discord link, or Escape from Tarkov name
- **THEN** the row labels Twitch as not yet observed, Discord as optional and not linked, and the in-game name as missing

#### Scenario: Unauthorized caller invokes users
- **WHEN** a caller is neither the configured streamer nor a current volunteer sherpa
- **THEN** the bot returns only a short ephemeral denial and reveals no user record or aggregate user count

#### Scenario: Authorized caller invokes users outside the staff channel
- **WHEN** the configured streamer or a current volunteer sherpa invokes `/users` outside the configured staff channel
- **THEN** the bot returns only a short ephemeral denial and reveals no user record or aggregate user count

### Requirement: User pages use bounded stateless pagination
`/users` SHALL return one ephemeral embed containing at most ten users. It SHALL use stable Twitch-login keyset order and stateless Previous and Next buttons that encode only the version, direction, and page boundary needed to query the adjacent page. It SHALL NOT store page state or message identity in D1 and SHALL NOT use SQL `OFFSET`.

The first page SHALL disable Previous. The last page SHALL disable Next. A page SHALL offer a selector for the displayed users. A page interaction SHALL reauthorize the caller and configured staff channel, read current mapping state, and replace the same ephemeral response. Inserted, updated, or removed mappings MAY change later pages without corrupting the stable order.

#### Scenario: More than ten users exist
- **WHEN** authorized staff invoke `/users` with more than ten retained mappings
- **THEN** the first ten Twitch logins appear in stable order, Previous is disabled, and Next is available

#### Scenario: Staff move to the next page
- **WHEN** authorized staff select Next
- **THEN** the same ephemeral response shows at most the next ten Twitch logins and offers valid adjacent-page controls

#### Scenario: Staff return to the previous page
- **WHEN** authorized staff select Previous from a later page
- **THEN** a descending keyset read is reversed for display and the same response shows the preceding Twitch-login page in ascending order

#### Scenario: Directory state changes between pages
- **WHEN** a mapping is added or corrected after one page was rendered
- **THEN** the next interaction queries current D1 state from its encoded boundary without relying on stored session state

### Requirement: Directory corrections
Staff SHALL be able to add a missing EFT name or correct one that exactly matches the Twitch login. Keep that value until staff confirm an edit. Recheck the displayed Twitch ID, including an absent ID, and the previous name state on submission. A stale form SHALL leave the profile unchanged. Render EFT names as literal text. Only the streamer SHALL be able to reset a Discord link after confirmation. A user SHALL verify both accounts to establish a new link. Staff SHALL NOT assign a Discord member manually.

#### Scenario: A stale reset is confirmed
- **WHEN** the verified pair changes after the confirmation opens
- **THEN** the older confirmation leaves the new link intact
