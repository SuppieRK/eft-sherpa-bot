# Help requests

## Requirements

### Requirement: Discord booking

Open the form directly for the requested mode. Prefill the latest EFT name by creation time and ID. Each submission stores its own editable name, map, goal and optional notes. The Discord ID is the owner. Never require Twitch. A fresh delivery can repeat a run, including the same name, map and goal.

#### Scenario: Booking limit

At ten open bookings, explain how to cancel or wait for completion before showing the form. Enforce the limit in the write transaction too. Keep all existing requests above the limit after import or transfer. An exact replay, even after closure, cannot create a request or repeat the link suggestion.

### Requirement: Optional Twitch link

Offer the connection once after a successful unlinked booking and mention `/link-twitch`. Use a single-use, browser-bound authorization for both accounts. Require an existing Discord profile. A non-null Twitch ID is verified and unique. Disconnect only after the owner confirms the current link. Keep requests and activity. Clear pending grants.

#### Scenario: A Twitch login changes

Use the signed Twitch ID to look up an open requester. An observation at least five minutes after the saved time updates the login and the one activity time. Never use a login to authorize access or create a profile from chat.

### Requirement: Assignment and closure

Follow [activity rules](../../../docs/activity-board.md). The first scheduled sweep after the five-minute redraw interval must publish any deferred activity time without another observation. Include times saved before the upgrade. When a timestamp arrives during an edit, measure the next interval from completion of that edit. One active assignment hides the owner’s other requests. Completion credits the assigned sherpa once. Release and cancellation give no credit. Restore unassigned runs only for an active owner.
