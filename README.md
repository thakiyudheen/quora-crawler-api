# http-quora-questions-crawler

HTTP Cloud Function that signs in to Quora, searches every keyword in the `Input`
tab of the existing Google Sheet, and writes the topic and url of each new
question to the `Log` tab through the existing Apps Script web app. Question
pages are not opened and no answer text is collected.

## What this function does

1. `GET ?type=Input` reads all keywords from the `Input` tab.
2. `GET ?type=Log` reads all known URLs from the `Log` tab for deduplication.
3. One browser is opened with Puppeteer and the stealth plugin.
4. `quora.js` restores cookies from `.session/quora_cookies.json` (or from the
   path in `QUORA_SESSION_PATH` when that is set), opens `https://www.quora.com/`, and fills in
   the email and password from `QUORA_EMAIL` and `QUORA_PASSWORD` if the login
   modal is shown. Cookies are saved after a successful sign-in.
5. For each keyword it searches Quora, waits for Cloudflare, scrolls 15 times,
   and collects up to 100 unique question links as `topic` (link text) and
   `url`. Answer-page and notification links are skipped. Links already in `Log`
   are skipped; the rest are new.
6. A failed keyword is logged and skipped, and the remaining keywords still run.
   A redirect to the Quora login page raises `QuoraAuthError` and stops the run.
7. Unless `DRY_RUN=true`, each keyword's new rows are POSTed to the `Log` tab
   with keyword, topic, url and status `Pending`. No `rowNumber` is sent, so
   `QuoraRun` is never marked `Done`.

## Request contract

### Method

`GET` or `POST`. Both run the same crawl. No query parameters or body are read.

### Success response

- Status: `200`
- Body:

```json
{
  "success": true,
  "message": "Ok",
  "totalKeywords": 2,
  "failedCount": 0,
  "failedRowNumbers": [],
  "dryRun": false,
  "results": [
    {
      "rowNumber": 2,
      "keyword": "spain eu blue card",
      "found": 96,
      "rows": 3,
      "errors": [],
      "status": "Posted"
    }
  ]
}
```

Keyword `status` values are `Posted`, `Dry run`, `No new questions`,
`Post failed` and `Failed`. The response is sent only after every keyword has
finished.

### Common error responses

- `500`: unexpected failure, returned as `{ "success": false }`. The cause is
  written to the log.

## Logging

All logging uses the local `logger.js` helper (JSON lines, Cloud Logging friendly) with the service name
`http-quora-questions-crawler`. There are no `console.*` calls. `LOGS_ENABLED=false` silences output and
`LOGS_LEVEL` sets the minimum level. The log covers:

- session restore and save, and browser launch
- Quora login detection and sign-in
- search start and one line per scroll (scroll number, page height, links on page)
- each keyword's found / already in Log / new counts
- each keyword result status
- sheet POST counts
- a final `Quora crawl completed successfully` line with the run summary (or an
  error line listing the failed rows)

Errors are logged as `err: err.message` inside the structured payload.

## Environment variables

Copy `.env.example` to `.env` for local runs. Set the same names on the Cloud
Function for deployment.

| Variable              | Purpose                                                    |
| --------------------- | ---------------------------------------------------------- |
| `NODE_ENV`            | `production`                                               |
| `LOGS_ENABLED`        | Structured logger switch                                   |
| `LOGS_LEVEL`          | Logger level, for example `debug`                          |
| `HEADLESS`            | `true` in production, `false` to watch the browser locally |
| `DRY_RUN`             | `true` crawls but does not write back to the sheet         |
| `QUORA_SHEET_WEBHOOK` | Apps Script web app URL used for every GET and POST        |
| `QUORA_EMAIL`         | Quora login email                                          |
| `QUORA_PASSWORD`      | Quora login password (Secret Manager in deployment)        |

`.npmrc` points `@jobbatical` packages at GitHub Packages and reads
`JB_GITHUB_TOKEN` from the environment. Never commit a plaintext token.

## Local development

### 1) Install dependencies

From this directory, with Node 24 (`nvm use 24`):

```sh
npm ci
```

### 2) Create `.env`

```sh
cp .env.example .env   # then fill in QUORA_SHEET_WEBHOOK, QUORA_EMAIL and QUORA_PASSWORD
```

### 3) Run a local crawl

