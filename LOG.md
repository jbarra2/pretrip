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

### The server and saved places

**Built:** the server (`npm start`, at http://127.0.0.1:4310/) and the first Must item, saved places. The page lists them, adds one from a name and an address (TomTom looks the address up once, when it's saved), and deletes one with a second click to confirm.

**Decided:**

- **The server starts without keys.** The page then says which source isn't set up. A setting that is present but wrong, such as a bad port, stops it with a message that names the variable without repeating its value.
- **A web page open in the same browser can't use the server.** The server only listens on 127.0.0.1, but any web page in the browser can still send it requests. So:
  - every request must be addressed to 127.0.0.1 or localhost on its own port, which stops DNS rebinding;
  - the API refuses requests that the browser marks as coming from another site;
  - saves must be sent as JSON, which an HTML form can't send;
  - no response allows another site to read it;
  - the page allows only its own script and style (Content-Security-Policy), and tells the browser it never needs location.
- **Places are checked strictly.** A name is at most 40 characters and an address at most 200, with letters, numbers, spaces and simple punctuation only. Anything else is refused with a plain message, before TomTom is called. A name can be saved once, ignoring case. There are at most 50 places.
- **TomTom requests are counted per UTC day**, before each is sent, and stop at 2,000. A failed request still counts, as it does at TomTom.
- **TomTom's text is treated as untrusted.** A matched address is checked for shape and length, control characters are removed, the key is removed in case a response ever quotes the request, and the page shows it as text, never HTML.
- **The log names places, never addresses.** It also never prints an error's own message, only its kind.
- **The page is tested in a real browser without a new dependency.** `npm run test:browser` drives the Edge or Chrome already installed, over its DevTools protocol. I chose this over adding a simulated-browser library.
- **Tests can't touch my real data.** The test setup refuses any write, folder creation or delete in `data/` and in the recordings folder, and any request to pretrip's own port. This applies in the test process and in every Node process a test starts.

**How saved places were verified:**

- 299 offline tests. They run the real app on a real port with a real database, with only TomTom faked. The server and the tests build the app through the same function, so the tests check the real wiring, and one test runs `npm start`'s own entry file in a separate process. Each abuse case from a threat model written before the code has its own test, such as a forged Host, a request from another site, a form post, an oversized body, a hostile TomTom answer, or a key quoted back.
- `npm run test:browser`: 21 checks in headless Edge. It adds, refuses and deletes places through the form, needs a second click to delete, and keeps a saved place after a reload. A matched address containing an HTML tag with a script is shown as plain text and never runs.
- A walk of the page at three widths, in light and dark, found no layout, contrast, keyboard or console problems.
- A live run of the real server with no keys: it served the page, explained why a save couldn't work, and refused a forged Host.
- Deliberate breaks: across four mutation runs, every one of 152 breaks of a protection, in the server, the page or the test guards, made a test fail.
- The tests found one leak before any review: a TomTom answer that quoted the request URL would have shown the key on the page. Fixed by removing the key from all TomTom text.
- Three rounds of independent review, each with a security reviewer and a test reviewer.
  - The security reviewers found nothing in any round. Four hardening suggestions were taken: the form never puts an address in the URL; hidden or control characters can't hide the key from removal; a refused request still carries the security headers; and errors on `/API/` are answered like the API's.
  - The test reviewers found protections that no test proved. Examples: the real daily limit, the 5-second timeout and the clock as the real server sets them up; the server's start-up file; exact Origin matching; unreadable requests; and tests that could have touched real files if the code were broken. Each now has a test, proven by breaking it on purpose.
  - After the third round, I decided against a fourth. The next piece gets its own reviews, which read this code again.

**Dropped:** nothing from the plan.

**Result:** the toolchain and saved places are done. **Next:** the trip check (leave-by with an arrive-by time, and the leave-now view), then weather at both ends and what to wear or bring.

## 2026-12-08 (evening): the trip check

**Asked the agent for:** "Do what you can in that time and try to be at a clean commit point", in a 90-minute block, starting with a flaky start-up test and then the next Must item, the trip check.

**Built:** a Trip check card on the page. Pick where you start and where you're going, and optionally an arrive-by time. Without one, it shows the trip time now, what traffic is adding, the distance and when you'd arrive. With one, it shows "Leave by 3:45 PM", or, if that time has passed, "Leave now" and how late you'd be or how many minutes you'd have to spare.

**Decided:**

- **Two TomTom routes for an arrive-by trip.** One with `arriveAt`, whose departure time minus my buffer is the leave-by time, and one leaving now, for the trip time and traffic right now. The API check showed that for a future trip TomTom's "traffic delay" field is 0 even when traffic adds half an hour, so traffic is worked out as the travel time minus the no-traffic time, from the route leaving now.
- **The buffer is a setting,** `PRETRIP_BUFFER_MINUTES` (0 to 120, default 10). The leave-by time is rounded down to the minute, so leaving at the minute shown is never late.
- **The whole buffer is kept even when TomTom's timing is a little off.** TomTom's arrival for an arrive-by route may land up to 5 minutes from the time asked. If it lands after, the leave-by time moves earlier by as much. If it lands before, nothing changes, since that only adds to the buffer. (Found by the second test review.)
- **An arrive-by time means its next occurrence,** today if it's still ahead, otherwise tomorrow, in the destination's time zone. Every place uses Los Angeles time for now; each place gets its own zone from the weather service with the weather piece. The days clocks change are tested, and results don't depend on the machine's time zone.
- **Routes are kept for 3 minutes,** keyed by the two places' positions and the arrive-by time, so a place deleted and saved again can't get an old route. Two checks at once share one request, a failed request isn't kept, and the cache holds at most 100 routes.
- **One route failing doesn't break the check.** The answer still names the places and the arrive-by time, and a plain note says what's missing and why, for example "Traffic unavailable right now (TomTom: timed out)" or that the daily limit is reached.
- **TomTom's answer is checked before use:** whole seconds up to a week, a sane length, dates with their offset, an arrival not before the departure, and an arrive-by route that really arrives within 5 minutes of the time asked.
- **A trip check must carry an `X-Pretrip: 1` header,** which the page sends. A trip check spends TomTom requests, and another web page can't add that header, so it can't spend them. (Raised by the security review.)
- **The flaky start-up test** waited only for the server's first log line, while the lines after it could arrive a moment later. It now waits for each line it checks.

**How the trip check was verified:**

- `npm run verify`: the type-check and 420 offline tests. The trip tests run the real app on a real port with a made-up TomTom, and cover each abuse case from a threat model written before the code: unknown, repeated or malformed parameters, a request from another site, a check without the header, a hostile or malformed TomTom answer, a key quoted back, and the daily limit. None of these makes a TomTom request.
- `npm run test:browser`: 46 checks in headless Edge, 25 of them new for the trip card, including what the card shows when TomTom fails. It caught one bug before any review: with one saved place, the "To" picker selected that place by itself, and the page then treated it as my choice, so a second place gave a trip from Home to Home. Fixed.
- Deliberate breaks: every one of 91 breaks of a protection (the query checks, the cache's size and order, the response checks and size cap, the buffer and its setting, the time-zone math, the rounding, the header, and the card's notes, headlines and pickers) made a test fail.
- Independent reviews, three rounds:
  - Round 1: the security review found nothing at High or Medium. Its suggestion to require the header was taken. The test review found behaviour no test pinned down: the direction of the arrive-by route, an arrive-by answer that arrives early, rounding of times that aren't whole minutes, and a few smaller gaps.
  - Round 2: the security review again found nothing at High or Medium. The test review found more untested behaviour: the cache keeping its newest routes, a buffer of 0, the buffer setting through `npm start`, the first and last minutes of the day, rounding that must never round up, the size cap on route answers, and the card when a source fails. It also found the buffer issue above.
  - Round 3, of the tests only, since the code had changed only in the leave-by math: the picker after a picked place is deleted, a place name shown as text in the headline, and that `.env.example` lists every setting.
  - Each finding now has a test, proven by breaking the code on purpose.

**Dropped:** nothing from the plan. Frost time on the windshield is built into the leave-by math but stays at 0 until the wear-or-bring rules exist.

**Result:** the trip check is done, and checked with my real places (confirmed 2026-12-12). **Next:** weather at both ends.

## 2026-12-10: weather at both ends

**Asked the agent for:** "Merged and pushed, start the weather piece", the next Must item after the trip check.

**Built:** the Trip check card now has a Weather list: where you start, at the time you leave, and where you're going, at the time you arrive. Each line gives the temperature, the forecast in a few words, the chance of rain and the wind, from the National Weather Service. Each saved place now also has its own time zone, which the weather service gives, so a trip between two zones shows each time in its own place's zone, with the zone named ("4:45 PM MST").

**Decided:**

- **The start's weather is for when you leave,** the leave-by time when there is one and now otherwise; the destination's is for when you arrive: the arrive-by time, or the later arrival if you'd be late, or the arrival if you leave now. When I'd be late and there's no route leaving now, it's the arrive-by time, the nearest time known. The plan said "now" for the start; for a trip planned hours ahead, the weather when I set off is the useful one, and for leaving now the two are the same. The forecast hour is the one that holds that moment.
- **Each place's forecast point is looked up once and kept,** in the database with the place: where its hourly forecast lives, its time zone, and when that was looked up. It is looked up again after 7 days, and if that fails the one kept is still used. Adding these columns is the database's second migration; it changes no saved place, and a migration that fails part way changes nothing.
- **The weather service is told where a place is to 2 decimals only,** about 1 km. Its forecasts come in 2.5 km squares, so the weather is the same, and since its requests carry my contact address, it learns only the neighbourhood, not the house. (Raised by the second security review; my call.)
- **Forecasts are kept for 45 minutes,** at most 100 of them. Places close enough to share a forecast fetch it once, and a failed fetch isn't kept.
- **Times are in each place's own zone.** Leaving is in the start's zone and arriving in the destination's, the arrive-by time means that time at the destination, and each time's day ("Wed, Dec 9") is its own place's day. Until a place's zone is known, its times are in Pacific time and a note says so.
- **The weather service's answer is checked before use.** The forecast address it names is fetched only if it is a National Weather Service hourly forecast, written the standard way, and the database refuses to keep any other. The time zone must be a real US one, checked again when it is read back. Every hour needs sane dates, temperature, rain chance and wind.
- **A lookup is kept only for the place it was made for.** If a place is deleted and another saved under the same number while the weather service is still answering, the answer is not given to the new place. (Raised by the first security review.)
- **The contact in `NWS_USER_AGENT` goes only to the weather service.** It is removed from any forecast text, and a failure note gives only a short reason such as "HTTP 500" or "timed out", never the service's own text.
- **The weather failing never stops the trip check.** The routes and the leave-by time still come back, the Weather list is put away, and a note says what's missing for each end, for example "Weather at Work unavailable right now (NWS: timed out)".
- **Forecast text is shown as plain text,** like every other piece of text from an outside service.
- **The recorded NWS answers are now committed** as test fixtures, after reading them, and a new test scans every fixture for an email address, the User-Agent or anything shaped like a key.
- The route cache and the text cleaning for outside answers are now shared by TomTom and the weather service.

**How the weather was verified:**

- `npm run verify`: the type-check and 516 offline tests. The weather tests run the real app on a real port with a made-up TomTom and a made-up weather service, and cover each abuse case from a threat model written before the code: a forecast address pointing anywhere else, a fake or foreign time zone, hostile or malformed forecasts, the contact sent back in the service's text and errors, oversized and stalled answers, and the service failing or not covering a place.
- `npm run test:browser`: 61 checks in headless Edge, 15 of them new for the weather, including forecast text holding markup, which is shown as text and never becomes part of the page.
- Deliberate breaks: every one of 229 breaks of a protection made a test fail. That counts the trip check's 91 again, since the code they protect moved or changed.
- A walk of the card in a real browser at three widths, light and dark, for six trips including a two-zone trip and every weather failure: no sideways scrolling, no accessibility or contrast failures, and every control reachable by keyboard.
- Independent reviews:
  - Round 1: the security review found nothing at High or Medium; two of its suggestions were taken (US-only zones, and a lookup kept only for its own place). The test review found two gaps, a programming error that could be hidden as "weather unavailable" and the real server's 5-second weather timeout, and seven smaller ones.
  - Round 2: the security review again found nothing at High or Medium, and raised how exactly the weather service is told where a place is. The test review found that a day label could come from the wrong zone near midnight on a two-zone trip without any test noticing, and some smaller edge cases.
  - Round 3, of the tests only, since the security reviews were clean and the code had changed only in the zone check and how exactly a place is sent: a place whose zone isn't known yet next to one whose zone is, each end getting its own place's forecast, the wording when a forecast stops earlier the same day, and that the saved-places list never shows where a place's forecast lives.
  - Each finding now has a test, proven by breaking the code on purpose.
- A live check on 2026-12-12 against the real TomTom and weather service, from a temporary database with sample places, never my saved ones: three trips, one across two time zones with an arrive-by time, all came back with every source working, no notes, the right leave-by times and each time in its own place's zone, in the API and on the page in light and dark. A repeat came from the caches. It used 7 TomTom requests.

**Dropped:** nothing from the plan. Weather alerts stay in the Should list.

**Result:** the weather at both ends is done, checked live with sample places and with my real places (confirmed 2026-12-13). **Next:** what to wear or bring.

## 2026-12-12: what to wear or bring

**Asked the agent for:** to automate the rest of the project as far as it can, running the checks and tests itself, with as little of my time as possible; then the next Must item, what to wear or bring.

**Built:** the Trip check card now has a "Wear or bring" list under the weather, from the plan's rules: a rain jacket or umbrella when the chance of rain is 40% or more at either end, a jacket below 50 degrees F, water above 85 degrees F, a wind warning at 25 mph or more, and frost when it's 32 degrees F or colder where I start when I leave. Frost adds 10 minutes to clear the windshield: the leave-by time is 10 minutes earlier, or, leaving now, the arrival is 10 minutes later, and every time that includes them says so. Each item names the place it's about, such as a jacket for Work when it's 31 degrees F there, and with mild weather the list says there's nothing extra. Every threshold is in one file, `src/wear-rules.ts`.

**Decided:**

- **Frost is judged at the time I'd leave without it.** The 10 minutes move the leave-by time, which would change the hour frost is judged at; judging it first at the time without them settles that, and the weather shown is still for when I really leave. If the 10 minutes push the leave-by time into the past, the answer is to leave now, and the arrival counts them, even if it isn't freezing at this very minute: near the edge of an hour, the earlier answer is the safer one. The trip-if-I-leave-now figures then count them too, so the two arrivals agree. (Raised by the first test review.)
- **Leaving now is judged separately.** With an arrive-by time, the "leaving now would arrive" line counts frost only if it's freezing now, even when the leave-by time later isn't, and the reverse.
- **Only numbers decide,** the temperature, the chance of rain and the wind, never the forecast's words, and nothing from the forecast but those numbers goes into the list. An unknown chance of rain asks for nothing.
- **Each item names one place:** the end where it's wettest, windiest, coldest or hottest, the start on a tie. Rain, wind, cold and heat count at either end; frost only where I start.
- **With no forecast where I start, there's no frost time,** and the list comes from the destination alone. With no weather at either end, there's no list.
- The leave-by details now say "The leave-by time includes your 10 min buffer", where they used to say "Includes your 10 min buffer" right after the drive time, which read as if the drive included it.

**How it was verified:**

- `npm run verify`: the type-check and 561 offline tests, 45 of them new: each rule just below and just above its threshold, which end each item names, and over HTTP every frost case above (the hour edges around the buffer and around TomTom arriving late, frost pushing the leave-by time into the past, already late, no arrive-by time, a failed forecast and one that stops early), that frost costs no extra TomTom request, and that a forecast's words never reach the list.
- `npm run test:browser`: 92 checks in headless Edge, 31 of them new: every item's wording, the frost wording in each time where it belongs and its absence where it doesn't (including freezing now but not later, the reverse, and a buffer other than the 10 frost minutes), the list put away when the weather fails, and a place name shown in the list exactly as typed.
- Deliberate breaks: every one of 70 breaks of a protection made a test fail: 45 at first, then 13, 4 and 8 more for the gaps the test reviews found, each run after the same tests passed on the unbroken code.
- A live check on 2026-12-12 against the real TomTom and weather service, from a temporary database with sample places: a night start where it was 26 degrees F got frost, and a leave-by time 10 minutes earlier than the buffer alone gives; rain, cold and no-frost trips gave the right lists; every source worked and there were no notes.
- A walk of the card in a real browser at three widths, light and dark, for six trips including all five items at once, frost leaving by, now and late, nothing extra, and a start with no forecast: no sideways scrolling, no accessibility or contrast failures, and the keyboard order unchanged.
- Independent reviews:
  - Round 1: the security review found nothing at High or Medium. The test review found that the page's rain, wind and water lines were never shown in a browser test, that the frost wording was checked only where it belongs and never where it must not appear, the edge where frost pushes the leave-by time into the past (decided above), and three smaller gaps.
  - Round 2: the security review again found nothing at High or Medium. The test review found that no test told frost judged after the buffer from frost judged at TomTom's departure, and that the browser never had frost now but not later, or the reverse.
  - Round 3, of the tests only, since the security reviews were clean and only tests had changed: that the frost minutes and the buffer were both 10 in every frost test, so one could stand in for the other unnoticed, and smaller gaps around a missing route and the list being shown when it says there is nothing extra.
  - Each finding now has a test, proven by breaking the code on purpose.

**Dropped:** nothing from the plan.

**Result:** what to wear or bring is done, checked live with sample places and with my real places (confirmed 2026-12-13). **Next:** timeouts, per-source failures, caching and the daily limit (the last Must item).

## 2026-12-12: timeouts, failures, caching and the daily limit

**Asked the agent for:** the last Must item, built and checked end to end like the one before.

**Found already in place:** every outside call gives up after 5 seconds; a source failing leaves the rest of the page, with a note for what's missing; routes are kept for 3 minutes, forecasts for 45, each place's forecast point for 7 days, and each address is looked up once; TomTom requests are counted per UTC day and refused at 2,000. The plan's tests for these were there, apart from the two below.

**Built:**

- `GET /api/status` now also says when the day's TomTom count starts again, and each source's last result: whether its last call answered, when, and if not, a short reason such as "timed out" or "HTTP 503", as the plan's API draft asked.
- The page shows the day's TomTom count at the bottom ("TomTom requests today: 16 of 2,000."), refreshed after each trip check and each save. When the limit is already used up as the page opens, a note says so and when to try again.
- The daily-limit messages said "Try again tomorrow", but the count starts again at midnight UTC, which is 4:00 PM in Los Angeles (5:00 PM in summer). After 4 PM "tomorrow" was wrong, and before it, it was later than needed. They now name the time, in the start's own zone for a trip: "Try again after 4:00 PM", or "4:00 PM (Wed, Dec 9)" when it's tomorrow.
- Tests for two cases in the plan's list that had none: the arrive-by route timing out on its own, and every source failing at once.

**Decided:**

- Each source's last result is kept in memory, not in the database: after a restart it's unknown until the next call.
- The reason is only ever pretrip's own short wording for that source; any other error keeps none of its text.
- The status belongs to no place, so its reset time is in Pacific time, and so is the message when saving a place, which has no zone yet; both name it ("4:00 PM PST"). A trip's message names its zone only when the trip crosses two zones, like every other time on it. (Raised by the first test review.)
- When a trip's two routes end differently, the status gives the one that finished last.
- When the status can't be read after a trip or a save, the count at the bottom keeps what it last said: the trip or the save has already said what went wrong.

**How it was verified:**

- `npm run verify`: the type-check and 591 offline tests, 30 of them new: each source's last result and its fixed reasons (any other wording, or another source's error, keeps none of its text), the status over HTTP calling nothing outside, the reset time on both sides of 4 PM and in another zone, the limit messages with the real 2,000, one route timing out on its own, and every source failing at once.
- `npm run test:browser`: 106 checks in headless Edge, 14 of them new: the count at the bottom and its refresh after a trip, a save and a refused save, the count keeping its last text when the status can't be reached, the limit note as the page opens (one request below the limit, at it, and after 4 PM), and no limit note without a key.
- Deliberate breaks: every one of 53 breaks of a protection made a test fail: 29 at first, then 16 and 8 more for the gaps the test reviews found, each run after the same tests passed on the unbroken code.
- A live check on 2026-12-12 against the real TomTom and weather service, with sample places: the status showed the day's count moving by one for a trip, both sources' last results as working, and, at 6 PM, the count starting again at 4:00 PM the next day.
- A walk in a real browser at three widths, light and dark, with a trip shown and with the limit already reached as the page opens: no sideways scrolling and no accessibility or contrast failures.
- Independent reviews:
  - Round 1: the security review found nothing at High or Medium; one suggestion was taken, keeping each reason to a fixed list of wordings rather than trusting every error's text. The test review found that a trip across two zones gave its reset time without naming the zone (decided above), and smaller gaps: the reset time when saving a place after 4 PM, the page's limit wording on the same day, one request below the limit, and the count when the status can't be read.
  - Round 2: the security review again found nothing at High or Medium, and the test review found nothing at High or Medium; its smaller gaps were closed too (the count after a refused save, and the real limit's comma).
  - Each finding now has a test, proven by breaking the code on purpose.

**Dropped:** nothing from the plan.

**Result:** the Must list is done, and checked with my real places (confirmed 2026-12-13). **Next:** the Should list: TomTom incidents near the route, NWS alerts at both ends, and the OpenAPI spec.

## 2026-12-12: weather alerts at both ends

**Asked the agent for:** the first Should item, NWS weather alerts at both ends, chosen because it uses the same service as the weather and needs no new dependency.

**Built:** the Trip check card now lists any active weather alerts at either end, above the weather, as the plan asked ("with any weather alerts first"): each alert's name as NWS gives it, the places it covers, and when it starts (if it hasn't yet) and ends, such as "Winter Storm Warning at Home and Work, from 10:00 PM until 6:00 AM (Wed, Dec 9)."

