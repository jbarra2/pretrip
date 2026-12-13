# Pretrip

A local page to check before a drive. Pick a start and a destination from your saved places (Home, Work...), optionally with an arrive-by time, and it shows when to leave (with a buffer), the weather at both ends, what to wear or bring, and crashes, closures and construction near the route. It never tracks location: it only knows the places you type in and save.

The log of plans and changes is [LOG.md](LOG.md). Add to it at the end of every working session.

## Status

Being built. The outside-API check in `scripts/` passes with real keys. The server serves the page, saved places work (add, list, delete, each geocoded once), and so does the trip check (when to leave for an arrive-by time, and the trip if you leave now, from TomTom routes kept for 3 minutes), with the weather at both ends from NWS (forecasts kept for 45 minutes, each place's forecast point and time zone kept in the database for 7 days), and what to wear or bring from the plan's rules (every threshold in `src/wear-rules.ts`; frost adds 10 minutes to clear the windshield). The page shows the day's TomTom count, and `/api/status` gives when it starts again (midnight UTC) and each source's last result. The Must list is done. From the Should list, NWS weather alerts at both ends (each point's kept for 5 minutes) and the incidents along the route (from the line of the route leaving now, in at most 4 boxes, each kept for 3 minutes; the rules are in `src/incidents.ts`) are built; next is the OpenAPI spec.

Layout: `src/` is the server (`server.ts` starts it, `app.ts` holds the routes and request checks), `public/` is the page, and `test/` holds the HTTP-level tests and their helpers (unit tests sit next to their code in `src/`).

## Run and test

One-time setup: copy `.env.example` to `.env` and fill it in, then turn on the hooks with `git config core.hooksPath .githooks`.

- `npm start`: serves the page at `http://127.0.0.1:4310/` (`PORT` in `.env` changes the port), reading `.env` if there is one. A missing key doesn't stop it: the page says which source isn't set up. A setting that is present but wrong stops it with a message naming the variable. `PRETRIP_BUFFER_MINUTES` sets the leave-by buffer (default 10). Saved places go in `data/pretrip.db` (`PRETRIP_DATA_DIR` moves it).

- `npm run check:apis`: calls TomTom and NWS for a made-up sample trip, using the keys in `.env`, and prints the fields the app will use. Add `-- --save` to also record each response in `test/fixtures/recorded/`, with the key and User-Agent removed. Only the NWS recordings (`nws-*.json`) may be committed, and only after reading them; a test scans every file under `test/fixtures/` for an email address, the User-Agent or a key. TomTom's responses are not republished: TomTom fixtures are written by hand, modelled on the recorded shapes, and the `tomtom-*.json` recordings stay local.
- `npm run verify`: the single check before a commit. It type-checks everything, then runs every test.
- `npm test`: the tests only (vitest). Every test file runs in its own process, with the machine's time zone set to `Pacific/Auckland`, and with `fetch`, `node:http` and `node:https` refusing every host but `127.0.0.1` (`test/setup.ts`). So a time shown in the wrong zone, or a request to a live API, fails. The app's own outside calls go through `fetch` only.
- `npm run test:browser`: clicks through the page in headless Edge or Chrome (whichever is installed; `BROWSER` points to another), against the real app with a temp database and a made-up TomTom. It needs a browser, so it is separate from `verify`; run it after any change to `public/`.
- Tests may not write, create or delete anything in `data/` or `test/fixtures/recorded/`, and may not reach pretrip's own port: `test/setup.ts` refuses it, in the test process and in every Node process a test starts.
- `sh .githooks/test.sh`: tests the git hooks. Run it after any change to them.

## Stack

- TypeScript on Node 24 (the `engines` field in `package.json`). Node runs the `.ts` files directly, so there is no build step: `tsc` only type-checks, imports keep their `.ts` extension, and only syntax Node can strip is allowed (no enums, namespaces or parameter properties).
- Express backend. It makes every outside call, so keys never reach the browser.
- One plain page (HTML, CSS, a small script, no framework), served by Express.
- SQLite through better-sqlite3, for saved places and the daily request counter. The package ships a prebuilt binary for each platform and opts out of compiling (`"gypfile": false`). If npm warns that its `node-gyp rebuild` install script isn't approved, leave it unapproved: nothing needs building.
- zod for validation, vitest for tests.
- A hand-written OpenAPI spec rendered with Scalar.

Ask before adding any dependency not listed here. Versions are pinned exactly (`npm install --save-exact`).

## Rules that don't change

1. **No location tracking.** Never call the browser's geolocation API or anything that follows the user. Places are typed in once and saved locally.
2. **API keys stay on the server.** They live only in `.env`, which is git-ignored, refused by the hooks, and denied to Claude Code. The server loads them at startup and never sends them to the browser, logs them, or shows them in an error. `.env.example` lists the variable names only, and every new variable goes there too. Recorded API responses used as test fixtures have keys removed from any URL in them.
3. **Saved places are private.** They live only in the local SQLite database in `data/`, which is git-ignored, refused by the hooks, and denied to Claude Code. Never put a real address or exact coordinates in the repo, logs, error messages or test fixtures; tests use made-up places. Logs name a place by its saved name ("Home"), never by its address.
4. **Local only.** The server listens on `127.0.0.1`.
5. **Validate everything that comes in.** zod checks every request (place IDs, names, addresses, times) and every outside API response before it is used. Reject anything unexpected.
6. **API text is untrusted.** Alert and incident text from outside services is rendered as text (`textContent`), never as HTML (`innerHTML`).
7. **One source failing never breaks the page.** Every outside call has a timeout of about 5 seconds. If a source fails, the page shows the rest plus a plain note such as "Traffic unavailable right now".
8. **Stay inside the free tiers.** Cache weather for 30-60 minutes, the NWS point lookup for days, routes and incidents for 2-5 minutes, and geocoding once per saved place. Count TomTom requests per day and stop calling at 2,000 (the free tier is 2,500); the page then says the daily limit is reached.

Times are shown in the place's own time zone (default `America/Los_Angeles`), and no result may depend on the machine's time zone. Tests run offline on recorded responses and never call the live APIs.

## Workflow

**Branches and commits**

- `main` is the source of truth. `develop` is where tested work rests before release. Feature branches (`feature/<topic>`) come off `develop`.
- The owner makes every commit and every push. Claude Code stages the files that belong in a commit, by name, and suggests a one-line message. It never commits, pushes, merges or opens a pull request.
- Claude Code never commits to, merges into, rebases, moves or switches to `main`. Releases are the owner's: a signed `--no-ff` merge of `develop` into `main`.
- Commit messages read like ordinary commits: no `Co-Authored-By`, no "Generated with Claude Code", no session links, and no mention of Claude in commits or pull requests.
- Never skip or switch off the git hooks.
- Commit often, so a working state is always easy to roll back to.

**Enforced mechanically.** Don't change these guardrails without asking.

- `.claude/settings.json`:
  - Denies pushes; switching to or moving `main` with `switch`, `checkout`, `branch` or `update-ref`; skipped hooks; any git command that names `core.hooksPath`; forced adds; `git clean`; `gh auth`; reading `.env` files or `secrets/`; and reading or editing `data/` or database files.
  - Asks before `ssh`, `gh`, installing packages, discarding work, reading `private/`, and editing `.claude/`, `.githooks/`, `.github/workflows/`, `.gitignore` or `.gitattributes`.
  - Turns off commit and pull request attribution.
- `.githooks/` (turned on with `git config core.hooksPath .githooks`):
  - `commit-msg` refuses AI attribution.
  - `pre-commit` refuses paths that must never be committed (see `never-commit.awk`: `private/`, `secrets/` and `data/` folders, database files, `.env` files, key files, `*.local.*` and the top-level `PLAN.md`), then scans the staged changes with gitleaks.
  - `pre-push` re-checks every outgoing commit, and requires good signatures on `main` after `signed-baseline`. While that file is empty, the signature check only warns.
- CI, when it's added: the tests, `sh .githooks/test.sh`, the attribution check on every commit, and gitleaks.

**Working rules**

- Security and stability come first.
- Verify before calling anything done: run the tests, then the owner tries it with real saved places and keys and reports what they see.
- `PLAN.md` is the owner's private brief. It is not tracked and must never be committed.
- `LOG.md` and every other tracked file stay free of personal details: no addresses, coordinates, emails, accounts or keys.
