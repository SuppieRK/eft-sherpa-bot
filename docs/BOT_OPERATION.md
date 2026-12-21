# Bot operation

## Viewer commands

You can book on Discord or Twitch.

- Use `!request [mode] [map] [goal]` to ask for help.
- Use `!queue` to see your next request and the raids before it.
- Use `/request` in Discord to open the request form.
- Use `/queue` in Discord to see your next request.
- Use `/link-twitch` in Discord to verify your Discord and Twitch accounts.
- Use `/cancel` in the request channel to withdraw your request. Select the booking and confirm. You can cancel during review or an active raid.

Use `seasonal`, `pvp-seasonal`, or `pvp seasonal` for PvP Seasonal. Use `pvp` for PvP. Use `pve` for PvE.

The Twitch goal is optional. The bot uses `General raid help` when the viewer does not give a goal.

The Discord `/request` command requires a game mode. Discord does not open the form until the viewer selects PvP Seasonal, PvP, or PvE.

For your first Discord booking, select **Connect Twitch**. Verify your Discord account and authorize Twitch. Return to Discord and select **Continue**. The link expires in ten minutes. If it expires, use `/request` again. A previous manual link also needs verification.

The form asks for an Escape from Tarkov name, a map, a goal, and optional notes. The goal has a limit of 150 characters. The notes have a limit of 250 characters.

The bot groups requests only when the mode and map are the same. One viewer can have one active request for each mode and map. Queue position is for the selected mode. The raids-ahead value uses the same service order as the staff board.

If you request the same mode and map again, the bot keeps your original goal and queue position. Discord shows the date of the first request. Use `/queue` in Discord or `!queue` in Twitch to check it. If the raid has a reserved leader or automatic filling is off, staff can find the request on the raid board. It stays off the activity list.

**Warning** — If you confirm `/cancel`, you lose your place. To replace a request, cancel only that mode and map. Then use `/request` again.

## Activity lists

Use `/activity` in the private staff channel. The messages and links show **PvE**, **PvP Seasonal**, then **PvP**. Use this command again to get current links after an upgrade or a message replacement. Each map has a separate heading. A full page shows eight to ten requests. More maps leave less space for requests. **Previous** and **Next** change the page for all staff. **Refresh** returns to the first page. Automatic edits keep your place.

**Open sherpa requests** counts all open bookings for this mode, including idle and assigned requests. **Ready to take** counts bookings that a sherpa can take because the requester is free and was active in the last hour. Both counts include all pages. One person can have more than one booking.

On `/activity` and `/requests`, the first line shows the Twitch name, Discord contact, age of the booking and **Last active**. The second line shows the goal.

The bot looks for activity in the last 60 minutes. A booking, a chat message, `/queue` or `/cancel` counts as activity. When you confirm a cancellation, the bot updates the activity time for your remaining requests. This does not guarantee that the viewer can join.

The bot automatically checks server channels and active threads where it can read messages. This includes private channels that the bot can read. Use Discord permissions to control access. Every minute, the bot checks up to 18 channels. It rotates through larger lists. It reads up to 100 recent messages per channel and can miss messages in a busy channel. The list also uses Twitch chat. A verified link combines both sources.

Select **Take** to lead one requester. This action is silent. Each sherpa, including the streamer, can take up to four people at a time across all three lists. Complete or release a request to make room. Only the streamer can take a Twitch-only request. Assigned requests stay visible. The viewer’s other requests disappear from all activity lists. If an update fails, an old button can remain visible until the next check. It cannot assign the viewer again. `/queue` shows the leader. On Twitch, `!queue` and Ping show the leader’s verified Twitch name when available. Otherwise, check Discord for the leader.

Select **Manage** to see private details.

- **Ping** calls the viewer in the request channel. A streamer also calls Twitch if the requester has a current Twitch contact. Check the delivery result. Open **Manage** again to send another call.
- **Release** removes the leader and restores automatic grouping. It does not change the booking time or activity.
- **Complete** gives the assigned sherpa credit for one helped request. Confirm the result.
- **Cancel request** permanently cancels this booking after confirmation.

Only the streamer can override another leader. Confirm each override. A planned raid with a leader or with automatic filling off protects only the requests in that raid. Other eligible requests from the same viewer can appear as soon as the viewer books them. An open review, an active raid or an individual assignment blocks other requests from that viewer. A pin alone does not reserve a viewer.

### Check open requests

A request with **Manage** is already in progress. It counts only toward **Open sherpa requests**.

Use `/requests` in the staff channel. Select a mode or use the default, PvE. Only you see the reply. The list shows all open requests, including idle, reserved and assigned requests. Each page shows up to ten requests, oldest first. **Busy elsewhere** means the person has another request in review or in progress. **Previous** and **Next** change only your page. **Refresh** starts at the first page.

The first time on each row shows the age of the booking. **Last active** shows the last activity the bot recorded, even after one hour. **N/A** means the bot has no record. Older versions deleted records after one hour. The next activity replaces **N/A**. The streamer decides when a request is too old.

**Warning** Removal cancels one request for everyone, even during a raid. If you remove the last member, the bot closes the raid without credit. The bot sends no notification to the requester.

Only the streamer can select **Remove**. Check the name, mode, map, goal and status. Select **Remove** again to confirm, or **Back** to keep the request. If the assignment or status changes first, check the updated list and try again.

## Staff controls

Use `/board` in the staff channel. The board shows ten raids per page in one list. Active raids appear first. Pinned planned raids appear next, with the latest pin first. Other planned raids follow in FIFO order.