**Decided:**

- **One line per event.** The same event at both ends, or an alert and its update at one end, is one line naming every place, the start first. It takes the worst severity, the earliest start and the latest end; if either start or end isn't known, the merged one isn't either.
- **Worst first,** then the soonest to end, and at most 6 lines; any more are counted ("And 2 more alerts.").
- **Only what's in effect or coming.** Alerts that have already ended are left out, and so are tests, exercises, drafts and cancellations. An alert's end is the event's end, or the message's expiry when NWS gives no end.
- **Asked once per point, kept for 5 minutes.** Alerts change faster than forecasts, so they aren't kept for 45 minutes. NWS is told where a place is to 2 decimals, as for the weather, and places that round to the same point share one call. Asking by the place's forecast zone instead would tell NWS less (a zone, not a point), but needed a database change; the same precision as the weather, more often, is enough. (Raised by both security reviews; my call.)
- **Only the name, severity and times are read.** The rest of an alert (its headline, description, instructions and areas) is never kept, the name is cleaned like any outside text and shown as text, and no alert text is ever logged or stored.
- **Alerts failing never stop the trip check.** A note says which end's alerts are missing. When the weather and the alerts at a place fail the same way (NWS down), one note says both ("Weather and alerts at Home unavailable right now"), so an outage isn't four notes long, and it keeps the weather note's place, the start first. With no `NWS_USER_AGENT`, the one weather note covers alerts too, and for a place NWS doesn't cover, the weather's note says so and no alerts note is added. (Raised by the first two test reviews.)
- **An unexpected error can't stop the server.** The alerts are asked before the trip waits for the places' time zones; until they're awaited they count as handled, so a failure in that gap still reaches the error handler instead of ending the process. (Raised by the first security review.)
- A recorded NWS answer with three real alerts is committed as a test fixture, with NWS's own sender address removed.

