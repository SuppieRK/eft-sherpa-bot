# Bot operation

## Viewer commands

You need a Discord account. Twitch is optional. Use `/help` for a private command list.

1. Use `/request` and select PvE, PvP or PvP Seasonal.
2. Check your Escape from Tarkov (EFT) name. The form shows the name from your latest request. You can change the name for this run.
3. Select the map. Enter your goal (up to 150 characters) and optional notes (up to 250 characters).
4. Submit the form once for each run. You can have ten open requests, including repeat runs on the same map. If you have ten or more, wait for a completion or cancel a request.
5. Check `/queue`. Only you see this list. One message shows all your open requests, with your assignment first. After a transfer, a list can have more than ten requests. Then it shows up to 25 requests and **Cancel** for the first 12. The bot can shorten each goal to fit the message. Staff choose who to help. The bot gives no position or time estimate.

**Warning** When you confirm a cancellation, the bot closes that request for everyone. In the request channel, use `/queue`, select **Cancel** for the correct run and select **Confirm**. You can cancel an assigned request. In other channels the list is read-only.

### Optional Twitch connection

After you book, the bot offers **Connect Twitch** once. You can skip this step or use `/link-twitch` later. Verify your Discord account and authorize Twitch within ten minutes. If verification fails, the booking stays open. Use `/link-twitch` again to retry.

After you connect, Twitch chat counts as activity. Use `!queue` in Twitch for a public summary by mode and map. If no reply appears, send it again. The bot keeps goals and EFT names private. To change accounts, use `/link-twitch`, select **Disconnect** and confirm. Connect the new account with the same command. Your bookings stay with Discord.

## Activity lists

Use `/activity` in the private staff channel. The messages and links show **PvE**, **PvP Seasonal**, then **PvP**. Use this command again to get current links after an upgrade or a message replacement. Each map has a separate heading. A full page shows up to ten requests. Long text and more maps leave less space for requests. **Previous** and **Next** change the page for all staff. **Refresh** returns to the first page. Automatic edits keep your place.

**Open sherpa requests** counts all open bookings for this mode, including idle and assigned requests. **Ready to take** counts bookings that a sherpa can take because the requester is free and was active in the last hour. Both counts include all pages. One person can have more than one booking.

On `/activity` and `/requests`, the first line shows the optional Twitch name, Discord contact, age of the booking and **Last active**. The second line shows the EFT name for this run and the goal.

The bot looks for activity in the last 60 minutes. A booking, a chat message, `/queue`, `/help` or a successful Twitch connection counts as activity. When you confirm a cancellation, the bot updates the activity time for your remaining requests. For chat messages and commands, the bot saves a new time at most once every five minutes. Thus, a request can leave the list up to five minutes early. If only activity times change, the bot updates a list at most once every five minutes. Thus, **Last active** can be about ten minutes behind. The next check after the five-minute wait shows the saved time, even if the viewer sends no more messages. This does not guarantee that the viewer can join.

The bot automatically checks server channels and active threads where it can read messages. This includes private channels that the bot can read. Use Discord permissions to control access. Every minute, the bot checks up to 18 channels. It rotates through larger lists. It reads up to 100 recent messages per channel and can miss messages in a busy channel. The list also uses Twitch chat. A verified link combines both sources.

Select **Take** to lead one requester. This action is silent. Each sherpa, including the streamer, can take up to four people at a time across all three lists. Complete or release a request to make room. Assigned requests stay visible. The viewer’s other requests disappear from all activity lists. If an update fails, an old button can remain visible until the next check. It cannot assign the viewer again. `/queue` shows the leader. On Twitch, `!queue` shows the leader’s verified Twitch name when available. Otherwise, check Discord for the leader.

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

### Move requests to a new Discord account

**Warning** A transfer moves all open and closed requests and deletes the old profile and Twitch link. Check both accounts before you confirm. The bot does not ask the viewer for approval.

1. In the staff channel, use `/transfer`. The streamer or a volunteer sherpa can do this.
2. In **from**, enter the old Discord ID or the first part of the stored Discord display name, Twitch login or EFT name. In **to**, select the new Discord server member.
3. Select the correct old account if the bot shows several matches. Use the exact Discord ID to narrow the search.
4. Check the IDs and request counts. If both accounts have an assignment, the bot releases the old assignment. Select **Confirm** to move the requests.

The new account keeps its own Twitch connection and activity. A new profile starts without either. The viewer can use `/queue` to become active. Existing requests above the limit stay open.

Activity lists update when an assignment ends. If Discord delays an edit, the next one-minute check retries it. The bot does not repeat Ping.
