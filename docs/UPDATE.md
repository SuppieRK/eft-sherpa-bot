# Update the bot

New bookings use `/request` in Discord. Remove `!request` from your Twitch chat instructions. Existing bookings stay open. Viewers can still use `!queue`. No change to Twitch permissions is necessary.

The maintainer will tell you when a verified release is ready. Do not sync an update that does not have a GitHub release.

**Warning** This update permanently deletes old group raids and their history. It keeps bookings, individual assignments and earned credit. A Worker rollback cannot restore groups. The deployment saves a D1 recovery bookmark before the update.

1. Open your `eft-sherpa-bot` fork.
2. Select **Sync fork**.
3. Review the upstream changes.
4. Select **Update branch**.
5. Open the **Actions** tab.
6. Wait for **CI** to pass on `main`.
7. Select **Deploy production**.
8. Select **Run workflow**.
9. Select the `main` branch.
10. Select **Run workflow** again.
11. Wait for **Verify selected commit** to pass.
12. Select **Review deployments**.
13. Select `production`.
14. Select **Approve and deploy**.
15. Confirm that the deployment summary shows Discord, Twitch, and Worker health as `ready`.

Check **Apply request-only migrations** in the deployment log. In the staff channel, use `/activity` and `/requests`. Delete old board and group messages when convenient. Their buttons no longer work. You can delete the unused `RECIPIENT_LIMIT` variable.

If deployment fails, do not run it repeatedly. Give the workflow URL to the technical installer.

## Refresh the Twitch token

Use this procedure when the operator status reports an invalid Twitch token.

1. Open the **Actions** tab.
2. Select **Refresh Twitch token**.
3. Select **Run workflow**.
4. Select **Review deployments**.
5. Select `production`.
6. Select **Approve and deploy**.
7. Confirm that **Wait for Worker readiness** is green.

This workflow does not change bot code or the D1 schema.
