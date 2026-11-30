---
paths:
  - "test/**"
---

## Rules learned the hard way

The rules for this area of the code (AGENTS.md lists every rules file and the paths it covers).

### Tests
- Browser suites use the harness in `test/e2e/lib/` (`e2e-harness.test.ts`); weigh a new one in `SECONDS`, and its
  first line says what it tests (`// covers:`, read by `--changed`; `test/lib/affected.ts`).
- Wait for a state (`until`, `settle`, `waitForFunction`), never a time; API tests start their app with `startApp()`.
- A check that a frame was shown counts `presentedFrames`: rVFC reports one frame per rendering step, and a busy main
  thread misses frames that were on screen (`startOf` in `test/e2e/range.mjs`).
- Until `/api/auth/status` answers, a screen's loading state can show fetched data (cards, the bell's count) but nothing
  role-gated, and the real page then replaces it: act after `signedIn(page)` (`test/e2e/lib/browser.mjs`).
- A loading state in the real layout shows the screen's title too: wait for the loaded screen's testid (`consent`),
  never its words. After a navigation, a click waits for the View Transition to end (`document.activeViewTransition`):
  until then it lands on the snapshot.
- A click into something that slides in (the phone's drawer) waits until it is in place: no animation pending or
  running, its edge where it rests (`archive.mjs`, `inbox.mjs`). Until the compositor has started the slide, Chrome holds
  its first keyframe, off the window, even under reduced motion's 1 ms; a row found by `waitForSelector` is then outside
  it, and CI's click threw "Node is either not clickable". Force it by pausing the element's animations as it mounts.
- What shows first is not yet the answer: an optimistic switch turns before the server has it (read the API after its
  toast), a line built from two requests shows one before the other (wait for the whole line), a dialog is scaled while
  it comes in (measure a box once it holds still two frames with no animation of its own; `options.mjs`).
- Imports go above a unit file's first test once it has a top-level `after()` (`startApp()` too): Node 22 runs the
  hook while a later top-level await is pending (`test-files.test.ts`).
- A temp dir comes from `tmpdir()` (in the process's run root, removed when it exits however it exits), never a
  `mkdtemp` in `os.tmpdir()`; a server or browser a test starts ends with it: spawned `detached` and `ownChild`, a
  server with `WITH_PARENT`, Chrome over a pipe (test/lib/tmp.ts). Beside the root and over a socket, one Mac held
  97,000 test dirs (54 GB), 3,900 Chrome profiles (24 GB) and test servers running for days (`tmp.test.ts`). The root
  goes after every other `exit` listener (lib/shares.ts writes its stats then) and after its servers have stopped: a
  server watched only by `WITH_PARENT` still wrote its store as a Ctrl-C'd test removed it.
- Tests never run the real `claude` CLI or send mail: the harness's stand-in and the outbox transport.
- Review a screen with real-shaped data (`test/e2e/lib/insightsStore.ts`) at 390–1920, both themes.
- A double tap goes through CDP's `Input.dispatchTouchEvent` with each touch's `timestamp`: sent one by one, a loaded
  machine delivers them apart, and the page's `timeStamp`s follow the stamps (`mobile.mjs`).
- A row that must fit a phone is also checked with letters a little wider (`letter-spacing: 0.04em`): Linux sets them
  wider than a Mac, and CI's 390 px overflowed by 6 px where the Mac's fit (`record.mjs`, `zoom.mjs`).
- A `setViewport` that turns `isMobile` or `hasTouch` on or off reloads the page (puppeteer does): wait for the screen
  again before the next click. On a Mac puppeteer's first query after the load came later than the drafts did; on CI's
  Linux runner (or `LAMPO_E2E_CPU=2`) it came first (`record.mjs`, back from the phone widths).
- After a seek, wait for the picture (`closestFrame` in an `until`), not for a new rVFC: a paused video presents
  nothing new once the seek's frame is up, so a callback asked for after it never comes (`player.mjs`).
- A key gone from a mock bucket is not its removal ended: the remover drops the working copy once the bucket has
  answered. Read working copies after `store.removalsSettled()`, never right after the bucket looks empty
  (`playback-copies-deleted.test.ts`; mockBunny's `deleteAnswerDelayMs` widens that gap).
- Something left "waiting" a timer should have woken, about 1 run in 100: look for a `Date.now()` check of the timer's
  deadline (Node fires timers up to 1 ms before Date.now() gets there). Force it by setting `Date.now` back once the
  timer is set (after a `setImmediate`, the microtasks that set it have run) and restore it in `finally`
  (`files-upload-store.test.ts`).
- A negative substring check ("B's answer never says X") uses a probe that can't occur in a token: a space or a letter
  outside ASCII (`'Mia Kovač'`), never a short ASCII name. Links, ids and hashes are base64url or hex, and "Mia" turned
  up inside a random video id about once in 7,000 runs (`shares.test.ts`). Check the parsed fields too, and that the
  probe arrived whole where it belongs.
- Times in the store are to the second (`isoLocal`): two writes in a row land in one second or two, and a list sorted
  newest first swaps them. Never assume which of two such items comes next; open the one the check is about
  (`inbox.mjs` "Still wrong").
- A price that keeps both intervals in the page (the plans' roll) is read with `innerText`: the one rolled away is `visibility: hidden`, still in `textContent` (billing.mjs `seen`).
- A click on something near the window's foot can land on the toasts stacked there (puppeteer clicks the point, not the element): bring it to the middle and wait until `elementFromPoint` is inside it (`playbook.mjs`, the skill's row after three saves).
- What a stand-in proxy holds is one test's: a request held paused never reads its sender's close (`gone` stays false),
  so once its sender has exited it is dropped, never let go to the server; and a wait for "an answer came" counts only
  requests that came in while this test listens. Let go late, a stopped upload's 404 was taken for the next render's
  answer, whose SIGINT then hit `lampo` while Node was still starting (`render-stop.test.ts`, half the runs under load).
- A file two processes share (the stand-in billing module's state, a store file a suite edits under its running server)
  is written with a rename (`writeJsonAtomic`, `test/e2e/lib/sharedJson.ts`), and its reader never turns a parse error
  into a default (`readJson`: only a missing file is). A plain write empties the file first: CI's conversion suite read
  half of it, a tight loop tore 1 read in 6, and the module had read a torn file as "Free for everyone".
- How far playback went is the frame the picture presented (rVFC `mediaTime`; `watchPresented` in `guest-compare.mjs`),
  never `currentTime`: under load currentTime runs frames ahead of the picture, and a pause keeps the frame on screen
  (CI paused on f90 with currentTime past f92). After a pause, wait until every picture presents the transport's frame;
  one that stays off is a product bug (B kept a frame of its own: `usePlayback.ts`), never a margin to widen.
- Whether an object URL still names its bytes is asked with a `<video>` (`onloadedmetadata` / `onerror`), never
  `fetch(blob:)`: the page's `connect-src` refuses that fetch, which reads as "revoked" and logs a CSP error
  (`light-copies.mjs`). A label that changes once the player rests (the original's frame after 350 ms) is read while
  the video plays, or waited for by its `data-shows`; its first words after a pause are either.
- A check that leaves something on its way out (an agent's line once its run ends, a toast, a card after a Send) waits
  until it is gone before it ends, and holds what ends it (`bin/hold` for the stand-in agent) so that it goes when the
  check says: the next check's first press was aimed while the line was leaving and landed 71 px lower, once on CI in
  some dozen runs (`drafts.mjs`, "Send and start" before "the drafts fit").
- Whether a wrong frame was on screen is asked by drawing the picture's box at the element's own events (`seeking`
  right after a load's metadata), never by frame callbacks alone: they report one frame per paint of the page, and a
  new source's first frame comes and goes between two (`light-copies.mjs` `watchLoads`: frame 0 was up at `seeking`
  and no callback reported it). What a person sees is the kept picture where one lies over the video, nothing where
  the video is hidden, else the video.
- A click that did nothing visible may have landed where its target was a moment before: check what came in between
  puppeteer's measuring and its press (the agent's line from the live stream moved the composer's Send 71 px), and force
  it by holding that request and comparing the target's box before and after (`drafts.mjs`). `{ hidden: true }` is not
  gone: the drafts' area closed to no height still holds the list's grid gap until it is taken off.
- A video's events reach the page later than its picture: on a busy page a seek is done and its frame painted (and
  reported to a frame callback) before `seeking` or `seeked` is heard, and an event the source before still owed can
  come after a watch began. A check of what is up at each event asks for the right picture and never an empty box, not
  for which layer shows it at which event (`light-copies.mjs`: the kept picture was gone at `loadeddata`, the copy's
  own frame up, 1 full run in 8 at CPU 4×).
