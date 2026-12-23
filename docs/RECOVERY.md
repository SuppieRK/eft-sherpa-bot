# Recover a deployment

**Warning** After **Release old raid memberships**, use a forward fix. An older Worker can create groups again. It cannot restore released memberships. If the step fails, check the deployed revision and the authenticated Worker endpoint. Run the deployment again after you correct the cause. The release operation is atomic and skips installations with no unfinished groups or waiting requests.

## Restore Worker code

Use this procedure when a new Worker version fails but D1 remains healthy.

Do not roll back to a version without game-mode support after the bot accepts a PvP Seasonal or PvP request. That version can mix incompatible requests. Apply a forward repair or deploy another verified mode-aware version.

Do not roll back to a version that does not support migration `0006`. That version can lose a request after a Twitch login change. Deploy a verified forward fix. Keep migration `0006` in D1.

WARNING: After migration `0012`, do not restore a Worker that uses split queues or raid attempt controls. It can read the retained columns but cannot preserve manual placement or shared pages. Deploy a verified forward fix. Keep migration `0012` and the live data.

1. Sign in to Cloudflare.
2. Open **Workers & Pages**.
3. Open the `eft-sherpa-bot` Worker.
4. Open **Deployments**.
5. Find the last verified version.
6. Select its menu.
7. Select **Rollback**.
8. Confirm the rollback.
9. Check the Worker health URL.
10. Run `/queue` and `!queue` with test accounts.

## Restore D1 data

WARNING: A D1 restore overwrites the live database. It can remove requests that arrived after the selected bookmark. Stop and identify the correct bookmark before you continue.

The deployment evidence contains a D1 Time Travel bookmark. The technical installer must compare that bookmark with the deployment time and current queue activity.

Run this command only after the streamer approves the data loss:

```text
npx wrangler d1 time-travel restore eft-sherpa-bot --bookmark=<BOOKMARK>
```

After the restore, deploy the compatible Worker version. Then check Discord, Twitch, and the queue.

Cloudflare has more information in [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/).
