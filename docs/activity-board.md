# Activity board design and acceptance checks

## Shared requests

After each assignment change, publish pending modes immediately. Keep one lease per message. Retry transient edits within the lease or during the next sweep. Never repeat a Ping.

Use one Worker and one D1 database. Migration 0021 keeps the board IDs. It uses the Discord owner on each Discord request. It uses the verified Twitch ID to find the owner of an earlier Twitch request. Drop requests with no such owner. Rebuild visibility and totals and refresh published lists.

- Read the EFT name from each request. Multiple runs on the same map are distinct. Store one activity time per Discord ID. Only a verified Twitch ID can add Twitch activity.
- Test optional browser authorization, replay, expiry, link conflicts and disconnect. A link change cannot transfer requests. Use the private staff transfer for account recovery.
- Discover server channels and active threads every minute. Discord permissions determine which messages the bot can read. Check up to 18 channels per run and rotate through larger lists. Sample the latest 100 messages per channel. Use Twitch chat, booking times and signed Discord `/queue` and `/help` commands too. Update remaining bookings on confirmed withdrawal. Ignore older observations and publish new ones immediately for these commands. Record the original time for each open owner. Save a new time only if it is at least five minutes after the saved time. In each run, look up only the authors since the last turn of a channel, with five minutes of overlap. If only an activity time changes, redraw a list at most once every five minutes. Migration 0022 adds a pending flag per mode. It schedules one refresh for each published list with no pending edit. This includes activity times that 0021 skipped. The first sweep after the wait must show the saved time even if no more messages arrive. Clear the flag when claiming the page so an observation during a Discord edit survives. Show all other changes at once. Expire 60 minutes after the saved time. Keep assigned requests visible until an explicit action. Do not change service order on a timer.
- Use one shared staff message per mode with only the mode name as its title. Show PvE first, then PvP Seasonal, then PvP. Keep the same order in links and after message recovery. Publish changes after a booking without waiting for the next poll. Group requests by map name, then booking time and ID. Put each map heading in a separate text display. Align the Take or Manage button with its requester. Show identities, goal and relative time or leader. Reserve six components for the container, title and navigation. Use one per heading and three per requester. Fit up to ten requests in either direction without exceeding 40 components. Do not show notes on the shared list. Keep the current cursor on automatic edits. Support Previous, Next and Refresh for sherpas. Refresh starts at the first page. Recover empty pages and missing messages. Leave failed updates pending for the next sweep.
- Check staff permissions, message, ownership, revision and competing claims. Activity expiry alone permits Take from an existing control. An unrelated assignment or page edit does not invalidate a request action. Allow one assignment per person and up to four people per sherpa across all modes, including the streamer.
- Take assigns one request and hides the viewer’s other requests across modes. Restore only eligible requests when the assignment ends.
- Manage is private. Ping is best effort once per panel. Call the requester channel and also Twitch for the streamer when a current Twitch contact exists. Include the assigned sherpa, mode, map and preparation reminder. Release preserves the booking and activity times. Confirm Complete and permanent Cancel. Confirm all streamer overrides. A completion credits the assigned sherpa with one helped request.
- Both queue commands show an assignment and the other open requests. Discord identifies the leader. Public Twitch replies use a verified leader login when available and omit Discord IDs. In the request channel, `/queue` allows only the requester to confirm withdrawal of an open booking, even during an assignment. Refresh the affected messages. Do not send a separate memo.

## Verification tasks

- Check both headers and the EFT name on each run. Check read-only queue access outside the request channel.

Check discovery with no channel configuration. Verify that access denied in one channel does not interrupt activity from another channel.

Submit the same map twice. Check that the runs are separate. Replay one interaction and check that no new request appears. Race two bookings at nine open requests. Check that only one succeeds.

Use signed Worker requests, mocked provider calls, local D1 migrations and transactions, Discord payload and deployment tests, and all four benchmark scales. Check that two consecutive one-minute polls cover 36 channels in two groups of 18 and that idle activity expires after 60 minutes. Verify authorization failures, stale versions, overlap, rollbacks and delivery recovery. Check the last available slot with concurrent Take actions. Verify the one-hour cutoff, command timestamps, the four-person limit and migration of earlier assignments. Verify 8, 9 and 10 rows, page round trips, overlapping refreshes and failed cross-mode edits. Check live rendering and authorization separately on DEV after CI.

## Review open requests

Use the existing mode message rows for the open and available counts. Version zero means staff have not opened the lists. Label the total as open sherpa requests and the available count as ready to take. Explain the one-hour activity window in the header. Both lists put the optional bold Twitch name, bold Discord mention and relative booking time on the first line, followed by **Last active** and the relative activity time or **N/A**. Keep the time current on assigned rows. Each open booking contributes one to open. Only visible bookings without an assignment contribute to available. Check the viewer’s other bookings for a live assignment before you restore visibility. Trigger updates subtract the old contribution and add the new one in the same transaction. Replays and renewals cannot increment a total twice. The migration checks all open bookings before commit. No repair command or periodic recount is necessary.

Keep the latest activity until the last open request closes. Expire eligibility once per observation. Retain the time for staff review.

- Check migration rollback with an incorrect total. Check more than 1,000 requests, saved messages, historical rows and dormant modes.
- Compare totals with independent counts across mixed transitions. Test concurrent Take and Remove, rollback, renewed activity, linked identities and expiry.
- Check all open requests in creation order, including ties. Remove an assigned booking and check the remaining bookings. Reject stale confirmation. Verify read-only volunteer pages and the last removal on a page. Measure page reads and removal at all four scales.

## D1 cost checks

Run `npm run benchmark:d1` with local D1. Test one verified viewer with a booking for each map in each mode. Use the same creation time for all 39 bookings.

- When the viewer returns to chat, show all 39 bookings. When the viewer has an assignment, update only the assigned mode.
- When a sherpa selects **Take**, hide the other 38 bookings. Keep the assigned booking visible.
- When a sherpa selects **Release** after one hour of inactivity, keep all bookings hidden. Check the Discord owner. Do not write to the other 38 bookings.

Test the signed Discord `/queue` command through completion of background work. For a viewer who is already active, compare 26 and 400 open runs. Both renewals must use bounded reads. A return from idle changes each open run and its visibility index entry. Check the totals as well as the cost. When an idle viewer disconnects Twitch, keep expired runs hidden without reading each run.

The return and Take tests have separate limits because they change visibility across all three modes. Keep the existing limits for ordinary chat, assignment and release. Compare binding calls, SQL statements, reads and writes at each scale.

## Delivery and cost checks

Take, Release, Complete, Cancel, withdrawal and Remove check the request revision and advance it in one write. Test three simultaneous actions and a later replay. Only one action must succeed. **Previous**, **Next** and **Refresh** check the displayed board version. Keep delivery receipts for other Discord controls. For `!queue`, store only the delivery ID. Send ten copies of one delivery and check that the bot sends one reply. Check that a failed send creates a log entry and no second reply.

When a board gets its lease, read the first page with the same statement. Save each mode separately. Check that a failed edit in one mode does not delay a successful save in another mode.

The minute job checks the receipt cleanup lease. Every 15 minutes, one job can remove up to 100 receipts older than 24 hours. Test a backlog of 600 expired receipts. A queue command must leave all 600 in place. A due job must leave 500. No operator action is necessary.