```sh
npm run test:local     # one crawl using .env, using the same fake req/res as the function
npm run export:csv     # crawls and writes dry-run-quora-rows.csv instead of posting
```

The first run signs in with `QUORA_EMAIL` and `QUORA_PASSWORD` and saves the
cookies to `.session/quora_cookies.json`. Later runs reuse that file. Complete
any Cloudflare check or two-factor prompt in the browser window when `HEADLESS`
is `false`.

`export:csv` runs the same login and search for every keyword, does not read
the `Log` tab, and writes every found question to `dry-run-quora-rows.csv`. It
does not post to the sheet. The CSV columns are the union of the row fields and
always include `rowNumber`, `keyword`, `topic`, `url` and `status`.

Puppeteer uses `puppeteer.config.cjs`, so Chromium is cached in
`.cache/puppeteer`.

## Express server

The same crawl can be run as a normal Express server. This does not change the
Cloud Function entry point (`index.js`).

```sh
npm start
```

Routes:

| Method | Path               | Purpose                       |
| ------ | ------------------ | ----------------------------- |
| `GET`  | `/api/crawl-quora` | Run the Quora crawl           |
| `POST` | `/api/crawl-quora` | Same as GET                   |
| `GET`  | `/health`          | Health check                  |

The port comes from `PORT`, default `8080`:

```sh
curl http://localhost:8080/api/crawl-quora
curl -X POST http://localhost:8080/api/crawl-quora
```

The route calls the existing Cloud Function handler directly, so the crawl
logic and response format are unchanged.

## Module layout

| File                    | Role                                                               |
| ----------------------- | ------------------------------------------------------------------ |
| `index.js`              | Cloud Function `main` handler                                      |
| `server.js`             | Express server exposing `GET/POST /api/crawl-quora`                |
| `quora.js`              | Quora sign-in, browser session, search, link filter and crawl loop |
| `sheet.js`              | Apps Script client for `Input` and `Log`                           |
| `utils.js`              | `sleep`, `requestJitter`, CSV escaping and flags                   |
| `constants.js`          | Service name, Quora URLs and crawl limits                          |
| `exportRowsCsv.js`      | CSV export of found questions (`npm run export:csv`)               |
| `local.js`              | Local run with a fake `req` and `res` (`npm run test:local`)       |
| `puppeteer.config.cjs`  | Puppeteer cache directory                                          |
| `_deployment/deploy.sh` | Cloud Function deployment through the shared `functions.sh`        |

## Sheet behaviour (already deployed)

- `GET ?type=Input` returns keywords from column A.
- `GET ?type=Log` returns known URLs from column D, used for deduplication.
- `POST {type: 'Log'}` appends date, keyword, topic, url and status.

## Deployment

### Deploy to prod

```sh
npm run deploy:prod
```

`_deployment/deploy.sh` deploys one Gen2 HTTP Cloud Function named
`prod-http-quora-questions-crawler` in `europe-west1`, with:

- `entry-point`: `main`
- `runtime`: `nodejs24`
- `memory`: `2GiB` (headless Chrome needs more than 256MB)
- `timeout`: `3600s` (the Gen2 HTTP maximum, since a full crawl runs many keywords)
- `trigger`: HTTP (`--allow-unauthenticated`)
- service account: `cloud-functions@<project>.iam.gserviceaccount.com`

Pipeline flags: `deploy_to_prod=true`, `deploy_to_dev=false` and
`deploy_feature_branch=false`, so only production is deployed. The dev and
feature-branch functions would write to the same sheet with the same settings,
so they are not deployed.

`QUORA_PASSWORD` comes from Secret Manager. `QUORA_SHEET_WEBHOOK`, `QUORA_EMAIL`
and `QUORA_SESSION_PATH=/tmp/quora_cookies.json` are set in `deploy.sh` alongside
`NODE_ENV`, `LOGS_ENABLED`, `LOGS_LEVEL`, `HEADLESS=true` and `DRY_RUN=false`.
Each cold start signs in with the email and password, because `/tmp` is empty.

## Notes

- The function is publicly invokable (`--allow-unauthenticated`). Anyone who
  knows the URL can start a crawl that signs in with the configured Quora account
  and writes to the sheet. Add an API key check before it is shared more widely.
- The Quora session file is kept in `/tmp`, which Cloud Functions keeps only for
  the life of an instance.
