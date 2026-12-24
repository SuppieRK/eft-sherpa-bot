# Cross-Platform Commands Specification

## Individual requests (issue #67)

Keep `/queue` and `!queue`. Show the assignment first, then open mode and map pairs by booking time and ID. Never promise a position, ETA or raid order. Only Discord can show the assigned Discord ID. On Twitch use a verified login when available.

This rule replaces all earlier requirements below for group raids, board controls and queue positions. Unrelated requirements still apply.


## Purpose

Define the shared viewer commands, Discord identity association, response formatting, and inbound-delivery safety.
## Requirements
### Requirement: Shared public command words
Discord SHALL expose `/request` with a required game-mode choice and `/queue` and `/cancel` to viewers. Discord SHALL also expose `/activity`, `/stats` and `/users` as staff-only commands that operate only in the configured staff channel. Twitch SHALL expose `!request [mode] [map] [goal]` and `!queue`; it SHALL NOT expose `!stats` or `!users`. Queue SHALL accept no arguments. Twitch repeat-message markers SHALL be ignored for `!queue` and `!request`. A goal containing only these markers uses the default. `/position`, `!position`, and `/spike` SHALL NOT be registered public commands.

#### Scenario: Queue is checked on either platform
- **WHEN** `/queue` or `!queue` is invoked
- **THEN** the reply reports the assignment or next mode-scoped position and lists the other open requests. Discord identifies the leader. Twitch uses a verified leader login when available and otherwise directs the viewer to Discord

#### Scenario: Caller has no request
- **WHEN** a caller without an active request checks queue
- **THEN** the bot returns only short platform-specific request guidance without revealing another viewer

#### Scenario: Request omits game mode
- **WHEN** a viewer attempts to submit a request without selecting or typing a supported mode
- **THEN** no request is created and the bot gives short guidance for PvP Seasonal, PvP, and PvE

#### Scenario: Staff requests statistics in Discord
- **WHEN** the configured streamer or a current volunteer sherpa invokes `/stats` in the configured staff channel
- **THEN** Discord routes the command to the staff statistics workflow

#### Scenario: Staff requests users in Discord
- **WHEN** the configured streamer or a current volunteer sherpa invokes `/users` in the configured staff channel
- **THEN** Discord routes the command to the staff user-directory workflow

#### Scenario: Staff command is used outside the staff channel
- **WHEN** the configured streamer or a current volunteer sherpa invokes `/stats` or `/users` outside the configured staff channel
- **THEN** the bot returns only a short ephemeral denial and does not reveal statistics or identity data

#### Scenario: Viewer types a staff command in Twitch
- **WHEN** a Twitch viewer sends `!stats` or `!users`
- **THEN** the bot treats it as ordinary chat and sends no command reply


### Requirement: Queue reports personal mode position
Queue SHALL select the caller's earliest active request by effective raid service order. It SHALL report that request's mode and map, its ordinal among current requesters in that mode ordered by raid and membership placement, and preceding raids in global effective order. Other active mode-and-map pairs SHALL remain available. Discord and Twitch SHALL use the same order and retain independent 100-request and 50-raid exactness limits. Reads SHALL remain capped and indexed. Queue SHALL omit aggregate totals, internal references, stable IDs, identity-link state, and request notes. The ordinal SHALL describe requester order within the selected mode rather than a seat in one raid.

#### Scenario: A later request is pinned ahead
- **WHEN** the streamer pins its planned raid to the top
- **THEN** both queue commands select and report positions according to the new effective order

#### Scenario: Caller has multiple active requests
- **WHEN** a caller has several active mode-and-map pairs
- **THEN** Queue selects the earliest in effective service order and names the other pairs without internal references or private notes

#### Scenario: Viewer is beyond an exactness limit
- **WHEN** more than the capped preceding work exists
- **THEN** Queue reports its existing lower bound without scanning the complete backlog

### Requirement: Verify both accounts once
Discord SHALL expose `/link-twitch` without options. A private browser link SHALL bind the invoking Discord ID, the browser, each single-use phase and a ten-minute expiry. The Worker SHALL verify Discord before Twitch, retain only the verified identity and reject conflicting verified pairs. Existing manual associations alone SHALL grant no cross-platform rights.

#### Scenario: An account changes
- **WHEN** the streamer confirms a reset in `/users`
- **THEN** pending authorizations and cross-platform access end, and each original author retains their requests

#### Scenario: A viewer cancels
- **WHEN** a requester selects an open booking through `/cancel` in the request channel and confirms
- **THEN** the bot checks ownership and revision again, withdraws only that booking and updates affected raids without credit

