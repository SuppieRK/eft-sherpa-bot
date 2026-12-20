# Activity board design and acceptance checks

## Shared requests

Keep one Worker, one D1 database and the existing grouping algorithm. Add three tables for independent mode messages, temporary authorization attempts and observations by platform ID. The four nullable additions store verification, the assigned leader, an action revision and indexed visibility. Do not copy requests or create a second queue.

- Verify Discord ownership in the browser before Twitch authorization. Use one-time browser-bound state. Verify the pair again at booking. Keep manual associations unverified. A streamer can confirm a reset. Reset invalidates attempts and cross-platform permissions. Retain the original author and all bookings.
- Combine activity only for the verified pair. When duplicate open bookings belong to that person, keep a protected booking first, then the oldest. Defer conflicting live assignments or two protected duplicates. Never combine different stable Twitch accounts.
- Sample the latest 100 messages from each selected Discord channel every five minutes. Use Twitch chat and booking times too. Record only the latest original time for each open owner. Expire after 45 minutes. Keep assigned requests visible until an explicit action. Do not change service order on a timer.
- Use one shared staff message per mode. Show ten requests grouped by map name, then booking time and ID. Show one heading per group, identities, goal, relative time or leader and a right-hand Take or Manage button. Do not show notes on the shared list. Keep the current cursor on automatic edits. Support Previous, Next and Refresh for sherpas. Refresh starts at the first page. Recover empty pages and missing messages.
- Check staff permissions, message, ownership, revision and competing claims. Activity expiry alone permits Take from an existing control. An unrelated assignment or page edit does not invalidate a request action. Allow one assignment per person and many per sherpa. Only the streamer can take Twitch-only bookings.
- Take silently detaches one automatic member. Pins do not reserve a person. Active, reserved and reviewed raids protect all their members. Exclude assigned people from conventional review, start, pull and repair. Keep all-busy groups unchanged. Regroup busy members of mixed groups and preserve their booking age.
- Manage is private. Ping is best effort once per panel. Call the requester channel and also Twitch for the streamer. Name the original leader. Disable volunteer Ping after contact loss. Release restores automatic grouping and preserves activity. Confirm Complete and permanent Cancel. Confirm all streamer overrides. A completion credits the assigned sherpa with one helped request and zero successful raids.
- Both queue commands show the assigned leader and the other open requests. In the request channel, /cancel allows only the requester to confirm withdrawal of an open booking, even during review or a raid. Close the last member's raid without credit. Refresh the affected messages. Do not send a separate memo.

## Verification tasks

Use signed Worker requests, mocked provider calls, local D1 migrations and transactions, Discord payload and deployment tests, and all four benchmark scales. Verify authorization failures, stale versions, overlap, rollbacks and delivery recovery. Check live rendering and authorization separately on DEV after CI.
