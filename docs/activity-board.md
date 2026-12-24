# Activity board design and acceptance checks

## Shared requests

After each assignment change, publish pending modes immediately. Keep one lease per message. Retry transient edits within the lease or during the next sweep. Never repeat a Ping.

Use the same Worker, D1 database and bookings. After the new Worker serves all traffic, migration 0020 releases any remaining groups and removes their storage. Keep the existing message IDs and leases. Update published lists on the next sweep.

- Verify Discord ownership in the browser before Twitch authorization. Use one-time browser-bound state. Read the Twitch ID and login from the verified Discord profile in the booking transaction. Only the account link flow can verify a pair. Keep manual associations unverified. A streamer can confirm a reset. Reset invalidates attempts and cross-platform permissions. Retain the original author and all bookings.
- Combine activity only for the verified pair. When duplicate open bookings belong to that person, keep an assigned booking first, then the oldest. Defer conflicting live assignments. Never combine different stable Twitch accounts.
- Discover server channels and active threads every minute. Discord permissions determine which messages the bot can read. Check up to 18 channels per run and rotate through larger lists. Sample the latest 100 messages per channel. Use Twitch chat, booking times and signed Discord `/queue` and `/cancel` commands too. Update remaining bookings on confirmed withdrawal. Ignore older observations and publish new ones immediately for these commands. Record only the latest original time for each open owner. Expire after 60 minutes. Keep assigned requests visible until an explicit action. Do not change service order on a timer.
- Use one shared staff message per mode with only the mode name as its title. Show PvE first, then PvP Seasonal, then PvP. Keep the same order in links and after message recovery. Publish changes after a booking without waiting for the next poll. Group requests by map name, then booking time and ID. Put each map heading in a separate text display. Align the Take or Manage button with its requester. Show identities, goal and relative time or leader. Reserve six components for the container, title and navigation. Use one per heading and three per requester. Fit up to ten requests in either direction without exceeding 40 components. Do not show notes on the shared list. Keep the current cursor on automatic edits. Support Previous, Next and Refresh for sherpas. Refresh starts at the first page. Recover empty pages and missing messages. Leave failed updates pending for the next sweep.
- Check staff permissions, message, ownership, revision and competing claims. Activity expiry alone permits Take from an existing control. An unrelated assignment or page edit does not invalidate a request action. Allow one assignment per person and up to four people per sherpa across all modes, including the streamer. Only the streamer can take Twitch-only bookings.
- Take assigns one request and hides the viewer’s other requests across modes. Restore only eligible requests when the assignment ends.
- Manage is private. Ping is best effort once per panel. Call the requester channel and also Twitch for the streamer when a current Twitch contact exists. Include the assigned sherpa, mode, map and preparation reminder. Disable volunteer Ping after contact loss. Release preserves the booking and activity times. Confirm Complete and permanent Cancel. Confirm all streamer overrides. A completion credits the assigned sherpa with one helped request.
- Both queue commands show an assignment and the other open requests. Discord identifies the leader. Public Twitch replies use a verified leader login when available and omit Discord IDs. In the request channel, /cancel allows only the requester to confirm withdrawal of an open booking, even during an assignment. Refresh the affected messages. Do not send a separate memo.

## Verification tasks

- Check both headers, correct a login used as an EFT name, and verify that retired manual profiles keep their original Discord bookings.

Check discovery with no channel configuration. Verify that access denied in one channel does not interrupt activity from another channel.

Submit a second request for the same mode and map with a different goal. Check that the reply identifies the existing booking and that its goal and booking time stay the same. In Discord, check the original date. A new submission renews activity for eligible bookings. Replay the original interaction ID and check that the original confirmation returns.

Use signed Worker requests, mocked provider calls, local D1 migrations and transactions, Discord payload and deployment tests, and all four benchmark scales. Check that two consecutive one-minute polls cover 36 channels in two groups of 18 and that idle activity expires after 60 minutes. Verify authorization failures, stale versions, overlap, rollbacks and delivery recovery. Check the last available slot with concurrent Take actions. Verify the one-hour cutoff, command timestamps, the four-person limit and migration of earlier assignments. Verify 8, 9 and 10 rows, page round trips, overlapping refreshes and failed cross-mode edits. Check live rendering and authorization separately on DEV after CI.

## Review open requests

Use the existing mode message rows for the open and available counts. Version zero means staff have not opened the lists. Label the total as open sherpa requests and the available count as ready to take. Explain the one-hour activity window in the header. Both lists put the bold Twitch name, bold Discord mention and relative booking time on the first line, followed by **Last active** and the relative activity time or **N/A**. Keep the time current on assigned rows. Each open booking contributes one to open. Only visible bookings without an assignment contribute to available. Check the viewer’s other bookings for a live assignment before you restore visibility. Trigger updates subtract the old contribution and add the new one in the same transaction. Replays and renewals cannot increment a total twice. The migration checks all open bookings before commit. No repair command or periodic recount is necessary.

Keep one observation per authoritative source while the person has open requests. An indexed marker removes an expired observation from the next sweep. This preserves the time for review. Renewals clear the marker. Closing the final request clears the observations.

- Check migration rollback with an incorrect total. Check more than 1,000 requests, saved messages, historical rows and dormant modes.
- Compare totals with independent counts across mixed transitions. Test concurrent Take and Remove, rollback, renewed activity, linked identities and expiry.
- Check all open requests in creation order, including ties. Remove an assigned booking and check the remaining bookings. Reject stale confirmation. Verify read-only volunteer pages and the last removal on a page. Measure page reads and removal at all four scales.

## D1 cost checks

Run `npm run benchmark:d1` with local D1. Test one verified viewer with a booking for each map in each mode. Use the same creation time for all 39 bookings.

- When the viewer returns to chat, show all 39 bookings. When the viewer has an assignment, update only the assigned mode.
- When a sherpa selects **Take**, hide the other 38 bookings. Keep the assigned booking visible.
- When a sherpa selects **Release** after one hour of inactivity, keep all bookings hidden. Check the two account IDs once. Do not write to the other 38 bookings.

The return and Take tests have separate limits because they change visibility across all three modes. Keep the existing limits for ordinary chat, assignment and release. Compare binding calls, SQL statements, reads and writes at each scale.

## Delivery and cost checks

Take, Release, Complete, Cancel, withdrawal and Remove check the request revision and advance it in one write. Test three simultaneous actions and a later replay. Only one action must succeed. Keep delivery receipts for other Discord controls. Keep the Twitch send token and the sent acknowledgement.

When a board gets its lease, read the first page with the same statement. Save each mode separately. Check that a failed edit in one mode does not delay a successful save in another mode.

The minute job checks the receipt cleanup lease. Every 15 minutes, one job can remove up to 100 receipts older than 24 hours. Test a backlog of 600 expired receipts. A queue command must leave all 600 in place. A due job must leave 500. No operator action is necessary.