### Requirement: Discord command references use inline code
Every Discord bot reply that refers to a slash command SHALL surround the complete command reference with backticks.

#### Scenario: Board access is denied
- **WHEN** a caller invokes `/board` outside the authorized staff context
- **THEN** the private guidance renders `/board` as inline code

### Requirement: Inbound commands are authenticated and idempotent
The system SHALL verify platform signatures and a ten-minute timestamp window before parsing private data. It SHALL validate complete Twitch request arguments in memory before any D1 operation. Invalid Twitch request guidance SHALL be best-effort and SHALL NOT claim a delivery receipt, observe identity, run receipt maintenance, or otherwise access D1. The system SHALL retain completed delivery protection for 24 hours and purge expired receipts only through bounded leased maintenance on the one-minute schedule. Discord request creation SHALL use its source-delivery uniqueness instead of storing a redundant mutation receipt. Take, Release, Complete, Cancel, withdrawal and Remove SHALL validate and consume the current request revision atomically. These six actions SHALL NOT claim a separate delivery receipt. Each other Discord mutation SHALL either commit its completion receipt atomically with the guarded D1 mutation or retain an incomplete retryable receipt until the durable mutation succeeds. For valid commands, Twitch SHALL check for an exact stored delivery before it performs command-side D1 work, SHALL store a new reply with the command result atomically, and SHALL permit only the stored winner to send a reply or synchronize the board. A failed persisted Twitch reply SHALL remain eligible for one atomically claimed retry.

#### Scenario: Twitch request arguments are invalid
- **WHEN** a signed Twitch request command is missing a mode, map, or valid goal
- **THEN** the bot sends best-effort guidance without reading or writing D1, even when receipt cleanup is due

#### Scenario: Discord request modal repeats
- **WHEN** Discord repeats the same valid request-modal delivery
- **THEN** source-delivery uniqueness returns the existing request without a separate Discord receipt or duplicate queue state
- **AND** the bot repeats the original success confirmation without renewing activity, distinct from a new submission for an open booking

#### Scenario: Discord mutation fails after it is claimed
- **WHEN** a guarded Discord mutation fails before its durable state commits
- **THEN** a later exact delivery can reclaim or retry it and the failed attempt is not recorded as complete

#### Scenario: Discord reclaims an abandoned exact delivery
- **WHEN** the wall-clock claim lease expires and another Worker reclaims the same signed interaction
- **THEN** the new random claim token fences completion and release so the stale Worker cannot alter the newer claim

#### Scenario: Discord mutation repeats after commit
- **WHEN** a completed Discord mutation delivery repeats
- **THEN** it does not apply the state transition or its external effect again

#### Scenario: Twitch delivery repeats after its receipt exists
- **WHEN** a committed Twitch delivery is received again
- **THEN** the Worker reads the stored reply state before command processing and performs no repeated identity, request, queue, or board mutation work

#### Scenario: Twitch delivery overlaps while reply is pending
- **WHEN** several copies of one signed Twitch command overlap before the first reply finishes
- **THEN** the stored winning receipt permits at most one platform reply and one canonical-board synchronization

#### Scenario: Twitch command processing claim is abandoned
- **WHEN** a Worker stops after claiming a Twitch command but before storing its reply
- **THEN** a later exact delivery can reclaim the expired processing lease and rerun the idempotent command work

#### Scenario: Twitch send acknowledgement is ambiguous
- **WHEN** Twitch may have accepted a reply but the Worker cannot durably record success
- **THEN** the stored send token suppresses automatic resend and the system records safe diagnostic evidence instead of risking a duplicate message

#### Scenario: Failed Twitch reply is retried concurrently
- **WHEN** several repeated deliveries observe the same failed Twitch reply
- **THEN** one delivery atomically claims and retries the stored reply

#### Scenario: A valid signature has a stale timestamp
- **WHEN** a Discord or Twitch delivery is outside the ten-minute replay window
- **THEN** the system rejects it before parsing or storing the delivery

#### Scenario: An old receipt passes retention
- **WHEN** receipt maintenance runs more than 24 hours after that receipt was accepted
- **THEN** the bounded background batch can delete it while recent duplicate protection remains active

### Requirement: Twitch commands perform only required grouping work
Valid Twitch request creation SHALL atomically store the request as planned with exactly one open membership in an eligible raid. Routine Twitch request and queue commands SHALL NOT scan or materialize unrelated waiting requests. Invalid Twitch request guidance SHALL perform no D1 work. Legacy unassigned requests SHALL be repaired only through the authenticated operator repair path.

#### Scenario: Valid Twitch request is accepted
- **WHEN** a viewer submits a valid new `!request`
- **THEN** the request and its eligible raid membership are committed atomically without materializing any unrelated waiting backlog