**How it was verified:**

- `npm run verify`: the type-check and 654 offline tests, 63 of them new: the client on a recorded NWS answer and every kind of bad answer, which alerts count, merging in both orders and both directions, the 5-minute keeping and the shared point, the times in each place's zone, every failure and its notes, that an unexpected error can't stop the server, and that the alerts are asked before the point lookups.
- `npm run test:browser`: 113 checks in headless Edge, 7 of them new: the list above the weather, worst first, an alert name holding markup shown as text, an alert with no start or end, six listed and the rest counted, and the list cleared and put away when NWS can't give alerts, with the trip still shown.
- Deliberate breaks: every one of 75 breaks of a protection made a test fail: 38 at first, then 16, 13 and 8 more for the gaps the test reviews found, each run after the same tests passed on the unbroken code.
- A live check on 2026-12-12 against the real weather service, with sample places: a real Winter Weather Advisory came through for a mountain pass, from 10:00 PM until 7:00 PM the next day, with no notes; places with none showed none.
- A walk in a real browser at three widths, light and dark, with two alerts (one with a long name) on the card: no sideways scrolling and no accessibility or contrast failures.
- Independent reviews:
  - Round 1: the security review found nothing at High or Medium; its suggestion to keep an early failure from stopping the server was taken, and its question about how NWS is asked is decided above. The test review found that the page was never shown a trip whose alerts had failed (High), and gaps in the merge rules, two-zone times and the list being cleared.
  - Round 2: the security review again found nothing at High or Medium. The test review found that a status test had gone quiet once alerts joined the NWS calls (Medium), and smaller gaps: the order of the calls, an alert starting exactly now, a place NWS doesn't cover, and the schema's limits.
  - Round 3, of the tests only, since the security reviews were clean: that two places a little apart could have shared one point's alerts without a test noticing, and that a place NWS doesn't cover had been tested only as the destination (both Medium), and that alerts kept for 5 minutes were never checked for what they gave back.
  - Each finding now has a test, proven by breaking the code on purpose.

