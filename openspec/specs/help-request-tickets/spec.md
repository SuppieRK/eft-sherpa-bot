# Help Request Tickets Specification

## Individual requests (issue #67)

Store an open booking without group membership. Duplicate bookings keep their original goal and age. Only an individual assignment can reserve the viewer. Keep cancellation and confirmation private.

This rule replaces all earlier requirements below for group raids, board controls and queue positions. Unrelated requirements still apply.


## Purpose

Define Twitch-first help-request intake, identity, validation, ordering, and lifecycle.
## Requirements
### Requirement: Twitch-native request intake
The system SHALL accept `!request [mode] [map] [goal]`, use authenticated Twitch identity, resolve the longest exact mode-alias prefix before the longest exact map-alias prefix, default a missing goal to `General raid help`, and use the saved EFT name or fall back to the Twitch login for that request only. It SHALL accept `pvp-seasonal`, `pvp seasonal`, and `seasonal` for PvP Seasonal, `pvp` for PvP, and `pve` for PvE.

#### Scenario: Minimum Twitch request is submitted
- **WHEN** a viewer sends `!request pve customs`
- **THEN** one PvE Customs request is created without registration or Discord linkage

#### Scenario: Two-token Seasonal alias is submitted
- **WHEN** a viewer sends `!request pvp seasonal customs task help`
- **THEN** one PvP Seasonal Customs request is created with `task help` as its goal

#### Scenario: Short Seasonal alias is submitted
- **WHEN** a viewer sends `!request seasonal customs task help`
- **THEN** one PvP Seasonal Customs request is created with `task help` as its goal

#### Scenario: Twitch mode is unknown
- **WHEN** a viewer supplies a mode other than a supported token or alias
- **THEN** no request is created and the reply gives the accepted mode values and request shape

#### Scenario: Twitch goal exceeds the limit
- **WHEN** the supplied goal exceeds 150 characters
- **THEN** no request is created and the reply gives the 150-character limit

### Requirement: Discord-native request intake
The system SHALL expose `/request` with a game-mode choice of PvP Seasonal, PvP, or PvE registered with `required: true` before it opens the existing Discord modal. Discord SHALL NOT submit the command or open the modal until the viewer selects a mode. The Worker SHALL request account verification before the form and recheck it at submission. The modal SHALL require in-game name, supported map, and objective and SHALL accept optional notes. Objective SHALL be 1–150 characters. Notes SHALL be absent or 1–250 characters. The form SHALL state both limits. The selected mode SHALL be carried in versioned modal state and SHALL NOT consume a sixth modal component. A valid legacy version-one modal submission that was opened before deployment SHALL be treated as PvE.

#### Scenario: Discord request is opened without a mode
- **WHEN** a viewer attempts to invoke `/request` without selecting a game mode
- **THEN** Discord blocks command submission and the bot does not open a request modal

#### Scenario: Known caller opens the form
- **WHEN** the Discord caller selects a mode and has a verified pair
- **THEN** the modal retains the selected mode while the stored in-game name is prefilled and editable. The Twitch identity comes from the verified pair

#### Scenario: Legacy form is submitted during deployment
- **WHEN** Discord submits a valid version-one request modal without encoded mode
- **THEN** the request requires verification, ignores any typed login and uses PvE

#### Scenario: New modal state has no valid mode
- **WHEN** Discord submits a new-version request modal with missing or unknown mode state
- **THEN** no request is created and the caller receives private retry guidance

#### Scenario: Stored text is too long
- **WHEN** either platform attempts to persist text outside the limits
- **THEN** domain validation or D1 rejects it without truncation

### Requirement: One active request per viewer, mode, and map
The database SHALL enforce at most one waiting or planned request per stable Twitch user ID, game mode, and map when the stable ID is known. It SHALL retain normalized Twitch-login uniqueness as the fallback for requests whose stable ID is unknown. Active-request lookup SHALL prefer stable Twitch user ID over login, and identity observation SHALL retain the active request while updating its current normalized login for later Twitch mentions. A viewer MAY hold active requests for the same map in different modes.