#### Scenario: Invalid Twitch request is rejected
- **WHEN** a viewer submits an invalid `!request`
- **THEN** the bot returns best-effort guidance without any D1 statement, identity update, receipt, or grouping work

#### Scenario: Twitch queue is checked
- **WHEN** a viewer invokes `!queue`
- **THEN** the bot observes the caller's identity and reads bounded queue facts without materializing waiting requests

#### Scenario: Viewer checks or cancels Discord bookings
- **WHEN** an authenticated viewer with an open booking uses `/queue` or opens `/cancel` in the request channel
- **THEN** the Worker records the command time if newer and publishes changed activity lists without waiting for the scheduled check
- **AND** a successful cancellation updates activity for remaining bookings at confirmation time and removes activity when the last booking closes

#### Scenario: Legacy waiting requests remain
- **WHEN** an operator invokes the authenticated legacy repair path
- **THEN** the existing bounded repair workflow assigns those requests without adding repair work to viewer commands

### Requirement: Raid calls are best-effort background deliveries
After the raid start commits, the system SHALL return the Discord interaction response and SHALL attempt Discord and Twitch call delivery concurrently through tracked `waitUntil()` work. It SHALL NOT retry a failed or ambiguous raid call. Show the active result controls in the initial response. A failure to save the receipt after a committed start SHALL NOT suppress or duplicate the calls. Bound Twitch chat delivery to five seconds. Refresh the same active raid details after both attempts. Retry temporary edit failures with the activity board policy only while the same start, message and membership remain current. Platform delivery outcome and best-effort D1 status persistence SHALL use separate error handling so a successful platform send is not recorded as a platform failure solely because its status write fails.

#### Scenario: Both platform calls are available
- **WHEN** staff start a raid containing Discord and Twitch recipients
- **THEN** the interaction response is not delayed by delivery and both platform sends begin as concurrent background work

#### Scenario: Sent status cannot be stored
- **WHEN** a platform accepts a raid call but D1 rejects the later `sent` status update
- **THEN** the system logs the status-write failure without recording a platform failure or sending the call again

#### Scenario: Platform call fails
- **WHEN** Discord or Twitch rejects a raid call
- **THEN** the system attempts one best-effort `failed` status write and does not retry the platform call

### Requirement: Discord mutation completion failures retain the claim

Discord EFT name edits SHALL use a leased receipt. Keep atomic receipts for account, navigation, board opening and Ping actions. If the guarded action returns successfully but saving receipt completion fails, the Worker SHALL retain the pending claim until its existing lease expires. It SHALL NOT release that claim immediately or retry the action automatically. An action failure before it returns SHALL release its claim using the existing token predicate. Expected staff domain rejections SHALL return the existing private response and complete the receipt.

#### Scenario: Completion storage fails after an action succeeds

- **WHEN** an action returns successfully and the receipt completion write fails
- **THEN** the pending claim remains and an exact delivery before lease expiry does not execute the action again

#### Scenario: Guarded action fails

- **WHEN** the guarded action throws an infrastructure error before returning
- **THEN** the Worker releases its claim with its token and permits an exact delivery to retry

#### Scenario: Staff action is rejected

- **WHEN** staff select an action that raises an expected domain rejection
- **THEN** the Worker returns the existing private guidance and completes the receipt without applying the rejected transition

#### Scenario: Request actions overlap
- **WHEN** more than one caller uses a request revision for an authorized transition
- **THEN** only the winner changes the request, updates counts and credit, and triggers publication
- **AND** a failed transaction leaves the revision available for retry

#### Scenario: Pending claim expires

- **WHEN** the existing wall-clock claim lease expires after completion storage failed
- **THEN** a later valid exact delivery can reclaim it using the existing random-token fencing rules

### Requirement: Private staff request review

In the staff channel, /requests SHALL default to PvE and show all open requests for the selected mode in creation and ID order. Each private page SHALL show up to ten rows with identity, map, goal, status, request age and last recorded activity or N/A. Show the open and protected totals. Recheck staff access on each action.

#### Scenario: Private staff request review

Volunteers can page and refresh. Only the streamer can confirm silent removal of any open request, including reservations, reviews, assignments and active raids. A changed revision or status prevents removal. Activity alone does not invalidate confirmation. Preserve the other members. Close an empty raid without credit. Refresh or delete its details even if another board edit fails.

#### Scenario: An unverified Discord booking conflicts with a Twitch request

The Twitch reply SHALL direct the viewer to verify the accounts in Discord. Only a verified pair can expose Discord bookings in !queue.
