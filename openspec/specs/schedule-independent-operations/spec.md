# Schedule-Independent Operations Specification

## Individual requests (issue #67)

Only activity and individual assignments affect list visibility. The scheduled job never creates, edits or retries a group raid.

This rule replaces all earlier requirements below for group raids, board controls and queue positions. Unrelated requirements still apply.


## Purpose

Define raid operations that remain available without Twitch schedule or time-based state.

## Requirements

### Requirement: Raid operations are schedule-independent
The system SHALL NOT fetch, store, display, or reconcile Twitch schedule data. Missing or unpublished schedule data SHALL NOT block request materialization, board visibility, raid controls, Discord calls, or Twitch calls.

#### Scenario: Broadcaster publishes no schedule
- **WHEN** requests and staff actions occur without any Twitch schedule
- **THEN** the complete supported workflow remains available


### Requirement: No time-based mutation
The system SHALL NOT use a cron, local date, or stream segment boundary to change request, raid, or service-order state. Only accepted explicit actions SHALL change those states.

#### Scenario: Time advances while raids wait
- **WHEN** planned or active raids remain outstanding across a date boundary
- **THEN** identities, memberships, and service placements remain unchanged

### Requirement: Schedule endpoint is absent
The Worker SHALL NOT expose `/internal/schedule/refresh` and SHALL NOT register a scheduled trigger for raid operations.

#### Scenario: Removed route is requested
- **WHEN** an operator posts to `/internal/schedule/refresh`
- **THEN** the Worker returns not found

### Requirement: Staff activity workflow
The one-minute poll SHALL affect only recent activity, list visibility, publication and expired authorization attempts. Expiry SHALL NOT release a leader, cancel a request, or reorder a raid.

#### Scenario: More than 18 Discord channels are available
- **WHEN** the Worker samples 36 channels over two consecutive minutes
- **THEN** each poll checks 18 channels and the two polls cover all 36 channels
- **AND** unassigned requests expire from the lists after 60 minutes of inactivity

### Requirement: Retained activity for open requests

The hourly cutoff SHALL control eligibility. Keep the last observed time for review until the last open request closes. Sweep only unprocessed observations in bounded batches. Save a newer observation only if it is at least five minutes after the saved time. Skipped observations SHALL write no rows and SHALL NOT redraw a list. The cutoff applies to the saved time. The first observation after expiry SHALL restore eligibility. Expiry of an assigned viewer SHALL NOT redraw a list. If only an activity time changes, redraw a list no more than once every five minutes. Redraw at once for a new booking, an assignment, a contact change, an expiry that hides a request or a return from idle. Each poll SHALL look up only the authors of messages since the last turn of a channel, with five minutes of overlap.

#### Scenario: Retained activity for open requests

The newest Discord or linked Twitch observation determines eligibility. Newer activity restores eligibility without a second booking.
