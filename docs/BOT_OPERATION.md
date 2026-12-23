# Bot operation

## Viewer commands

You can book on Discord or Twitch.

- Use `!request [mode] [map] [goal]` to ask for help.
- Use `!queue` to see your open requests and assigned sherpa.
- Use `/request` in Discord to open the request form.
- Use `/queue` in Discord to see your open requests and assigned sherpa.
- Use `/link-twitch` in Discord to verify your Discord and Twitch accounts.
- Use `/cancel` in the request channel to withdraw your request. Select the booking and confirm. You can cancel even after a sherpa takes the request.

Use `seasonal`, `pvp-seasonal`, or `pvp seasonal` for PvP Seasonal. Use `pvp` for PvP. Use `pve` for PvE.

The Twitch goal is optional. The bot uses `General raid help` when the viewer does not give a goal.

The Discord `/request` command requires a game mode. Discord does not open the form until the viewer selects PvP Seasonal, PvP, or PvE.

For your first Discord booking, select **Connect Twitch**. Verify your Discord account and authorize Twitch. Return to Discord and select **Continue**. The link expires in ten minutes. If it expires, use `/request` again. A previous manual link also needs verification.

The form asks for an Escape from Tarkov name, a map, a goal, and optional notes. The goal has a limit of 150 characters. The notes have a limit of 250 characters.

You can have one open request for each mode and map. Both queue commands show your assigned request first. The other bookings follow in order of creation. Staff choose who to help. The bot gives no position or time estimate.

If you request the same mode and map again, the bot keeps your original goal and booking time. Discord shows the date of the first request.

**Warning** When you confirm `/cancel`, the bot closes that request. To replace it, use `/request` again.

## Activity lists

Use `/activity` in the private staff channel. The messages and links show **PvE**, **PvP Seasonal**, then **PvP**. Use this command again to get current links after an upgrade or a message replacement. Each map has a separate heading. A full page shows eight to ten requests. More maps leave less space for requests. **Previous** and **Next** change the page for all staff. **Refresh** returns to the first page. Automatic edits keep your place.

**Open sherpa requests** counts all open bookings for this mode, including idle and assigned requests. **Ready to take** counts bookings that a sherpa can take because the requester is free and was active in the last hour. Both counts include all pages. One person can have more than one booking.

On `/activity` and `/requests`, the first line shows the Twitch name, Discord contact, age of the booking and **Last active**. The second line shows the goal.

The bot looks for activity in the last 60 minutes. A booking, a chat message, `/queue` or `/cancel` counts as activity. When you confirm a cancellation, the bot updates the activity time for your remaining requests. This does not guarantee that the viewer can join.

The bot automatically checks server channels and active threads where it can read messages. This includes private channels that the bot can read. Use Discord permissions to control access. Every minute, the bot checks up to 18 channels. It rotates through larger lists. It reads up to 100 recent messages per channel and can miss messages in a busy channel. The list also uses Twitch chat. A verified link combines both sources.

Select **Take** to lead one requester. This action is silent. Each sherpa, including the streamer, can take up to four people at a time across all three lists. Complete or release a request to make room. Only the streamer can take a Twitch-only request. Assigned requests stay visible. The viewer’s other requests disappear from all activity lists. If an update fails, an old button can remain visible until the next check. It cannot assign the viewer again. `/queue` shows the leader. On Twitch, `!queue` and Ping show the leader’s verified Twitch name when available. Otherwise, check Discord for the leader.

Select **Manage** to see private details.

- **Ping** calls the viewer in the request channel. The message includes the mode, map and any preparation reminder. A streamer also calls Twitch if the requester has a current Twitch contact. Check the delivery result. Open **Manage** again to send another call.
- **Release** removes the leader and shows eligible bookings again. It does not change the booking time or activity.
- **Complete** gives the assigned sherpa credit for one helped request. Confirm the result.
- **Cancel request** permanently cancels this booking after confirmation.

Only the streamer can override another leader. Confirm each override.

### Check open requests

A request with **Manage** is already in progress. It counts only toward **Open sherpa requests**.

Use `/requests` in the staff channel. Select a mode or use the default, PvE. Only you see the reply. The list shows all open requests, including idle and assigned requests. Each page shows up to ten requests, oldest first. The name of a sherpa appears only on the request they took. **Previous** and **Next** change only your page. **Refresh** starts at the first page.

The first time on each row shows the age of the booking. **Last active** shows the last activity the bot recorded, even after one hour. **N/A** means the bot has no record. Older versions deleted records after one hour. The next activity replaces **N/A**. The streamer decides when a request is too old.

**Warning** Removal cancels one request for everyone, even after a sherpa takes it. The sherpa gets no credit. The bot sends no notification to the requester.

Only the streamer can select **Remove**. Check the name, mode, map, goal and status. Select **Remove** again to confirm, or **Back** to keep the request. If the assignment or status changes first, check the updated list and try again.

## Staff statistics and users

The streamer and volunteer sherpas can use `/stats` only in the Discord staff channel. The bot shows a caller-only all-time list. The list shows submitted, helped, open, and canceled requests. It lists up to ten sherpas by helped requests. Each completion gives the assigned sherpa credit for one request. The command does not have a Twitch version. It does not create a stored message.

The streamer and volunteer sherpas can use `/users` only in the Discord staff channel. The bot shows ten users at a time in Twitch-name order. Use **Previous** and **Next** to move through the list. The list shows if the bot observed the Twitch ID, if Discord is linked, and if the Escape from Tarkov name is present.

Select **View user details** to inspect a profile. Check the verified or unverified label next to the Discord member. Ask unverified members to use `/link-twitch`. Staff can add a missing Escape from Tarkov name. If the stored name equals the Twitch login, check the name with the viewer. Select **Correct EFT name** only if it is wrong. Twitch bookings show the saved name. If the name is missing, the booking shows the login until staff add the name.

If Twitch reuses a login, the bot checks both account IDs with Twitch. The former owner keeps their profile and bookings under their current login. If the former owner's new login already has a manual profile without a Twitch ID, the bot keeps that profile and its bookings separate under **Retired account**. If Twitch no longer lists the former account, the bot marks it as retired and stops Twitch calls to it. Without a verified Discord link, the booking stays open in `/requests` and does not count as ready to take. You can still manage an existing assignment. Only the streamer can select **Reset Twitch link** and confirm. This keeps bookings and statistics. The viewer must verify both accounts again with `/link-twitch`.

Activity lists update when an assignment ends. If Discord delays an edit, the next one-minute check retries it. The bot does not repeat Ping.