#### Scenario: Active mode and map are requested again
- **WHEN** the same stable Twitch user requests an active mode-and-map pair again under the same or a different login
- **THEN** the existing request and queue order remain unchanged
- **AND** the reply identifies the mode and map, states that no new request was created and the original goal and place are unchanged, and directs the viewer to the queue command
- **AND** a new Discord submission counts as viewer activity and shows the original booking date privately

#### Scenario: An existing request belongs to a frozen or reserved plan
- **WHEN** a viewer submits a new Discord request for the same mode and map as a booking in a planned raid with automatic filling off or a reserved leader and no open review
- **THEN** the private reply explains why that booking stays off the activity list and the planned membership is preserved

#### Scenario: Twitch login changes before queue lookup
- **WHEN** Twitch authenticates the same stable user ID with a new login after that user created an active request
- **THEN** `!queue` finds the existing request and later raid calls use the current normalized login

#### Scenario: Discord request resolves a known stable identity
- **WHEN** Discord submits a Twitch login whose mapping contains a stable Twitch user ID
- **THEN** request creation evaluates active uniqueness by that stable ID before it uses login fallback

#### Scenario: Stable Twitch ID is unknown
- **WHEN** a Discord-origin request has no known stable Twitch user ID
- **THEN** the normalized Twitch login, game mode, and map enforce the active-request limit

#### Scenario: Same map is requested in another mode
- **WHEN** the same stable Twitch user requests an active map in a different game mode
- **THEN** a separate request is accepted for that mode without changing the earlier request

#### Scenario: Twitch reassigns a login held by another stable identity
- **WHEN** an authenticated Twitch user ID appears under a login mapped to a different non-null Twitch user ID
- **THEN** the system rejects automatic identity merging and does not transfer either user's Discord or EFT details
- **AND** if Twitch confirms the new owner by ID, the Worker SHALL keep the former account and its bookings under its current login. If that current login has a manual profile without a Twitch ID, preserve the manual record and its bookings under a separate retired key in the same transaction. Do not displace another verified account. If the former ID is absent, use a unique retired key and omit Twitch calls. Commit the change with the command or link. Reject conflicting or stale observations without changing either account
- **AND** Twitch requests SHALL use a saved EFT name in raid details and Manage, even if staff add it later. The login fallback SHALL leave a missing profile name empty

### Requirement: Twitch-first identity and reusable in-game name
Every request SHALL contain a normalized Twitch login plus an authenticated Discord or Twitch caller ID. The Twitch-first mapping SHALL retain optional stable platform IDs and one reusable Escape from Tarkov name.

#### Scenario: Discord supplies a better in-game name
- **WHEN** a mapped Discord viewer submits a valid request
- **THEN** the mapping stores that in-game name for later forms

### Requirement: Twitch identity persistence follows accepted command work
The system SHALL persist authenticated Twitch identity once through valid Twitch request creation and SHALL observe authenticated Twitch identity before a Twitch queue lookup. It SHALL NOT create or update a user mapping for an invalid Twitch request. Valid request creation SHALL atomically commit the request as planned with exactly one open membership in an eligible raid. Discord board synchronization SHALL run only when request processing creates or repairs a queue assignment.

#### Scenario: Valid Twitch request is created
- **WHEN** a viewer submits a valid `!request` command with no active request for that mode and map
- **THEN** one transaction stores the identity, planned request, compatible raid when needed, and one open membership before scheduling Discord board synchronization

#### Scenario: Invalid Twitch request is rejected
- **WHEN** a viewer submits a malformed or invalid `!request` command
- **THEN** the bot returns guidance without creating or updating a user mapping, assigning requests, reading the raid board, or calling Discord

#### Scenario: Twitch queue is checked
- **WHEN** a viewer submits `!queue`
- **THEN** the bot observes the authenticated Twitch identity before it resolves and renders that viewer's planned queue state without assigning requests or synchronizing Discord

#### Scenario: Duplicate request is already planned
- **WHEN** a duplicate Twitch delivery resolves to a planned request with an open membership
- **THEN** the bot reuses the stored request without creating another raid or membership and without synchronizing Discord

