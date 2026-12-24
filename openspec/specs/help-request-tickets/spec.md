# Help Request Tickets Specification

## Individual requests (issue #67)

Store an open booking without group membership. Duplicate bookings keep their original goal and age. Only an individual assignment can reserve the viewer. Keep cancellation and confirmation private.

This rule replaces all earlier requirements below for group raids, board controls and queue positions. Unrelated requirements still apply.


## Purpose

Define Discord help-request intake, identity, validation, ordering, and lifecycle.
## Requirements
### Requirement: Discord-only request intake
Accept new bookings only through Discord `/request`. Preserve all prior Twitch bookings, assignments and delivery receipts through the upgrade. Twitch `!queue` remains available.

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

#### Scenario: Discord request resolves a verified identity
- **WHEN** a viewer submits a valid Discord form
- **THEN** the booking transaction SHALL resolve the Twitch ID and login from the verified mapping for the authenticated Discord user
- **AND** it SHALL check active uniqueness by stable ID before login fallback. Booking SHALL NOT create or link an identity

#### Scenario: Verification is missing or reset after the form opens
- **WHEN** the transaction cannot resolve a verified pair
- **THEN** it SHALL leave profiles, bookings and activity unchanged and require the viewer to link again

#### Scenario: Stable Twitch ID is unknown
- **WHEN** a historical Discord request has no known stable Twitch user ID
- **THEN** the normalized Twitch login, game mode, and map enforce the active-request limit

#### Scenario: Same map is requested in another mode
- **WHEN** the same stable Twitch user requests an active map in a different game mode
- **THEN** a separate request is accepted for that mode without changing the earlier request

#### Scenario: Twitch reassigns a login held by another stable identity
- **WHEN** an authenticated Twitch user ID appears under a login mapped to a different non-null Twitch user ID
- **THEN** the system rejects automatic identity merging and does not transfer either user's Discord or EFT details
- **AND** if Twitch confirms the new owner by ID, the Worker SHALL keep the former account and its bookings under its current login. If that current login has a manual profile without a Twitch ID, preserve the manual record and its bookings under a separate retired key in the same transaction. Do not displace another verified account. If the former ID is absent, use a unique retired key and omit Twitch calls. Commit the change with the command or link. Reject conflicting or stale observations without changing either account
- **AND** Existing Twitch requests SHALL use a saved EFT name in raid details and Manage, even if staff add it later. The login fallback SHALL leave a missing profile name empty

### Requirement: Twitch-first identity and reusable in-game name
Every request SHALL contain a normalized Twitch login plus an authenticated Discord or Twitch caller ID. The Twitch-first mapping SHALL retain optional stable platform IDs and one reusable Escape from Tarkov name.

#### Scenario: Discord supplies a better in-game name
- **WHEN** a mapped Discord viewer submits a valid request
- **THEN** the mapping stores that in-game name for later forms

### Requirement: Twitch identity persistence follows accepted command work
The system SHALL observe authenticated Twitch identity before a Twitch queue lookup. Ordinary chat SHALL NOT create a user mapping.

#### Scenario: Twitch queue is checked
- **WHEN** a viewer submits `!queue`
- **THEN** the bot observes the authenticated Twitch identity before it resolves and renders that viewer's open requests without assigning them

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
The system SHALL store the latest accepted authenticated Twitch observation time for a stable identity. Identity observation SHALL NOT move or merge that identity from an event older than the stored observation. Equal timestamps SHALL remain idempotent.

#### Scenario: Delayed old login observation arrives
- **WHEN** a newer authenticated event has moved a stable Twitch identity to a new login and an older event later reports the previous login
- **THEN** the mapping, active requests, and Twitch mention login remain on the newer login

### Requirement: Identity merge is consistent across Twitch entry paths

Twitch account linking and queue identity observation SHALL apply the same stable-identity merge rule. If a stable Twitch identity changes to a login with an unverified mapping, the target mapping SHALL retain its present Discord and Escape from Tarkov details and receive missing details from the old mapping. The old identity's request links SHALL follow the merged identity where active-request uniqueness permits. A target with a different verified Twitch ID SHALL remain a conflict unless a fresh Twitch lookup confirms the new owner. Older observations SHALL NOT replace newer identity data. Account linking SHALL commit identity transitions and ownership checks atomically.

#### Scenario: New login already has an unverified mapping

- **WHEN** either valid Twitch entry path observes that new login for an existing stable identity
- **THEN** both paths retain the same target details, fill the same missing details, and preserve the old stable identity's request access

#### Scenario: Target has another verified identity

- **WHEN** either path observes a target linked to a different verified Twitch ID
- **THEN** the operation rejects the conflict without transferring profile details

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