**Dropped:** nothing from the plan.

**Result:** weather alerts at both ends are done and checked live with sample places. **Next:** TomTom incidents near the route.

## 2026-12-12 to 12-13: incidents along the route

**Asked the agent for:** the last Should item, TomTom incidents near the route, built overnight while I slept, with the agent deciding on its own from how we had worked, keeping a log of every command it ran, and asking nothing. Before I slept I settled three things: which incidents count, how much of a long trip is checked, and up to five review rounds.

**Built:** the Trip check card now has an "On the way" list under the wear-or-bring list: the crashes, closures, roadworks and jams along the route, worst first, such as "Road closed: Bridge closed, Test Way to Demo Ave." or "Traffic jam: Backed up traffic, Example Ave to Sample St, adding about 4 min." With none along the route it says so.

**Decided:**

- **Along the route, not near it.** The plan said "within about 500 m". A live look at a 35-mile route found 42 incidents within 500 m, mostly jams on cross streets and closures on the other side of the freeway, and about 2 that actually ran along the route. So an incident counts only when at least half its length lies within 25 m of the route's line, measured along its length. That leaves out cross streets that only touch the route, parallel streets, and the other carriageway of a divided highway where it runs more than 25 m away (my call). It also counts when at least 500 m of it lies along the route, so a long jam the route joins for its last few miles still shows (the agent's call overnight, after the test review pointed out that 3 km of a 10 km jam would have been left out; I kept it on 2026-12-13).
- **From the route leaving now.** That route now comes with its line, so incidents cost no extra route request; an arrive-by route has no line, and the incidents shown are along the route leaving now.
- **A long trip is checked in at most 4 boxes,** each under TomTom's area limit, and the card says how far along it was checked ("Incidents are checked along the first 430 miles of the trip only."). Checking ahead as I drive was considered and dropped: it would need to know where I am, which pretrip never does (my call).
- **The worst first:** closures (a road closed, or a delay TomTom gives as indefinite), then the heaviest delays by TomTom's measure, then the longest delays, then the longest, at most 5 listed and the rest counted.
- **A fixed amount of work per trip check.** Judging which incidents run along the route is capped, so even a huge or malformed answer from TomTom is judged in about half a second, and the route's line is indexed in pieces of at most 200 m (raised by the first security review). If TomTom ever gives more than that work can judge, the card says some incidents may be missing, and never says there are none (raised by the second test review).
- **Kept for 3 minutes per box,** like routes; each box is one TomTom request, counted against the daily limit like every other.
- **One box failing fails them all,** with a note, so a list is never partial without saying so. Incidents failing never stop the trip check.
- **TomTom's words are shown as text,** cleaned like any outside text (the key removed), and never logged or stored. The test fixture is written by hand in TomTom's shape; TomTom's own answers are not republished.
- **A long route's line is kept only as far as the boxes can reach** (its first 20,000 points, about 1,200 km), and the route answer leaving now may now be up to 8 MiB, enough for a cross-country line.

