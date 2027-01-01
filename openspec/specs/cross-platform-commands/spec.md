# Cross-Platform Commands Specification

## Requirements

### Requirement: Discord commands

Offer `/request`, `/link-twitch`, `/help` and `/queue` to viewers. Keep `/activity`, `/requests`, `/transfer` and `/stats` in the staff channel. Retire `/users` and `/cancel`. Private help starts with how to get help, lists Discord commands and Twitch usage, and shows staff help only to authorized staff in that channel.

#### Scenario: Viewer checks or cancels

Use a private paged list with the assigned request first, map headings, mode, EFT name, goal, age and assigned leader. Show Cancel only in the request channel. Recheck the channel, ownership, revision and state on confirmation. Refresh the list and activity boards. Count `/help` and `/queue` as activity for open requesters.

### Requirement: Inbound commands are authenticated and idempotent
The system SHALL verify platform signatures and a ten-minute timestamp window before parsing private data. The system SHALL retain completed delivery protection for 24 hours and purge expired receipts only through bounded leased maintenance on the one-minute schedule. Discord request creation SHALL use its source-delivery uniqueness instead of storing a redundant mutation receipt. Take, Release, Complete, Cancel, withdrawal and Remove SHALL validate and consume the current request revision atomically. These six actions SHALL NOT claim a separate delivery receipt. Each other Discord mutation SHALL commit its completion receipt atomically with the guarded D1 mutation. For valid commands, Twitch SHALL check for an exact stored delivery before it observes identity or reads bookings, SHALL store a new reply with the command result atomically, and SHALL permit only the stored winner to send a reply or synchronize the board. A failed persisted Twitch reply SHALL remain eligible for one atomically claimed retry.

#### Scenario: A viewer uses the retired Twitch command
- **WHEN** an authenticated viewer sends `!request` with or without arguments
- **THEN** the bot performs only its normal activity observation. It creates no booking, profile or receipt and sends no reply.

#### Scenario: Discord request modal repeats
- **WHEN** Discord repeats the same valid request-modal delivery
- **THEN** source-delivery uniqueness returns the existing request without a separate Discord receipt or duplicate queue state
- **AND** the bot acknowledges the replay without claiming that a closed or transferred request is still open, repeating the link suggestion or renewing activity

#### Scenario: Discord mutation fails after it is claimed
- **WHEN** a guarded Discord mutation fails before its durable state commits
- **THEN** a later exact delivery can retry it and the failed attempt is not recorded as complete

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

### Requirement: Twitch queue access

Only `!queue` is supported. Group runs by mode and map, show counts for repeats and the assignment first. Omit private details and Discord IDs. Use only a verified Twitch ID to resolve requests. Direct unmatched viewers to Discord. Ping Discord independently and resolve the current Twitch login by ID for a linked streamer call.

### Requirement: Atomic Discord actions

Use a single transaction for a delivery receipt and its guarded mutation. A failed write rolls back both. Repeated deliveries must not repeat the mutation. Request actions use their revision instead.

#### Scenario: Request actions overlap
- **WHEN** more than one caller uses a request revision for an authorized transition
- **THEN** only the winner changes the request, updates counts and credit, and triggers publication
- **AND** a failed transaction leaves the revision available for retry

### Requirement: Private staff request review

Show up to ten open requests per page, ordered by creation time and ID. Include assigned and idle bookings. Display each EFT name and the latest activity time or N/A. Check staff access on each action. Only the streamer can confirm silent removal. Stale controls cannot close a different booking.
