# Load-test findings

What the workload tests revealed about the Chat-App backend, run by run.
How the tests work and how to run them: [README.md](README.md).

## Test environment

| | |
|---|---|
| Backend | Production image (`node dist/main`), Node 24, **1 CPU / 1 GB**. Since 2026-12-20 pinned to one real core |
| Database | Postgres 16, 1 CPU / 1 GB, app pool = 10 connections (pg default). Since 2026-12-20 pinned to one real core |
| Dataset | 500 users, 1 server, 5 channels, 200k messages (`seed/seed.sql`) |
| Load generator | k6 on the same machine. Old PC: v1.8.2. New PC: v2.4.0, on its own cores ([details](#new-pc-2026-12-20)) |
| Rate limiter | Lifted via `THROTTLE_LIMIT` / `AUTH_THROTTLE_LIMIT` (all VUs share one IP) |

## Starting SLOs

| Metric | Target |
|---|---|
| Error rate | < 1% |
| p95 / p99 latency, **each endpoint** | < 300 ms / < 800 ms |
| p95 login (bcrypt) | < 1000 ms |

## Summary

_Filled in as the tests are run._

| Test | testid | Result | Key number |
|---|---|---|---|
| Smoke | `smoke-20261025-234747` | ✅ Pass, 0 errors | Older-page history read: p95 **250 ms with 1 VU** (full table scan) |
| Load #1 | `load-20261026-005108` | ❌ older page p95 395 ms. ⚠ Not valid as the baseline (20-identity bug) | 35 req/s, 21% backend CPU, tails 5–35× the idle values |
| Load #2 (old PC baseline) | `load-20261026-011311` | ❌ older page p95 405 ms, everything else passes | 50 sessions/min = 61 req/s. Backend 22% / Postgres 27% CPU |
| Load #3 (new PC, CPU quota) | `load-20261220-103452` | ✅ Pass. ⚠ CPU limit was a quota, not a core | Older page p95 148 ms |
| Load #4 (one real core each) | `load-20261220-111759` | ✅ Pass | Older page p95 213 ms: the honest 1-core number |
| Load #5 (WebSocket) | `load-20261220-113326` | ✅ Pass, 1,725/1,725 messages delivered | Round trip p95 35 ms. Backend 12% / Postgres 15% CPU |
| Stress | `stress-20261220-114721` | Holds at 200/min except the older page, can't keep up past ~300–350 | 0 errors, but p95 reaches ~20 s |
| Load #6 (message index) | `load-20261220-132112` | ✅ Pass | Latest page p95 89 → 22 ms, Postgres CPU −61% |
| Stress #2 (message index) | `stress-20261220-133458` | p95 targets met at 200/min, can't keep up at 400 | Backend at 1.00 core; 2.9% of requests fail at 500/min |
| **Load #7 (baseline, older page fixed)** | `load-20261220-141041` | ✅ Pass | Older page p95 159 → 5 ms, backend CPU −57% |
| Stress #3 (older page fixed) | `stress-20261220-142421` | ✅ **All SLOs met up to 500/min**, 0 errors | Backend at 0.77 core; the limit is above 500 |
| **Stress #4 (500–800)** | `stress-20261220-145124` | **Limit: ~560 sessions/min** (~760 req/s). 500 meets the SLOs, 600 doesn't | Backend at 1.00 core, Postgres at 0.18 |
| Spike (before both fixes) | `spike-20261220-120940` | ✅ Pass: survives 50 → 500/min | Normal again after ~1.5 min, nothing lost |
| Soak | | | |

---

## Phase 1: what the frontend actually requests (2026-10-25)

Captured in the browser's Network tab on the dev stack (`:3000` → `:4000`): log in, land on
`/home`, get redirected to the first server, open `#general`, send a message. **25 requests.**

| Request | Count | Served by |
|---|---|---|
| `POST /api/auth/login` | 1 + 1 preflight | backend |
| `GET /api/auth/me` (session check in `app/(main)/layout.tsx`) | 2 + 1 preflight | backend |
| `GET /api/friendships` (`FriendsProvider`, only mounted under `/home`) | 2 + 2 preflights | backend |
| `GET /api/servers` (`ServersProvider`) | 2 + 2 preflights | backend |
| `GET /api/messages/channel/:id` (`useMessages`) | 2 + 2 preflights | backend |
| `GET /api/users/:id/avatar` | 3, all 404 | backend |
| socket.io WebSocket | 1 | backend |
| Next.js RSC payloads (`?_rsc=`) for `/home`, the server page, the channel page | 4 | Next.js |
| **Total** | **25** | 20 backend HTTP + 1 WebSocket + 4 Next.js |

**Opening one channel** (click server → messages visible) costs **1 API call** in a production
build, `GET /api/messages/channel/:id`, plus **one avatar request per distinct author on screen**.
No `GET /api/servers/:id/channels`: the channel list arrives embedded in `GET /api/servers`.

### Why the numbers look like this

1. **Every call shows up twice: React Strict Mode (dev only).** Next.js dev runs each effect twice.
   Proof: `CurrentUserProvider` receives `initialUser` and never fetches, so the layout's effect is
   the only caller of `/api/auth/me`, and it still fired twice. A production build fires each once:
   login → app = **5 API calls** (login, me, friendships, servers, messages) plus avatars.
2. **Preflights (`OPTIONS`).** `:3000` and `:4000` are different origins and the requests carry
   `Authorization`, so the browser asks permission before each one. `enableCors` sets no `maxAge`,
   so Chrome keeps the answer only 5 s, which means close to one OPTIONS per API call. They're cheap
   (answered by the CORS middleware, no guard, no DB), and k6 never sends them because it isn't a
   browser. Phase 8 candidate: `maxAge: 600`.
3. **Avatars are the hidden cost.** `ChatMessages` renders
   `<img src="/api/users/:authorId/avatar">` for each message. Each one is a `findUnique` on `User`,
   then a 404 (no `avatarUrl`) or a redirect to Cloudinary. Your dev channel only had 2 authors. In
   the seeded channels, 50 consecutive messages have **50 distinct authors** (author =
   `(g·7919) mod 500`, which moves by 95 per message within a channel and repeats after 100), and
   none have an avatar. So opening a seeded channel = **1 history call + ~51 avatar calls**. The
   avatars outnumber everything else.
4. **No pagination in the UI.** `useMessages` calls the history endpoint without `limit` or
   `cursor` (server default 50) and never loads older pages. Scrolling up made no requests.
5. **The message you sent isn't in the list.** It went as a socket.io frame inside the WebSocket
   (the `socket.io/?token=…` row, Messages tab), not as `POST /api/messages`. → Phase 7.
6. **Friendships only load under `/home`.** `FriendsProvider` lives in `home/layout.tsx`. It ran
   because login lands on `/home` before redirecting to the first server.

### k6 Studio recording confirms it

The same flow recorded in k6 Studio gave **12 requests** = the 20 backend calls above minus the
8 preflights (the recorder never sees `OPTIONS`). The second `/api/auth/me` came back **304**:
the browser sent the ETag from the first response and nothing had changed.

### Decided for the Phase 2 journey (2026-10-25)

| Planned step | What the frontend does | Decision |
|---|---|---|
| `GET /api/servers` | ✓, once at app load | keep, once per session |
| `GET /api/servers/:id/channels` | never calls it: channels come embedded in `GET /api/servers`, and changes arrive over WebSocket | **dropped** |
| `GET /api/messages/channel/:id?limit=50` | ✓ (no query string, default 50) | keep, without the query string |
| 30%: older page via `nextCursor` | never (see below) | **kept** as a model of planned behavior, own `name` tag, ratio set by `PAGINATION_RATIO` |
| `POST /api/messages` | sends over WebSocket instead | keep as a stand-in for the DB write until Phase 7 |
| — | `GET /api/auth/me` on every app load | **added** |
| — | `GET /api/friendships`, because login lands on `/home` | **added** |
| — | `GET /api/users/:id/avatar` × distinct authors | **added**, in parallel with `http.batch()`. 404 counts as expected. |

One iteration = **one session**: load the app once, then visit 3 channels. Switching channels
never re-fetches `/api/servers`, so reloading the app every iteration would over-weight the
heaviest read.

### App findings (to fix later, not during load testing)

- **The frontend can't load older messages.** `useMessages` never sends a `cursor`, so users
  only ever see the last 50 messages of a channel, even though the API supports pagination.
- **Avatars ignore data the frontend already has.** Every message includes `author.avatarUrl`
  (`messages.service.ts:72-74`), but `ChatMessages.tsx` requests `/api/users/:id/avatar` for
  each author anyway, and gets a 404 for "no avatar yet", which is a normal case. Rendering
  `avatarUrl` (or a fallback when it's null) would remove ~50 backend requests per channel
  open. Candidate for Phase 8, measured against the baseline.

---

## Run log

Copy this block for each run.

### Smoke — `smoke-20261025-234747`

- **Commit:** `9ebe570` + the uncommitted Phase 2 files (`lib/`, `scenarios/`, `tests/smoke.js`)
- **Config:** `chat`: `constant-vus`, 1 VU, 1 min (`CHANNEL_VISITS=3`, `PAGINATION_RATIO=0.3`).
  `login`: 1 login every 10 s. Fresh seed. The dev stack was running on the same machine, which
  doesn't matter for a correctness check.
- **Hypothesis:** the script is correct, so every request succeeds and every check passes.
- **Result:** ✅ confirmed (same result as the first run, `smoke-20261025-234526`). 698 requests,
  0 failed, 724/724 checks.

  | Endpoint | avg | p95 |
  |---|---|---|
  | `GET /api/messages/channel/:id (older page)` | 220 ms | **250 ms** |
  | `GET /api/messages/channel/:id` | 27 ms | 29 ms |
  | `GET /api/servers` | 16 ms | 22 ms |
  | `GET /api/friendships` | 5 ms | 5 ms |
  | `POST /api/messages` | 5 ms | 7 ms |
  | `GET /api/users/:id/avatar` | 4 ms | 5 ms |
  | `GET /api/auth/me` | 2 ms | 2 ms |
  | `POST /api/auth/login` | 60 ms | 71 ms |

- **Server side:** `pg_stat_statements`: the older-page query averages ~136 ms in Postgres alone.
  `EXPLAIN` shows a **parallel sequential scan of all 200k messages** for both pages: `Message`
  has no index except the primary key. The latest page uses a cheap top-N sort. The older page
  adds Prisma's cursor subquery (`createdAt <= (SELECT createdAt … WHERE id = cursor)`) and costs
  4–8× more.
- **Conclusion:**
  1. The script works. Phase 3 can start.
  2. The missing `(channelId, createdAt)` index (Phase 8 candidate #1) already shows up with
     **one user**. Under load, every history read competes for Postgres's single CPU.
  3. **An aggregate percentile hides a slow endpoint.** `http_req_duration{kind:api}` p95 was
     14 ms because ~90% of requests are fast avatar 404s. The older page is ~2% of requests, so it
     barely moves the aggregate. → **Thresholds are now per endpoint** (decided 2026-10-26).
     Smoke reran with them: `smoke-20261026-004045`, pass, 0 errors.
  4. **Numbers for Phase 3 (Little's law):** one session takes **~15 s** (`iteration_duration
     {scenario:chat}`) and sends **~138 requests**, so the old "10 iterations/s" target would mean
     ~1,400 req/s and ~150 busy VUs. The traffic hypothesis has to be redone with these numbers.

### Load (baseline) — hypothesis, written before the run

- **Traffic (decided 2026-10-26):** a busy evening. 100 of the 500 members online, each doing a
  session about every 2 min → **50 sessions/min ≈ 115 req/s**, ~14 VUs busy, plus 3 logins/min.
  Rough capacity from the smoke numbers is ~200 sessions/min, so this is ~25% of it.
- **Expected:**
  1. Every endpoint meets its SLO **except the older page**. It already sat at p95 285 ms with
     no load, and every history read is a full scan competing for Postgres's single CPU. Expect
     it to cross 300 ms, so the test fails on that one threshold.
  2. Backend CPU ~15–25% of its core, Postgres CPU ~20–30%. Active DB connections well below 10.
  3. `dropped_iterations` = 0, error rate 0, memory flat.

### Load #1 — `load-20261026-005108` (not valid as the baseline)

- **Commit:** `b4c6b20` + `tests/load.js`
- **Config:** `chat`: `ramping-arrival-rate` 0→50 sessions/min over 2 min, hold 10 min, ramp down
  1 min. `login`: 3/min. 100 tokens from setup. Fresh seed, dev stack stopped.
- **Result:** ❌ 1 threshold failed: the older page, p95 **395 ms**. 28,008 requests, 0 failed,
  0 dropped iterations. 574 sessions (50/min, as configured). Busy VUs peaked at 16 (Little's
  law predicted 14). One session took 16.3 s on average.

  | Endpoint | p95 idle (smoke) | p95 under load | median under load |
  |---|---|---|---|
  | `GET /api/messages/channel/:id (older page)` | 250 ms | **395 ms** ✗ | 203 ms |
  | `GET /api/messages/channel/:id` | 29 ms | 158 ms | 26 ms |
  | `POST /api/messages` | 7 ms | 124 ms | 5 ms |
  | `GET /api/auth/me` | 2 ms | 71 ms | 2 ms |
  | `GET /api/servers` | 22 ms | 61 ms | 12 ms |
  | `GET /api/users/:id/avatar` | 5 ms | 27 ms | 3 ms |
  | `GET /api/friendships` | 5 ms | 9 ms | 3 ms |
  | `POST /api/auth/login` | 71 ms | 203 ms | 58 ms |

- **Server side (10-min hold):** backend CPU 0.21 core on average (max 0.25), Postgres 0.26 (max
  0.30). Despite that, the backend was **CPU-throttled in ~12% of its 100 ms periods** and
  Postgres in ~7%. Active DB connections peaked at 3 (sampled every 15 s). Backend memory went
  from 207 to 255 MB.
- **Conclusion:**
  1. Expected results 1–3 held: only the older page fails, CPU landed in the predicted range, and
     there were no errors or dropped iterations. Memory wasn't flat (+50 MB): warm-up or a leak,
     which the soak test will tell apart.
  2. **The request volume was wrong: 35 req/s, not 115.** The rate of sessions was right, but each
     session sent ~49 requests instead of ~140, because avatars fell from ~120 to ~39 per
     session. Two reasons:
     - **The test changes the data it reads.** 1,722 posted messages (~340 per channel) pushed the
       seed messages out of the latest pages. That part is realistic: in a busy server, recent
       messages come from the users who are active.
     - **A script bug: only 20 users ever posted.** Sessions picked their user by VU number, and the
       arrival-rate executor only needed ~20 VUs. **In an open model, a VU is a worker, not a
       person.** Fixed: each session now picks a random one of the 100 online users.
  3. **Medians barely moved, but tails grew 5–35×, at only ~21% average CPU.** The likely cause is
     throttling. A CPU limit is enforced per 100 ms period. Bursts (6 parallel avatar requests per
     session, several sessions overlapping) use up the quota early in a period, and every other
     request waits for the next one. A one-minute CPU average can't show saturation that lasts
     milliseconds. Postgres adds its own bursts: each full-scan query runs as 3 processes (leader
     + 2 parallel workers) sharing one CPU's quota.
  4. Not valid as the baseline because of the 20-identity bug. Rerun with the fix.
  5. **Updated capacity estimate for the stress test:** ~250 ms of backend CPU and ~310 ms of
     Postgres CPU per session. So **Postgres should saturate first, at ~190 sessions/min**.

### Load #2 — hypothesis, written before the run

Same config, with the fix (each session picks a random one of the 100 online users).

1. Requests per session land between run #1 (~49) and smoke (~140). With 100 identities posting,
   the latest pages have more distinct authors, so more avatar requests: roughly 60–80 per
   session, ~50–65 req/s.
2. The older page still fails its threshold (it doesn't depend on avatars). Everything else
   passes.
3. CPU a bit above run #1 on the backend (more avatars), about the same on Postgres (same number
   of history reads). Throttling and the gap between median and tail stay.

### Load #2 — `load-20261026-011311` ⭐ baseline

- **Commit:** `b4c6b20` + the fix (random online user per session) + `tests/load.js`
- **Config:** same as run #1. Fresh seed, dev stack stopped.
- **Result:** ❌ 1 threshold failed: the older page, p95 **405 ms**. 48,797 requests, 0 failed,
  0 dropped iterations, **61 req/s**. 575 sessions with **~85 requests each** (~75 of them
  avatars). 100 distinct users posted. Busy VUs ≤ 16, one session took 16.0 s.

  | Endpoint | p95 | median | Response size |
  |---|---|---|---|
  | `GET /api/messages/channel/:id (older page)` | **405 ms** ✗ | 163 ms | ~20 KB |
  | `GET /api/messages/channel/:id` | 154 ms | 26 ms | ~20 KB |
  | `POST /api/messages` | 128 ms | 5 ms | |
  | `GET /api/servers` | 69 ms | 12 ms | **270 KB** |
  | `GET /api/auth/me` | 64 ms | 2 ms | 210 B |
  | `GET /api/users/:id/avatar` | 39 ms | 3 ms | 65 B |
  | `GET /api/friendships` | 9 ms | 2 ms | |
  | `POST /api/auth/login` | 246 ms | 56 ms | |

- **Server side (10-min hold):** backend CPU 0.215 core (max 0.26; ~0 when idle), Postgres 0.27
  (max 0.29). CPU-throttled in 15% of the backend's periods and 9% of Postgres's. Active DB
  connections peaked at 6. Memory: backend 191 → 230 MB, Postgres 190 → 213 MB.
  `pg_stat_statements`:

  | Query | Calls | Mean | Total DB time |
  |---|---|---|---|
  | Latest history page | 1,725 | 28 ms | 48 s |
  | Older history page | 473 | 100 ms | 48 s |
  | User lookup (avatars) | 43,723 | 0.03 ms | 1.5 s |

- **Hypotheses:** 1 ✓ (85 requests per session, 61 req/s). 2 ✓. 3 ✗: backend CPU **did not
  rise**, although avatar requests doubled (22k → 43k).
- **Conclusion:**
  1. **This is the baseline.** At expected peak traffic, every endpoint meets its SLO except the
     older page, and the cause is known: a full table scan, no index.
  2. **Request count isn't cost.** Avatars doubled with no change in backend CPU, and Postgres
     spent 1.5 s on all 43,723 of them. Per request they are nearly free. Their real costs are the
     bursts (tail latency) and, in production, the browser and network. So the Phase 8 avatar
     change should reduce request count and bursts more than CPU. It also means the logger
     middleware's per-request cost is small, since it logs avatars too (Phase 8 candidate #3 looks
     low value).
  3. **The older page is 22% of history reads but half of their DB time.** One
     `(channelId, createdAt)` index should fix both pages.
  4. **The backend's CPU comes from the ~10 non-avatar requests per session**, ~25 ms of CPU each
     on average. Prime suspect: big payloads. `GET /api/servers` is 270 KB per call (it embeds all
     500 members) and makes up ~70% of all bytes received. To confirm with profiling (Phase 8
     candidate #5).
  5. Memory rose in both runs (+40–50 MB over 10 min). Watch it in the soak test.
  6. **Stress hypothesis:** ~320 ms of Postgres CPU and ~260 ms of backend CPU per session, so
     **Postgres saturates first, at ~190 sessions/min**.

---

## New PC (2026-12-20)

Everything below ran on a different machine, so **don't compare it with the runs above**.

| | Old PC | New PC |
|---|---|---|
| CPU | 12 threads (model not recorded) | AMD Ryzen 5 7600X, 6 cores / 12 threads |
| k6 | v1.8.2 | v2.4.0 |

The stress, spike and WebSocket work done on the old PC was never pushed, so it was rewritten here.

### Load #3 — `load-20261220-103452` (first run on the new PC, REST only, quota limits)

- **Commit:** `09f7fc2`. Same test and config as load #2. Smoke passed first (`smoke-20261220-110651`).
- **Result:** ✅ every threshold passes. 50,377 requests, 0 failed, 0 dropped iterations, 65 req/s
  during the hold. One session took 16.2 s.

  | Endpoint (10-min hold) | median | p95 | p99 |
  |---|---|---|---|
  | `GET /api/messages/channel/:id (older page)` | 86 ms | 151 ms | 206 ms |
  | `GET /api/messages/channel/:id` | 15 ms | 41 ms | 96 ms |
  | `POST /api/messages` | 2.9 ms | 17 ms | 79 ms |
  | `GET /api/servers` | 6.5 ms | 9 ms | 39 ms |
  | `GET /api/auth/me` | 1.3 ms | 3.5 ms | **84 ms** |
  | `GET /api/users/:id/avatar` | 1.7 ms | 3.9 ms | 34 ms |
  | `GET /api/friendships` | 1.4 ms | 3.3 ms | 7 ms |
  | `POST /api/auth/login` | 42 ms | 44 ms | 61 ms |

- **Server side:** backend 0.145 core, Postgres 0.164 core. Throttled in 7.7% / 1.6% of periods.
- **Conclusion: the CPU limit was wrong in every run so far.** `cpus: "1.0"` is a time quota, not a
  core. `nproc` in both containers said 12. Threads ran on several cores at once, spent the
  100 ms of quota early in the period, and then the whole container froze until the next one.
  **Fixed:** each container is now pinned to one real core (`cpuset`), with no quota and no swap.

### Load #4 — hypothesis, written before the run

Only the CPU isolation changes (same REST journey, same level).

1. No throttling, and p99 falls on the cheap endpoints (`/auth/me`, avatars, servers).
2. The older history page may get **slower** at the median: Postgres runs that scan with 3
   processes, which used to run on 3 cores and now share one.
3. CPU used stays about the same: the work didn't change, only where it runs.

### Load #4 — `load-20261220-111759` (REST only, one real core each)

- **Commit:** `09f7fc2` + the `cpuset` change. Fresh seed, dev stack stopped.
- **Result:** ✅ every threshold passes. 50,135 requests, 0 failed, 0 dropped iterations, 67 req/s
  during the hold.

  | Endpoint (10-min hold) | median #3 → #4 | p95 #3 → #4 | p99 #3 → #4 |
  |---|---|---|---|
  | `GET /api/messages/channel/:id (older page)` | 86 → **116 ms** | 148 → 213 ms | 201 → 246 ms |
  | `GET /api/messages/channel/:id` | 15 → **32 ms** | 42 → 83 ms | 98 → 126 ms |
  | `POST /api/messages` | 3 → 3 ms | 17 → 30 ms | 78 → 83 ms |
  | `GET /api/servers` | 6.5 → 7.2 ms | 10 → 18 ms | 49 → 32 ms |
  | `GET /api/auth/me` | 1.3 → 1.3 ms | 4 → 28 ms | 83 → 79 ms |
  | `GET /api/users/:id/avatar` | 1.7 → 1.7 ms | 4 → 14 ms | 36 → 27 ms |
  | `GET /api/friendships` | 1.4 → 1.6 ms | 3 → 13 ms | 7 → 35 ms |

- **Server side:** backend 0.147 → **0.112** core, Postgres 0.164 → 0.150 core. No throttling
  possible any more. CPU pressure: backend 6%, Postgres 11%.
- **Hypotheses:** 1 ✗ mostly. p99 fell only for servers and avatars, barely moved for `/auth/me`
  and rose for friendships. 2 ✓. 3 ✗: CPU went **down**, 24% on the backend.
- **Conclusion:**
  1. **The old limit made the server look faster than a 1-core server is.** p95 rose on every
     endpoint. At this load the freezes were rare, and between them the containers were using
     several cores at once, which hid work that now has to queue.
  2. History reads were helped the most: their parallel scan ran on 3 cores.
  3. The freezes were **not** the main cause of the tail on cheap endpoints, as I had assumed.
     The likely cause is waiting for Postgres's core behind a history scan (not proven).
  4. One run per setup, so small differences may be noise. The history medians are too big to be.

### Smoke with WebSocket — `smoke-20261220-113149`

✅ 683 requests, 0 failed, 12/12 messages delivered and saved. Round trip ~4 ms at idle.

### Load #5 — hypothesis, written before the run

The journey now chats over WebSocket instead of `POST /api/messages`, and 100 listeners are
connected, ~20 per channel. Same session rate. This is the new baseline.

1. Every SLO passes and no message is lost. Round trip p95 is close to what `POST /api/messages`
   had (~30 ms), because both do the same DB work.
2. Fan-out is small: ~150 messages/min × ~20 listeners ≈ 50 deliveries/s. Backend CPU rises by
   less than 0.05 core.
3. REST latency stays within ~20% of load #4.

### Load #5 — `load-20261220-113326` ⭐ baseline (new PC, WebSocket)

- **Commit:** `09f7fc2` + `cpuset` + the WebSocket journey. Fresh seed, dev stack stopped.
- **Result:** ✅ every threshold passes. 48,801 requests, 0 failed, 0 dropped iterations, 65 req/s.
  **1,725 of 1,725 messages delivered and saved**, 0 connections dropped. Session: 16.3 s.

  | 10-min hold | median | p95 | p99 |
  |---|---|---|---|
  | Message round trip (WebSocket) | 2.9 ms | 35 ms | 92 ms |
  | Message fan-out to a listener | 2.9 ms | 34 ms | 90 ms |
  | `GET /api/messages/channel/:id (older page)` | 111 ms | 228 ms | 285 ms |
  | `GET /api/messages/channel/:id` | 31 ms | 89 ms | 142 ms |
  | `GET /api/servers` | 7.3 ms | 19 ms | 42 ms |
  | `GET /api/auth/me` | 1.4 ms | 35 ms | 72 ms |
  | `GET /api/users/:id/avatar` | 1.7 ms | 15 ms | 28 ms |
  | `GET /api/friendships` | 2.2 ms | 11 ms | 18 ms |
  | `POST /api/auth/login` | 48 ms | 121 ms | 158 ms |

- **Server side:** backend 0.120 core (max 0.17), Postgres 0.148 (max 0.19). CPU pressure 7% / 11%.
  Memory max 236 / 195 MB. Active DB connections ≤ 3. k6 used ~2% of one core.
  The two history queries took 95 s of DB time; every other query together took a few seconds.
- **Hypotheses:** 1 ✓ (round trip p95 35 ms vs 30 ms for the old POST). 2 ✓ (+0.008 core).
  3 mostly ✓: history p95 +7–8%, but `/auth/me` p95 went from 28 to 35 ms.
- **Conclusion:** **this is the baseline for this PC.** Chat over WebSocket costs almost nothing at
  this level. Capacity is decided by the history queries.

### Stress — hypothesis, written before the run

100 → 200 → 300 → 400 → 500 sessions/min, 3 min each, then 3 min at 50.

1. **Postgres saturates first, near 335 sessions/min** (178 ms of CPU per session). The backend
   (144 ms) would last until ~415.
2. The knee is between 200 and 300. The history reads cross their SLO first, the older page first
   of all. At 400 and 500 everything that needs the DB slows down together.
3. It fails by getting slower, not with errors: the DB pool queues without a timeout.
4. During recovery, latency returns to baseline once the backlog of sessions is done.

### Stress — `stress-20261220-114721`

- **Commit:** `09f7fc2` + `cpuset` + WebSocket journey + `tests/stress.js`. Fresh seed.
- **Result:** ✅ the 100/min level meets every SLO, as required. 403,872 requests, **0 failed**, no
  crash, no dropped connection. Median / p95 per level, in ms:

  | Sessions/min | 100 | 200 | 300 | 400 | 500 | recovery (50) |
  |---|---|---|---|---|---|---|
  | Older history page | 102 / 247 | 160 / **453** | 438 / **953** | 4487 / 7471 | 13826 / 19085 | 222 / 10392 |
  | Latest history page | 34 / 108 | 57 / 194 | 188 / **614** | 4076 / 6590 | 13314 / 20445 | 708 / 12657 |
  | `GET /api/servers` | 7 / 20 | 8 / 29 | 21 / 242 | 2045 / 3538 | 6306 / 9681 | 3713 / 10747 |
  | `GET /api/auth/me` | 1 / 41 | 3 / 76 | 20 / 227 | 681 / 1479 | 3436 / 7459 | 2195 / 6882 |
  | Login | 52 / 79 | 66 / 153 | 318 / 473 | 2989 / 4331 | 8344 / 10809 | 6871 / 15842 |
  | Message round trip | 3 / 70 | 11 / 117 | 66 / **426** | 3300 / 5297 | 7996 / 9858 | 56 / 6781 |
  | Messages back within 10 s | 100% | 100% | 100% | 100% | **53%** | 100% |
  | Session length (s) | 16 / 19 | 16 / 21 | 17 / 22 | 52 / 82 | 151 / 187 | 41 / 111 |
  | CPU, backend / Postgres | 0.20 / 0.26 | 0.42 / 0.48 | 0.68 / 0.67 | 0.88 / 0.69 | 0.86 / 0.60 | |

- **⚠ Less load than configured at the top.** k6 dropped 630 sessions, because it had to create VUs
  during the test. The 400 and 500 levels really started ~352 and ~359 sessions/min. The server was
  already overloaded, so the conclusions hold, but the 500 column is not "500/min". Fixed for the
  next run (`preAllocatedVUs: 1000`).
- **Hypotheses:** 1 ✗ (see below). 2 partly: the older page already misses its SLO at 200, and the
  rest breaks at 300. 3 ✓. 4 ✓: back to normal ~2 min after the load dropped.
- **Conclusion:**
  1. **Capacity:** every SLO holds at 100 sessions/min. At 200 only the older page fails. At 300 the
     history pages and chat round trip fail. **Somewhere between 300 and ~350 the server can't keep
     up**, and the backlog grows for as long as the load stays.
  2. **It fails by getting slower, never with an error.** At the top, half the messages took over
     10 s, but all 14,346 were saved. Users would see a frozen app with no error message.
  3. **Postgres did not saturate first; the backend was closer to its limit** (0.88 core against
     ~0.69). Neither reached 1.0. Core usage was checked during the spike test: nothing else was
     using those cores. A separate 45 s overload probe showed why:
     - **~45% of the backend's CPU went to V8's background threads**, not to the thread that runs
       the app. Probably garbage collection of the large JSON responses (not confirmed). On one
       core, they compete with the app.
     - About half of the 10 pool connections were idle, waiting for the backend's next query.
     So the two take turns waiting for each other, and the backend is the slower one.
  4. The two history queries still took 2,654 s of DB time out of ~2,670 s. The missing
     `(channelId, createdAt)` index is the first thing to fix.

### Spike — hypothesis, written before the run

50 sessions/min, then 500 within 10 s for 1 minute while 300 listeners connect, then 50 again.
Known from the stress test: capacity is between 300 and 400 sessions/min.

1. ~500 extra sessions arrive in a minute and the server can finish ~350, so a backlog builds up.
   Latency reaches seconds, not tens of seconds, because the spike is short.
2. No HTTP errors and no crash. Some messages take longer than 10 s.
3. Connecting 300 listeners is cheap next to the history reads.
4. It recovers within 2 minutes after the spike, so `recovered` meets the SLOs.

### Spike — `spike-20261220-120940`

- **Commit:** same as stress + `tests/spike.js`. Fresh seed.
- **Result:** ✅ passes before and after the spike. 83,018 requests, **0 failed**, 0 dropped
  iterations, no crash, **all 2,835 messages delivered and saved**. Median / p95 in ms:

  | | before | spike | settling | recovered |
  |---|---|---|---|---|
  | Older history page | 100 / 186 | 4103 / 7035 | 199 / 4947 | 136 / 209 |
  | Latest history page | 31 / 86 | 3533 / 6752 | 413 / 5649 | 31 / 76 |
  | `GET /api/servers` | 7 / 12 | 951 / 2994 | 2363 / 4560 | 7 / 13 |
  | Message round trip | 3 / 49 | 2941 / 5418 | 17 / 3674 | 3 / 41 |
  | Session length (s) | 16 / 20 | 49 / 68 | 30 / 59 | 16 / 19 |

- **Server side:** backend 0.82–0.95 core during the spike, Postgres ~0.70. Backend memory went from
  ~210 to 408 MB, then stayed near 365 MB until the end.
- **Hypotheses:** 1 ✓ (p95 5–8 s). 2 ✓, except that no message took over 10 s (max 6.4 s). 4 ✓:
  latency was back to normal **~1.5 min** after the spike ended. 3 was not measured on its own.
- **Conclusion:** the server survives a 10× burst without losing anything, but for about 2.5
  minutes the app feels frozen. Memory that stays high is something to watch in the soak test.

---

## Tuning 1: index on `Message(channelId, createdAt)` (2026-12-20)

Only the index changes (migration `20261220182022_add_message_channel_created_at_index`, 17 MB on
200k messages). Query time in Postgres on an idle server, from `EXPLAIN ANALYZE`:

| Query | Without index | With index |
|---|---|---|
| Latest page | 26 ms | **0.03 ms** |
| Older page, as Prisma sends it | 49 ms | 26 ms |
| Older page, if it had a `LIMIT` | 28 ms | 0.14 ms |

**The older page has a second problem that no index can fix: it loads the whole channel.**
`pg_stat_statements` shows **~40,000 rows returned per call**, to display 50. `findAllForChannel`
passes `take: 51`, but with a cursor and an `orderBy` on a column that isn't unique (`createdAt`),
Prisma sends the query without `LIMIT` and cuts the page in the backend's memory. This corrects load
#2 and the stress test, which said the index alone would fix both pages. It may also explain the
CPU that V8's background threads used under overload.

### Load #6 and Stress #2 — hypotheses, written before the runs

1. **Latest page:** p95 at 50/min drops from 89 ms to under 20 ms.
2. **Older page:** improves less than the latest page, and stays the slowest endpoint.
3. Postgres CPU per session falls by more than half. Backend CPU barely changes, because it still
   receives 40,000 rows per older page.
4. **Stress:** the backend becomes the clear bottleneck, so capacity rises only a little, to
   ~400 sessions/min.

Stress #2 also creates its VUs up front, so levels 400 and 500 get their full load this time. Compare
levels 100–300 with stress #1; above that, stress #2 is the harder test.

### Load #6 — `load-20261220-132112`

- **Commit:** `a14a418` + the index. Same config as load #5. Fresh seed.
- **Result:** ✅ every threshold passes. 48,145 requests, 0 failed, 0 dropped iterations, 1,725 of
  1,725 messages delivered.

  | 10-min hold | median #5 → #6 | p95 #5 → #6 |
  |---|---|---|
  | `GET /api/messages/channel/:id` | 31 → **2.8 ms** | 89 → **22 ms** |
  | `GET /api/messages/channel/:id (older page)` | 111 → 88 ms | 228 → 159 ms |
  | Message round trip | 2.9 → 2.9 ms | 35 → 21 ms |
  | `GET /api/servers` | 7.3 → 7.0 ms | 19 → 12 ms |
  | `GET /api/auth/me` | 1.4 → 1.5 ms | 35 → 30 ms |

- **Server side:** Postgres **0.148 → 0.058 core (−61%)**, its CPU pressure 11% → 1%. Backend
  0.120 → 0.113 core. The older page is now ~90% of all DB time.

### Stress #2 — `stress-20261220-133458`

- **Commit:** same as load #6, plus all VUs created up front. Fresh seed.
- **Result:** ✅ the 100/min level meets every SLO, as required. p95 in ms, stress #1 → #2:

  | Sessions/min | 100 | 200 | 300 | 400 | 500 |
  |---|---|---|---|---|---|
  | Really started (per min) | 100 → 100 | 200 → 200 | 300 → 300 | 350 → 383 | 358 → 424 |
  | Latest history page | 108 → 70 | 194 → 91 | 614 → **225** | 6590 → 3015 | 20445 → 13036 |
  | Older history page | 247 → 182 | 453 → **257** | 953 → **472** | 7471 → 3210 | 19085 → 17882 |
  | Message round trip | 70 → 77 | 117 → 101 | 426 → **250** | 5297 → 2404 | 9858 → 2673 |
  | Failed requests | 0 | 0 | 0 | 0 → 97 | 0 → **3,110 (2.9%)** |
  | Backend CPU (core) | 0.22 → 0.23 | 0.43 → 0.43 | 0.69 → 0.70 | 0.85 → **1.00** | 0.85 → **1.00** |
  | Postgres CPU (core) | 0.27 → 0.10 | 0.48 → 0.18 | 0.69 → 0.27 | 0.70 → 0.33 | 0.62 → 0.29 |

- **Hypotheses:** 1 ✗ by a little (22 ms, not under 20). 2 ✓. 3 ✓. 4 ✓.
- **Conclusion:**
  1. **The index works.** The knee moves up: 200/min now meets the p95 targets on every endpoint,
     and at 300/min only the older page misses them.
  2. **Capacity barely moved**, because the limit is now clearly the backend: its core is at 1.00
     while Postgres sits at ~0.3. It still can't keep up with 400/min.
  3. **New failure mode: requests that hang for 60 s.** 3,211 requests timed out and 401 were cut
     off. The kernel counted **127,967 `ListenOverflows`** in the backend container (since it
     started, so including load #6). Node lets 511 new connections wait to be accepted. With its
     core at 100% it accepts too slowly, the queue fills up, and new connections are dropped while
     open ones keep working. That is why the median at 500/min was ~1 s while p95 was up to 60 s.
  4. **First messages really lost: 687**, from 229 sessions whose socket never connected. Every
     message that was sent got saved and echoed.
  5. Don't read 3 and 4 as damage done by the index. This run also pushed more load than stress #1
     (up to 424 started per minute against 358), so the two changes can't be told apart there.
  6. **Next: give the older page a `LIMIT`.** Adding `id` to the `orderBy` makes the order unique,
     so Prisma can page in SQL: 50 rows instead of 40,000. That should cut backend CPU, which is
     now what limits everything.

---

## Tuning 2: page the older messages in SQL (2026-12-20)

`findAllForChannel` now orders by `createdAt` **and `id`**. The order is unique, so Prisma adds the
`LIMIT` to the query instead of loading the whole channel and cutting the page in memory.

| Older page, idle server | Before | After |
|---|---|---|
| Rows read from Postgres | ~40,000 | **51** |
| Time in the API | 80–150 ms | **3–8 ms** |

The first 8 pages of all 5 channels are identical before and after (same messages, same order).

### Load #7 and Stress #3 — hypotheses, written before the runs

Same test settings as load #6 and stress #2, so only the query changes.

1. **Older page:** p95 at 50/min drops from 159 ms to about the latest page's (~20 ms).
2. Postgres CPU falls again, to ~0.02 core at 50/min. **Backend CPU falls by at least 25%**, because
   it no longer builds 40,000 rows per older page.
3. The tail of every other endpoint improves too: nothing blocks the event loop for that long.
4. **Stress:** the backend is still the limit, but 400/min fits. 500/min may or may not.

### Load #7 — `load-20261220-141041` ⭐ baseline

- **Commit:** `badfa84` + the `orderBy` change. Fresh seed.
- **Result:** ✅ every threshold passes. 47,861 requests, 0 failed, 1,722 of 1,722 messages delivered.

  | 10-min hold | median #6 → #7 | p95 #6 → #7 | p99 #6 → #7 |
  |---|---|---|---|
  | Older history page | 88 → **2.9 ms** | 159 → **5 ms** | 201 → 8 ms |
  | Latest history page | 2.8 → 2.7 ms | 22 → 5 ms | 76 → 8 ms |
  | Message round trip | 2.9 → 2.9 ms | 21 → 6 ms | 78 → 11 ms |
  | `GET /api/auth/me` | 1.5 → 1.4 ms | 30 → **3 ms** | 86 → 4 ms |
  | `GET /api/servers` | 7.0 → 7.0 ms | 12 → 12 ms | 32 → 27 ms |
  | `POST /api/auth/login` | 43 → 44 ms | 72 → 54 ms | 145 → 57 ms |

- **Server side:** backend **0.113 → 0.048 core (−57%)**, Postgres 0.058 → 0.027 core.

### Stress #3 — `stress-20261220-142421`

- **Commit:** same as load #7. Same settings as stress #2. Fresh seed.
- **Result:** ✅ **every level meets every SLO, including 500/min.** 435,531 requests, 0 failed, 0
  dropped iterations, 16,236 of 16,236 messages delivered, 0 `ListenOverflows`.
  Stress #2 → #3:

  | Sessions/min | 200 | 300 | 400 | 500 |
  |---|---|---|---|---|
  | Really started (per min) | 200 → 200 | 300 → 300 | 383 → **400** | 424 → **500** |
  | Older page, p95 ms | 257 → 7 | 472 → 16 | 3210 → 24 | 17882 → **73** |
  | Latest page, p95 ms | 91 → 7 | 225 → 12 | 3015 → 26 | 13036 → **79** |
  | Message round trip, p95 ms | 101 → 9 | 250 → 17 | 2404 → 36 | 2673 → **92** |
  | Failed requests | 0 → 0 | 0 → 0 | 97 → 0 | 3,110 → **0** |
  | Backend CPU (core) | 0.43 → 0.17 | 0.70 → 0.31 | 1.00 → 0.50 | 1.00 → **0.77** |
  | Postgres CPU (core) | 0.18 → 0.07 | 0.27 → 0.09 | 0.33 → 0.12 | 0.29 → 0.15 |
  | Backend memory, max (MB) | 253 → 159 | 334 → 170 | 444 → 193 | 456 → **197** |

- **Hypotheses:** 1 ✓ (5 ms, better than expected). 2 ✓. 3 ✓. 4 ✓, and 500/min fits too.
- **Conclusion:**
  1. **The server now handles 10× the expected peak** within the SLOs. Before the two fixes, only
     100/min met them all. The stress test no longer finds the limit: the backend has
     ~0.23 core left at 500/min.
  2. **One endpoint was slowing down all the others.** Building 40,000 rows blocked the backend's
     only JavaScript thread, so any request arriving then had to wait. This corrects load #4: the
     tail of `/auth/me` came mostly from that, not from waiting for Postgres.
  3. It also explains most of the memory growth and background-thread CPU seen earlier today.
  4. **What real users get today:** the frontend can't load older messages yet, so the journey's
     30% of older pages models planned behavior. The index helps users now; this fix makes
     scrolling back safe to build.

### Stress #4 — hypothesis, written before the run

`LEVELS=500,600,700,800`, to find the limit that stress #3 didn't reach. Same code as load #7.

1. The backend's CPU runs out first. It used 75 ms per session at 400/min and 92 ms at 500/min, so
   the cost per session grows with the load. **600/min is the edge** (~0.95 core) and 700/min is
   past it.
2. Postgres stays under 0.25 core.
3. Past the limit it slows down first. Failed requests (`ListenOverflows`) appear only once the
   core has been at 100% for a while.

### Stress #4 — `stress-20261220-145124`

- **Commit:** `7794acc`, `LEVELS=500,600,700,800`. Fresh seed.
- **Result:** ✅ 500/min meets every SLO again, as required. **600/min doesn't hold.** 671,058
  requests, 6,670 failed (1%): 6,039 timed out after 60 s and 631 were cut off.

  | Sessions/min | 500 | 600 | 700 | 800 | recovery (50) |
  |---|---|---|---|---|---|
  | Really started (per min) | 500 | 582 | 526 | 509 | 50 |
  | Requests/s | 681 | 757 | 745 | 754 | |
  | Latest history page, p95 ms | 76 | **2253** | 8101 | 5451 | 37 |
  | Message round trip, p95 ms | 94 | **1835** | 891 | 387 | 29 |
  | Session length, median (s) | 16 | 35 | 116 | 96 | 16 |
  | Failed requests | 0 | 232 | 3,115 | 2,235 | 0 |
  | Backend / Postgres CPU (core) | 0.78 / 0.16 | **1.00** / 0.18 | 1.00 / 0.16 | 1.00 / 0.17 | |

- **Read 700 and 800 as "overloaded", not as levels.** By then k6 had all its 1,000 chat users
  waiting on the server, so it couldn't start more sessions. 800 looks better than 700 only because
  many sessions couldn't connect, which left less work for the others.
- **Hypotheses:** 1 partly: the backend's CPU runs out first ✓, but 600/min is already past the edge
  ✗. 2 ✓. 3 ✓: the core reached 100% about 5 min into the run, and the first `ListenOverflows` came
  ~2 min later.
- **Conclusion:**
  1. **The limit is ~560 sessions/min**: throughput stops at ~760 requests/s, and one session is ~81
     requests. This morning it was ~300–350. The highest level tested that meets the SLOs is 500.
  2. **Backend CPU is the only bottleneck.** Postgres is 80% idle, so more database work won't help.
  3. **It degrades sharply.** 500 → 600/min (+20% load) makes history pages 30× slower. In
     production, alert well before that, e.g. at 70% backend CPU.
  4. Recovery is good: normal latency within ~1.5 min after the load drops, and no restart. But
     1,095 messages were never sent, because their sessions couldn't open a socket.
  5. **Where to look next:** avatars are 92% of all requests (618k of 671k) and nearly all of them
     are 404s. At low load they were almost free, but now request count is what fills the core.
     Profile the backend at 500/min to confirm before changing anything.
  6. The audience stayed at 100. With more people listening, each message costs more, so the limit in
     sessions/min would be lower.

<!--
### <Test> — <testid>

- **Commit:** `git rev-parse --short HEAD`
- **Config:** executor, stages / rate, duration
- **Hypothesis:** what I expect to happen, and why
- **Result:** thresholds passed/failed, p95/p99, error rate, throughput, dropped iterations
- **Server side:** backend CPU / throttling, memory, DB connections, top query from pg_stat_statements
- **Conclusion:** hypothesis confirmed or rejected; what to try next
-->
