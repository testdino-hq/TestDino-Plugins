# @testdino/recorder

A browser that an agent drives and that records everything needed to reproduce a bug. Evidence is saved in `.testdino/recordings/` and, when `TESTDINO_PAT` and `TESTDINO_PROJECT_ID` are set, sent to a TestDino session while the steps run.

Needs Node 18+ and `@playwright/test` in the project it is run from.

```bash
testdino-recorder start --title "A coupon works only once" --url http://localhost:3000/cart
testdino-recorder step <recording> "Apply SAVE10" < step.js
testdino-recorder mark-bug <recording> "The total drops twice" --expected "Total $9" --actual "Total $8" --severity high
testdino-recorder unpin-bug <recording> 1   # pinned by mistake
testdino-recorder finish <recording> --status failed --expected "Total $9" --actual "Total $8"
testdino-recorder context <recording>
```

Inside the TestDino plugin the same commands run as `skills/bugbash/scripts/record.mjs`.

## What a recording holds

| File | Content |
| --- | --- |
| `video.webm`, `step-N.png`, `bug-N.png` | The screen: whole run, after each step, and at each marked bug |
| `trace.zip` | Playwright trace of the whole recording. Kept on the machine when the app was signed in |
| `api.json`, `console.json` | Every request with headers, timing and bodies of API calls, and the console |
| `claude.json` | What the agent said and ran while the recording was open |
| `context.json` | Steps with their code, every click, input and navigation in order, marked bugs, app state, build, browser, Sentry links and a fingerprint |

## App state

Storage keys and cookie names are recorded, never their values. An app can expose more by setting `window.__TESTDINO_STATE__` to an object or a function (it may be async) that returns JSON: feature flags, the cart, the signed-in role. It is redacted like everything else.

## Build under test

Read from CI variables (`GITHUB_SHA` and similar), else from the git checkout in the working folder. Override with `TESTDINO_COMMIT`, `TESTDINO_BRANCH`, `TESTDINO_BUILD` and `TESTDINO_ENVIRONMENT`. A `<meta name="version">` tag on the page is recorded as the app's own version.

## Sentry

Nothing is added to the app's requests. The recorder reads the `sentry-trace` ids the app already sends on its API calls and the error events it reports, also when they go through a tunnel on the app's own domain.

## Fingerprint

The screen, the API calls that failed and the errors thrown, with ids removed, hashed to 12 characters. The same bug found twice gets the same id. `weak: true` means nothing failed technically (wrong data behind a 200), so the id alone must not be used to merge two reports. `cause` leaves the screen out, so one broken script or endpoint seen on several pages can be grouped.

## Left open

A recording with no command for 15 minutes (`--idle <minutes>`) finishes itself as `blocked` and keeps its evidence. `testdino-recorder open` lists the recordings still running in the folder.

## Tests

```bash
npm test
```
