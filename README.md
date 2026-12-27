# garmin-health

Puts Garmin metrics that Apple Health doesn't receive (Body Battery, HRV status,
training readiness, running form, laps, bike rides) within reach of Claude on a phone.

    Garmin Connect -> your PC (SQLite) -> Cloudflare (D1 + Worker) -> Claude

The PC only has to be on to bring in new data, not to answer questions.

![Dashboard with made-up data](docs/dashboard.png)

*The dashboard, showing made-up data.*

This is an unofficial personal project, not affiliated with or endorsed by Garmin.
It uses the community [garminconnect](https://github.com/cyberjunky/python-garminconnect)
library, which can break when Garmin changes its site. The figures are watch
estimates, not medical measurements.

## Set up

You need Python 3.12+, [uv](https://docs.astral.sh/uv/), Node.js 22+, a Cloudflare
account and a GitHub account.

### 1. Get your data

From the project folder:

    uv sync
    .venv/bin/python login.py                 # asks for your Garmin login and MFA code
    .venv/bin/python -m garmin_health.sync    # the first run fetches up to a year, so it takes a while

Without uv: `python3 -m venv .venv && .venv/bin/pip install -e .`

### 2. Deploy the connector

    cd worker
    npm ci
    cp wrangler.example.jsonc wrangler.jsonc  # ignored by git
    npx wrangler login
    npx wrangler d1 create garmin-health
    npx wrangler kv namespace create OAUTH_KV

Create a [GitHub OAuth app](https://github.com/settings/developers) with the callback URL
`https://garmin-health.YOUR-SUBDOMAIN.workers.dev/callback`. Then fill in `wrangler.jsonc`:

| Setting | Value |
| --- | --- |
| `PUBLIC_URL` | The Worker's address, with no slash at the end |
| `GITHUB_CLIENT_ID` | From the OAuth app |
| `ALLOWED_GITHUB_ID` | The `id` shown at `https://api.github.com/users/YOUR-NAME` |
| `database_id` | Printed by `d1 create` |
| `kv_namespaces` → `id` | Printed by `kv namespace create` |

Create the tables, deploy, and set the two secrets:

    npx wrangler d1 migrations apply garmin-health --remote
    npm run deploy
    npx wrangler secret put GITHUB_CLIENT_SECRET   # from the OAuth app
    npx wrangler secret put INGEST_TOKEN           # a long random value, e.g. from: openssl rand -hex 32

### 3. Upload

Create `data/connector.json` with the same address and upload token, and run
`chmod 600 data/connector.json`:

    {"url": "https://garmin-health.YOUR-SUBDOMAIN.workers.dev", "token": "YOUR_INGEST_TOKEN"}

Then, from the project folder:

    .venv/bin/python -m garmin_health.push

### 4. Connect Claude

In Claude's connector settings, add a custom connector named `Garmin health` with the
address `https://garmin-health.YOUR-SUBDOMAIN.workers.dev/mcp`, and sign in with GitHub.

### 5. Sync daily (Linux with systemd)

The unit expects the project in `~/garmin-health`; edit the paths if it is elsewhere.
It runs at 9:00 New York time; change `OnCalendar` in the timer for another time.

    mkdir -p ~/.config/systemd/user
    cp systemd/garmin-health.* ~/.config/systemd/user/
    systemctl --user daemon-reload
    systemctl --user enable --now garmin-health.timer
    loginctl enable-linger                    # keep it running while you are logged out

Logs: `journalctl --user -u garmin-health`. If Garmin rejects the login, run `login.py` again.

## What is stored where

- `data/garmin.db`, on your PC only: raw Garmin responses, plus tidy tables rebuilt from them.
- `~/.garminconnect`, on your PC only: the Garmin login token. Your password is not saved.
- `data/connector.json`, on your PC only: the connector's address and upload token.
- Cloudflare: daily metrics, runs, laps and rides. No titles, places, GPS or Garmin login.

Garmin revises recent days, so a day is fetched again until it is a week old.
Days uploaded before they ended are marked incomplete and left out of averages.

## Access

The connector signs people in through GitHub and accepts one account, set by
`ALLOWED_GITHUB_ID`. Changing that cuts off existing sessions. The upload token
can only replace health data; it cannot read it. The optional widget token can only read
the widget's four metrics for the last 7 days with data.

## Dashboard

`dashboard/index.html` is a page for a Claude artifact. It holds no health data: it reads
the connector named exactly `Garmin health` each time it is opened. To use it, ask Claude
to publish the file as an artifact that can use that connector.

## iPhone widget

`widget/garmin-widget.js` is a widget for the free [Scriptable](https://scriptable.app) app.
Small and the rectangular Lock Screen size show training readiness, time asleep, resting
heart rate and overnight HRV. Medium charts the last 7 days of one of them.

1. Make a token with `openssl rand -hex 32`. From `worker`, run
   `npx wrangler secret put WIDGET_TOKEN`, paste it, then `npm run deploy`.
2. In Scriptable, add a script named `Garmin` and paste in the file.
3. Run it once. Enter the Worker's address and the token, which stay in the iPhone's Keychain.
4. Add a Scriptable widget to the Home or Lock Screen, edit it, and choose `Garmin`.
5. For a medium widget, also set **Parameter** to `readiness`, `sleep`, `rhr` or `hrv`.
   To swipe between charts, add one widget for each and drag them onto each other as a stack.

The date shown is the day the numbers belong to; on the Lock Screen, a caution sign means
they are not from today. New numbers appear after the daily sync,
and iOS decides when a widget refreshes. The last reply is kept on the phone for use offline.

## Add a metric

Add it to `metrics.json` and `garmin_health/normalize.py`, then run
`sync` and `push` and redeploy the Worker. Raw responses are kept, so past days
fill in without another download.

## Tests

    .venv/bin/python -m pytest
    .venv/bin/ruff check
    cd worker && npm run typecheck && npm test && node test/e2e.mjs

The last one runs the real Worker locally with a stand-in GitHub.

## License

[MIT](LICENSE)
