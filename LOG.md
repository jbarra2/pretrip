# Log of plans and changes

What I set out to build, what I asked the agent (Claude Code) for, what was decided, and what was dropped. The plan comes first, then one entry per working session, oldest first.

## The plan

**Pretrip** is named after the pre-trip inspection drivers do before every drive. It is a page I open at home before a drive. I pick where I'm starting and where I'm going from my saved places (Home, Work...), and optionally an arrive-by time. It tells me:

1. **When to leave:** "Leave by 7:42 AM", including my buffer, plus the trip time now and how much traffic is adding. Without an arrive-by time, the trip time and arrival time if I leave now.
2. **Weather at both ends:** now where I'm starting, and the forecast at my destination for the hour I'll arrive, with any weather alerts first.
3. **What to wear or bring:** simple rules. Rain likely means a rain jacket, freezing means extra time to clear the windshield, strong wind gets a warning.
4. **On the way:** crashes, closures and construction near the route.

**Rules:** no location tracking (only places I type in and save); API keys stay on the server; saved places stay in a local database and out of the repo; the server listens on 127.0.0.1 only; every request and every API response is validated; API text is shown as text, never HTML; one source failing never breaks the page; caching and a daily request cap keep it inside the free tiers.

**Sources:** TomTom for routing (it works out the departure time for an arrive-by time), traffic incidents and geocoding. The National Weather Service (api.weather.gov) for hourly forecasts and alerts. WSDOT highway alerts as an option.

**Priorities, cut from the bottom:**

- **Must:** saved places (add, list, delete, geocoded once); the trip check with leave-by and leave-now; weather at both ends; what to wear or bring; timeouts, per-source failures, caching and the daily request limit; keys and places handled as the rules say.
- **Should:** TomTom incidents near the route, NWS alerts at both ends, an OpenAPI spec rendered with Scalar.
- **Could:** WSDOT highway alerts, a route map, refreshing while the page is open, a Celsius option.
- **Out of scope:** GPS or live location, accounts, notifications, a mobile app, hosting it on the internet.

## 2026-12-07: setup and the API check

**Set out to:** get the repo ready to work in, and confirm that both outside APIs answer the way the plan needs before building anything on them.

**Done by hand before the session:** created the repo, added the guardrails (git hooks, Claude Code settings, `.gitignore`, `.gitattributes`) and `.env.example`.

**Asked the agent for:** "Read PLAN.md and do the First session steps". That meant a `CLAUDE.md`, this log, and a small script that makes one TomTom route request with an arrive-by time and one NWS hourly-forecast request between two made-up points, printing only the fields the app will use. I run it with my own key and share the output. If either API fails, nothing else gets built until we've talked.

**Decided:**

- **Node 24**, which is installed and supported until April 2028, rather than moving to Node 26, the newer LTS.
- **better-sqlite3** for the database. Node's built-in `node:sqlite` is still a release candidate, not stable, on both Node 24 and 26.
- **I make the commits.** The agent stages files and suggests a message.
- **The check covers more than asked:** it also checks the leave-now route and geocoding, because the Must list depends on both. Incidents and alerts wait for the Should tier.
- **The sample trip** runs between two city centres (Olympia to Seattle), arriving at 8:30 the next morning, so no real place of mine is involved.
- **The check script needs no dependencies.** Node 24 runs TypeScript directly. Its tests use Node's built-in test runner for now and move to vitest with the scaffold.
- **`--save` records the responses** for later use as test fixtures, with the key and User-Agent removed. Only the NWS recordings get committed (US government data). TomTom fixtures will be written by hand from the recorded shapes, so none of TomTom's responses are republished in this repo.
- **The check is held to the same bar as the app's key handling.** It sends the key only to TomTom and the User-Agent only to NWS. It removes both from everything it prints or records, refuses redirects, gives up after 5 seconds, and strips control characters from API text before printing it.

**Dropped:** nothing from the plan. A fourth review round was skipped once the third found only test gaps, which were then fixed.

**How the check was verified:**

- 85 offline tests (Node's test runner, a fake fetch, and a local test server). They cover the daylight-saving days, a machine set to another time zone, timeouts, refused redirects, malformed responses, and every place the key or contact could leak.
- A mutation check: each of 78 deliberate breaks of a protection made a test fail.
- Three rounds of independent review, each with a security reviewer and a test reviewer. They found that a long API error was cut short before the key was removed (fixed: remove first, then cut). They also found a set of tests that could not fail, or that missed a spelling of a secret. All fixed, and the final security round found nothing.
- A live run with a fake TomTom key: NWS answered for the sample destination, and TomTom refused the key with a 401 without the key appearing anywhere in the output.

**Result:** the check is ready. **Next:** I run `npm run check:apis` with my real key and share the output. If all five checks pass, the next session scaffolds the project and builds the Must list.

## 2026-12-08: the real-key check, the toolchain, and saved places

**Set out to:** confirm the API check with my real keys, then start building: the TypeScript toolchain first, then the Must list in order, starting with saved places.

**The real-key check passed, 5 of 5.** The first run passed all three TomTom checks (TomTom kept to the arrive-by time). Both NWS checks failed only because the NWS User-Agent wasn't set yet. With it set, all five passed.

**Asked the agent for:** "Start step 6": set up the project, then build the Must list.

**Decided:**

- **Exact versions** of the planned stack: Express 5.3, better-sqlite3 13.2, zod 4.6, TypeScript 7.0 and vitest 5.1, all stable releases. Every version is pinned exactly.
- **No build step.** Node 24 runs the TypeScript directly, and `tsc` only type-checks.
- **better-sqlite3's install script stays off.** npm 11 asks before running a package's install script, and better-sqlite3 already ships a prebuilt binary for each platform, so nothing needs compiling.
- **The check script's tests moved to vitest unchanged.** Every test file now runs in its own process with the machine set to Auckland's time zone, so a time worked out in the machine's zone instead of the place's zone fails. Requests through `fetch`, `node:http` and `node:https` are refused unless they go to 127.0.0.1, so no test can reach a live API.
- **TomTom recordings stay out of git** through `.gitignore`, so a `--save` run on any copy can't be committed by accident. The NWS recordings will be committed with the weather work, after reading them.

**How the toolchain was verified:**

- The first type-check found two unchecked list reads in the tests, now fixed, and it is clean.
- All tests pass, and each of 20 deliberate breaks made a test fail. The breaks covered the time zone, each network block, the setup file not loading, test files sharing a process, and the check script's own start-up and protections.
- Two independent reviews. The security review found nothing. The test review found guarantees that no test proved: that each test file gets its own process, that the check script runs as a command, and that only fetch was blocked. Each now has a test.
- The dependency check found no packages from outside the npm registry, and npm audit is clean.
