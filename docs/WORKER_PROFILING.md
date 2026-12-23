# Profile Worker CPU Use

## Scheduled activity check

1. Run `npm run profile:worker` with a clean local profile database.
2. Use the Wrangler profiler as described below. Keep the local server on port 8787.
3. In a second terminal, run `node scripts/profile-worker.mjs sweep 3` to warm up the Worker.
4. Start the profiler. Run `node scripts/profile-worker.mjs sweep 60`. Stop the profiler.
5. Check for 60 invocations and 1,080 channel reads. Check the Worker log for errors.

The local server simulates 36 channels. Each poll reads 18 channels with 100 synthetic messages each. The same 100 authors appear in each channel. This measures discovery, parsing, activity checks and idle publication. Large attachments, a full expiry batch and Discord edits can increase CPU time.

On Linux, you can also record the first value in `/proc/<pid>/task/<pid>/schedstat` for the Worker process before and after the 60 runs. Divide the difference in nanoseconds by 60,000,000 to get average milliseconds per invocation. This figure includes local services. Check deployed CPU time separately in Cloudflare.

## HTTP requests

Use this procedure to compare Worker CPU use before and after a code change. It uses local workerd. It does not use a Cloudflare account, a remote D1 database, or real platform credentials.

1. Run `npm run profile:worker`.
2. Wait for Wrangler to start.
3. Press `D` in the Wrangler terminal.
4. Select **Profiler** in DevTools.
5. Select **Start**.
6. In a second terminal, run `npm run profile:replay`.
7. Select **Stop** in DevTools.
8. Save the profile under `.artifacts/worker-profile` if you need it for local comparison.

The replay command sends 100 sets of these requests:

- Twitch verification.
- Discord ping.
- Valid Twitch request creation.
- Invalid Twitch request guidance.
- Twitch queue lookup.
- Discord activity list rendering.

The command uses local D1 and a local mock for Discord and Twitch replies. The setup command generates temporary signing values under `.artifacts`. Do not copy these temporary values to GitHub settings or a deployed Worker.

Repeat the same procedure on both revisions. Compare signature verification, request creation, queue rendering, activity list rendering, JSON work, and cryptographic key imports. Record a short result in the pull request. Do not use local wall time as a deployment limit. Do not commit the generated keys or CPU profile. Use the fully local D1 benchmark for database cost decisions.
