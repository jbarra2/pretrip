# pretrip
Check before you drive: when to leave, weather at both ends, what to bring, and what's on the road

Runs on your own machine with your own free API keys. It never tracks your location: it only knows the places you type in and save.

**Status:** early. The plan and progress are in [LOG.md](LOG.md).

## Setup

Needs Node 24.

1. Copy `.env.example` to `.env` and fill it in: a free TomTom API key, and a User-Agent for the National Weather Service such as `pretrip (you@example.com)`.
2. Turn on the repo's git hooks: `git config core.hooksPath .githooks`
3. Check that both APIs answer: `npm run check:apis`