**How it was verified:**

- `npm run verify`: the type-check and 762 offline tests, 108 of them new. They cover:
  - which incidents run along the route: on either side, at the 25 m line, at exactly half, the 500 m rule, a long line crossing the route, and routes running east or in one long stretch;
  - the boxes: the margin, the area cap, the overlap at a point, the 4-box cut and the distance checked, to the metre;
  - the client, on hand-written answers and every kind of bad one;
  - the trip check's list, its order and its notes, and every way it can fail;
  - the 3-minute keeping per box, by every edge of the box, and its cap;
  - the fixed amount of work, on huge and on ordinary answers.
- `npm run test:browser`: 122 checks in headless Edge, 9 of them new. They cover the "On the way" list with a closure first, TomTom's words shown as text, words that only repeat the kind left out, one street or none, five listed and the rest counted, and the list cleared and put away when a trip has no line.
- Deliberate breaks: every one of 127 breaks of a protection, in five rounds on a copy, made a test fail. The few that first got through got a test and were broken again until one did.
- Live checks against the real TomTom, with sample places:
  - On 2026-12-12: roadworks on the freeway between two cities, each direction on its own side of the road; and snow and ice on a mountain pass on a long trip, with the note about how far it was checked.
  - On 2026-12-13, with the final code: a lane closure on the freeway (its words, which only repeat its kind, left out on the page); and 23 incidents along a snowy interstate on a long trip, 5 listed and 18 counted, with the note. On a rural interstate whose two carriageways run close together, some of those went the other way; incidents are matched by where they lie, not which way they run.
- A walk in a real browser at three widths, light and dark, with six incidents on the card, one with long street names: no sideways scrolling, and no accessibility or contrast failures.
- Independent reviews:
  - Round 1:
    - Security: nothing at High or Medium. It noted that a huge answer could hold the server up, which led to the fixed amount of work above.
    - Tests: incidents from any box but the first were never checked (High). Also gaps in the boxes' overlap, the cells beside the route, the distance checked and the size cap.
  - Round 2:
    - Security: nothing at High or Medium again.
    - Tests: four Mediums. What each box is kept under and how many are kept; a bug in the incidents passed off as TomTom failing; and a list cut short by the work cap that would have said "no incidents".
  - Round 3, of the tests only: two Mediums. A box kept under its latitudes alone; and the browser test's clean-up ending a process by a number that another program could have been given.
  - Round 4, of the tests only: nothing at High or Medium. Its smaller gaps got tests too.
  - Each finding now has a test, proven by breaking the code on purpose.

**Dropped:** nothing from the plan.

**Result:** incidents along the route are done, checked live with sample places and with my real places (confirmed 2026-12-13). **Next:** the OpenAPI spec, the last Should item, which needs a new dependency.
