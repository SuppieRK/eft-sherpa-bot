# EFT Sherpa Bot

EFT Sherpa Bot manages Escape from Tarkov help requests for the butcoffee community. Viewers can book without Twitch in Discord and check their requests in Discord or Twitch. Staff choose individual requests from Discord activity lists.

## Main functions

- Twitch viewers use `!queue` to check their bookings. Use Discord to book.
- Discord viewers use `/request`, `/queue`, `/help`, and `/link-twitch`.
- The streamer and volunteer sherpas use `/activity`, `/requests`, `/stats`, and `/transfer` in the Discord staff channel.
- The activity lists show recent requesters by mode and map. Sherpas can take requests independently.
- The bot stores requests and assignments in Cloudflare D1.
- `/stats` shows a caller-only all-time summary. `/transfer` moves requests to another Discord account.

See [Bot operation](docs/BOT_OPERATION.md) for the complete command behavior.

## Installation roles

The streamer owns these items:

- the GitHub fork;
- the Cloudflare account;
- the Twitch application and bot account;
- the Discord application.

The technical installer prepares these items. The streamer does not need a command line.

Start with [Streamer setup](docs/STREAMER_SETUP.md). The technical installer must also use [Installer setup](docs/INSTALLER_SETUP.md).

## Updates

The maintainer publishes a verified release. The streamer selects **Sync fork** and runs the **Deploy production** workflow. The bot does not install an update automatically.

See [Update the bot](docs/UPDATE.md).

## Development

Install Node.js 26 and npm 12. The required versions are in `.node-version` and `.npmrc`.

Run these commands:

```text
npm ci
npm run verify
```

`npm run verify` checks format, lint rules, TypeScript, unused code, migrations, documentation, workflows, tests, the Worker build, and tracked secrets.

Run `npm run benchmark:d1` before a release. This command measures all user operations with a fully local D1 database. It writes latency, binding calls, statements, rows read, rows written, and database size to the `reports` directory. Review D1 rows and binding calls first. The command checks an exact baseline and a separate maximum budget. The baseline update command cannot change the maximum budget. The benchmark cannot use a remote D1 database.

See [Contributing](CONTRIBUTING.md) before you send a change.

## Security

Do not put a token, client secret, private key, or password in this repository. Use GitHub environment secrets or ignored local files.

See [Security policy](SECURITY.md) to report a security problem.

## License

This project uses the MIT License. See [LICENSE](LICENSE).