Only the streamer can select **Previous**, **Next**, **Pin to top**, or **Unpin**. All staff see the same page. Every data update and **Refresh** return the board to page one. Page navigation keeps the selected page until the next update.

Select **Pin to top** to bring a planned raid before other planned raids. Select **Unpin** to return it to its normal place. The Pin to top list shows only unpinned planned raids. The Unpin list shows only pinned planned raids. Each list is absent when there is no matching raid on the page. These controls do not move requesters or stop automatic filling. **Review a raid** stops automatic filling. Both viewer queue commands use the new service order.

Select **Review a raid**. The bot freezes the proposed group and opens one raid message. The raid message shows each requester, goal, and note. The bot does not assign a leader, start a raid, or call a requester during review.

The planned raid message has these controls:

- **Call and start raid**;
- **Pull requester up**;
- **Move requester to next raid**;
- **Remove requester**;
- **Cancel review**.

Use **Move requester to next raid** or **Remove requester** before you call the raid when the proposed group must change. Automatic grouping and requester limits do not change. A reviewed raid does not accept a new automatic requester.

Use the **Pull requester up** list to fill an open requester place in a reviewed or active raid. The source must have the same mode and map. A planned source can have a reserved leader, even when automatic filling is off. The source must not have an open review message. You cannot take a requester from an active raid. Only the raid leader or streamer can pull a requester into an active raid.

If both raids have open review messages, select **Cancel review** on the source. Then select **Refresh** on the board and open the destination details. A remaining source group keeps its reserved leader. A frozen source without a reserved leader stays protected.

The list shows the Twitch names and goals from one source raid. Select **Previous source** or **Next source** to see other source raids. Sources appear in service order. The list is disabled and shows **No compatible requester available** when no suitable request exists.

The pull does not call a requester, assign a leader, or start a raid. An active raid keeps its leader, start time, and call state. Only the selected requester joins the destination.

Select **Cancel review**, next to **Call and start raid**, to close the planned review message. This control does not cancel the raid or a help request. The raid stays frozen on the board. Select the raid from **Review a raid** when you want to open new details.

If someone deletes a planned raid review message, select **Refresh** or select that raid from **Review a raid**. The bot removes the old board link. It does not create a replacement message. Select **Review a raid** later to open new details.

If someone deletes the details for an active raid, select **Refresh**. The bot restores the active message because it contains the raid result controls.

After the pull, the bot can move all requesters who remain in the source raid to the next compatible raid. The bot makes this move only when all remaining requesters fit. Otherwise, the source raid stays in its current place.

Select **Call and start raid** when the group is correct. The staff member who selects this control becomes the leader. The bot starts the raid and calls only the current requesters. The bot sends a Discord call with the mode and map. The bot also sends a Twitch call with the mode and map when the streamer is the leader.

The active raid message has these controls:

- **Record a raid result**;
- **Pull requester up**, when a requester place is available;
- **Postpone requester**;
- **Remove requester**.

The leader or streamer can record **Helped** or **Postpone raid** at any time while the raid is active. An unsuccessful in-game run needs no bot action.

**Postpone raid** moves the same raid to the end of the raid list. The raid keeps its remaining requesters and reserved leader. It returns to planned state with no manual placement or pending calls. Select **Call and start raid** to start it again. **Postpone requester** moves one requester to a dedicated raid after the current raid. **Move requester to next raid** moves one requester to the next existing unreviewed raid with the same mode and map and an open requester place. This control is absent when no eligible later raid exists. The destination can be on another board page. The move does not create a raid. **Remove requester** cancels the help request.

Staff can use the board at any time. The Twitch schedule does not hide the board or stop requests.

## Staff statistics and users

The streamer and volunteer sherpas can use `/stats` only in the Discord staff channel. The bot shows a caller-only all-time list. The list shows submitted, helped, open, and canceled requests. It also shows successful raids and up to ten raid leaders. A leader receives credit for completed requesters in a helped raid. Each individual completion adds one helped requester and zero successful raids. The command does not have a Twitch version. It does not create a stored message.

The streamer and volunteer sherpas can use `/users` only in the Discord staff channel. The bot shows ten users at a time in Twitch-name order. Use **Previous** and **Next** to move through the list. The list shows if the bot observed the Twitch ID, if Discord is linked, and if the Escape from Tarkov name is present.

Select **View user details** to inspect a profile. Check the verified or unverified label next to the Discord member. Ask unverified members to use `/link-twitch`. Staff can add a missing Escape from Tarkov name. If the stored name equals the Twitch login, check the name with the viewer. Select **Correct EFT name** only if it is wrong. Twitch bookings show the saved name. If the name is missing, the booking shows the login until staff add the name.

If Twitch reuses a login, the bot checks both account IDs with Twitch. The former owner keeps their profile and bookings under their current login. If the former owner's new login already has a manual profile without a Twitch ID, the bot keeps that profile and its bookings separate under **Retired account**. If Twitch no longer lists the former account, the bot marks it as retired and stops Twitch calls to it. Without a verified Discord link, the booking stays open in `/requests` and does not count as ready to take. You can still manage an existing assignment. Only the streamer can select **Reset Twitch link** and confirm. This keeps bookings and statistics. The viewer must verify both accounts again with `/link-twitch`.

Activity lists update when an assignment ends or a raid review closes. Other open reviews, raids and reservations can still block requests. Use `/requests` to check the status. If Discord delays an edit, the bot retries the affected message. The next one-minute check also retries pending board edits. It does not repeat raid calls. The result controls appear as soon as the raid starts. The bot waits up to five seconds for Twitch chat. It updates the raid details with the call results and retries temporary edit failures. If the status still shows **pending**, refresh `/board` to check the stored result.