#### Scenario: Legacy duplicate stopped before assignment
- **WHEN** a duplicate delivery resolves to a previous-Worker state-`0` request
- **THEN** the same transactional intake operation assigns and plans that request and reports that the queue changed

#### Scenario: Request assignment fails
- **WHEN** a compatible membership cannot be committed
- **THEN** the identity, request, raid, and membership transaction rolls back and no active request without an open membership remains

### Requirement: Compatible requests fill requester-postponement follow-ups
A planned requester-postponement follow-up SHALL accept later waiting requests for the same game mode and map while requester capacity remains. Automatic filling SHALL preserve existing memberships and manual service placement.

#### Scenario: Compatible request follows an individual postponement
- **WHEN** a compatible follow-up has spare capacity and a later request selects the same mode and map
- **THEN** the later request becomes a member of that follow-up instead of creating a separate raid

#### Scenario: Game modes differ
- **WHEN** a later request has the same map but a different game mode from a follow-up
- **THEN** it does not join that follow-up

### Requirement: Small request lifecycle
Request state SHALL be `waiting`, `planned`, `completed`, or `canceled`. Helped requests become completed. Postponed requests remain active.

#### Scenario: Requester is postponed
- **WHEN** the raid leader postpones one requester
- **THEN** the request remains planned in the next follow-up raid

#### Scenario: Requester is removed
- **WHEN** the raid leader removes one requester
- **THEN** the request becomes canceled and automatic materialization cannot add it to another raid

### Requirement: Twitch identity observations are time-monotonic
The system SHALL store the latest accepted authenticated Twitch observation time for a stable identity. Identity observation and Twitch request intake SHALL NOT move or merge that identity from an event older than the stored observation. Equal timestamps SHALL remain idempotent.

#### Scenario: Delayed old login observation arrives
- **WHEN** a newer authenticated event has moved a stable Twitch identity to a new login and an older event later reports the previous login
- **THEN** the mapping, active requests, and Twitch mention login remain on the newer login

#### Scenario: Delayed request delivery arrives
- **WHEN** a delayed valid Twitch request carries an identity observation older than the stored mapping observation
- **THEN** request intake applies active-request rules without reverting the stable identity to the older login

### Requirement: Identity merge is consistent across Twitch entry paths

Valid Twitch request intake and queue identity observation SHALL apply the same stable-identity merge rule. If a stable Twitch identity changes to a login with an unverified mapping, the target mapping SHALL retain its present Discord and Escape from Tarkov details and receive missing details from the old mapping. The old identity's request links SHALL follow the merged identity where active-request uniqueness permits. A target with a different verified Twitch ID SHALL remain a conflict unless a fresh Twitch lookup confirms the new owner. Older observations SHALL NOT replace newer identity data. Request intake SHALL commit the identity transition and request assignment atomically, without a separately committed observation workflow.

#### Scenario: New login already has an unverified mapping

- **WHEN** either valid Twitch entry path observes that new login for an existing stable identity
- **THEN** both paths retain the same target details, fill the same missing details, and preserve the old stable identity's request access

#### Scenario: Target has another verified identity

- **WHEN** either path observes a target linked to a different verified Twitch ID
- **THEN** the operation rejects the conflict without transferring profile details

#### Scenario: Intake assignment fails after a merge

- **WHEN** request assignment fails in the intake batch
- **THEN** the identity merge and new request roll back together

#### Scenario: Old delivery arrives after a rename

- **WHEN** either path receives an older identity observation
- **THEN** it retains the newer stable login and observation time


### Requirement: Queue-independent request grouping
Every request SHALL retain its immutable arrival identity. New requests SHALL join the earliest eligible unreviewed planned raid in normal grouping order with the same game mode and map and spare capacity, or create one at the unified normal tail. Manual placement SHALL NOT freeze or move memberships. Reviewed groups SHALL remain frozen. Postponed requests SHALL remain active, preserving identity and arrival sequence.

#### Scenario: New request joins a pinned group
- **WHEN** a pinned unreviewed compatible raid has capacity
- **THEN** intake can fill it without changing its manual service placement

#### Scenario: Reviewed pinned group has capacity
- **WHEN** a compatible request arrives after Review
- **THEN** the existing frozen group receives no automatic member
