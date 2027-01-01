# Recover a deployment

**Warning** Migration 0021 deletes Twitch requests without a verified Discord owner, requests without an owner, unused profiles and unverified Twitch links. It keeps Discord bookings with a Discord ID. Migration 0020 deletes group history. A database restore can discard later bookings. Pause requests and scheduled work before a restore.

Check the selected commit, the active Worker version, the migration list and the D1 bookmark in the deployment evidence. If migration fails, keep maintenance active. Correct the cause and run **Deploy production** again. Completed migrations stay in place. If 0021 finished, use only a Worker that supports Discord accounts. Migration 0022 adds a flag for pending activity times. A Worker that reads this flag requires 0022. The previous Discord account Worker can still read this database, but it does not refresh deferred times. Prefer a forward fix. After a successful retry, check the commands in Discord.

If you must restore the previous schema, restore the database to the saved bookmark and restore the matching previous Worker before you resume traffic. Check open bookings, assignments, earned credit and activity totals.

## Restore Worker code

Use this procedure when a new Worker version fails but D1 remains healthy. Check that the selected version supports the current schema.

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
