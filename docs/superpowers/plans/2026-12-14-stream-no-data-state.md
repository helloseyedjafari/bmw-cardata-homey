# Stream "No data" State Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show the car data stream as **No data**, not Live, when it is connected but BMW delivers nothing that the half-hourly poll proves the car uploaded.

**Architecture:** A pure rule (`utils/StreamNoData.ts`) decides, from one poll plus the stream's history, whether the stream is silent. `Vehicle` feeds it on each poll while the stream is Live. It keeps a persisted No data flag that overrides `connected` until a stream message arrives. It also tracks in memory when the stream came up after a real outage. The new state is a sixth value of the existing `cardata_stream_state` capability, so the existing trigger and condition carry it.

**Tech Stack:** TypeScript, Homey Apps SDK v3 (Homey Compose), Jest with fake timers.

**Spec:** `docs/superpowers/specs/2026-12-14-stream-no-data-state-design.md`

## Global Constraints

- New capability value: id `no_data`, title en `No data`, nl `Geen data`. `StreamState.NO_DATA = 'no_data'`, `STREAM_STATE_TITLES.no_data = 'No data'`.
- Grace: `NO_DATA_GRACE_MS = 15 * 60 * 1000`. Outage that resets connected-since: `STREAM_OUTAGE_RESET_MS = 5 * 60 * 1000`. Both are named constants.
- Persist only the No data flag and the learned items. Stream time and connected-since are in memory only. An app restart counts as a long outage.
- `isCarDataStreamLive()` stays `this._streamState === StreamState.CONNECTED`.
- Version 1.1.1 in `package.json`, `package-lock.json` (both places), `.homeycompose/app.json` and the generated `app.json`. New `1.1.1` entry in `.homeychangelog.json`. The 1.1.0 entry stays unchanged. No App Store submission.
- `app.json` is generated: edit `.homeycompose/` and run `homey app build`, never hand-edit `app.json`.
- No `Co-Authored-By` or `Claude-Session` lines in commits.
- Gate (CI): `npm run build`, `npm run test:coverage`, `npm run validate`, `homey app build`, `homey app validate`.

## Review Focus

1. **Hourly login renewal during No data.** Reconnecting → connected must show `no_data`, never `connected`, so it doesn't send one false recovery and one new alarm every hour. Test in Task 3.
2. **Data measured while the stream was down.** After an outage over 5 minutes, a poll bringing data measured during the outage must not set No data. After a blip under 5 minutes, connected-since must not move. Tests in Task 3.
3. **Poll-only items** (for example `vehicle.electricalSystem.battery.stateOfCharge`) must never set No data once the stream has delivered anything. Tests in Tasks 1 and 3.
4. **App restart.** A stored flag shows `no_data` on the first connect, with no Live in between. A restart without the flag must not count data measured before the restart. Tests in Task 3.
5. **Clock skew.** A poll timestamp in the future is clamped to now and does not create a false alarm by itself. Test in Task 1.

---

### Task 1: The detection rule (pure)

**Files:**

- Create: `utils/StreamNoData.ts`
- Test: `tests/utils/StreamNoData.test.ts`

**Interfaces:**

- Consumes: `parseTimestampMs(value: unknown): number | undefined` from `utils/CarDataFreshness.ts`; `TelematicKey` and `ESSENTIAL_KEYS` from `lib/types/TelematicKeys.ts`.
- Produces:
  - `export const NO_DATA_GRACE_MS: number` (15 min)
  - `export const STREAM_OUTAGE_RESET_MS: number` (5 min)
  - `export const DEFAULT_NO_DATA_KEYS: readonly string[]`
  - `export interface NoDataCheck { polled: Record<string, unknown>; learnedKeys: ReadonlySet<string>; streamDataTimeMs: number | undefined; connectedSinceMs: number; now: number }`
  - `export interface NoDataVerdict { noData: boolean; pollTimeMs: number | undefined; newestItem: string | undefined; baselineMs: number }`
  - `export function evaluateStreamNoData(check: NoDataCheck): NoDataVerdict`

- [ ] **Step 1: Write the failing tests** in `tests/utils/StreamNoData.test.ts`. Use `T0 = Date.parse('2026-12-14T12:00:00Z')`, `min = 60_000`, and `point(iso) = { timestamp: iso, value: 1 }`. Key `K = 'vehicle.vehicle.travelledDistance'`. Poll-only key `P = 'vehicle.electricalSystem.battery.stateOfCharge'`.
  - `should_reportNoData_when_comparedItemMeasuredMoreThanGraceAfterBaseline`: learned `{K}`, streamDataTimeMs `T0`, connectedSinceMs `T0`, polled `{K: point(T0+20min)}`, now `T0+40min` → `noData: true`, `pollTimeMs: T0+20min`, `newestItem: K`, `baselineMs: T0`.
  - `should_notReportNoData_when_exactlyAtGrace`: polled `{K: point(T0+15min)}` → `noData: false`. With `T0+15min+1ms` → `true`.
  - `should_ignoreItemsTheStreamNeverDelivered_when_learnedKeysExist`: learned `{K}`, polled `{P: point(T0+40min)}` → `noData: false`, `pollTimeMs: undefined`.
  - `should_useDefaultKeys_when_nothingLearned`: learned empty, streamDataTimeMs `undefined`, connectedSinceMs `T0`, polled `{K: point(T0+20min)}` → `true`. Polled `{P: point(T0+20min)}` → `false`.
  - `should_useConnectedSince_when_streamTimeIsOlderOrMissing`: streamDataTimeMs `T0-60min`, connectedSinceMs `T0`, polled `{K: point(T0+10min)}` → `false`, `baselineMs: T0`.
  - `should_notReportNoData_when_dataMeasuredBeforeConnectedSince`: connectedSinceMs `T0`, polled `{K: point(T0-30min)}` → `false`.
  - `should_clampFutureTimestampsToNow_when_clocksDiffer`: now `T0+10min`, connectedSinceMs `T0`, polled `{K: point(T0+60min)}` → `pollTimeMs: T0+10min`, `noData: false`.
  - `should_ignoreUnparseableTimestamps`: polled `{K: { timestamp: 'foo 1', value: 1 }}` → `noData: false`, `pollTimeMs: undefined`.
  - `should_matchReadmeStep2ItemsThatThePollCarries`: read `README.md`, take the backticked `vehicle.*` items between `### Step 2` and `### Step 3`, filter to those in `ESSENTIAL_KEYS`, and expect `[...DEFAULT_NO_DATA_KEYS].sort()` to equal that list sorted (35 items today).

- [ ] **Step 2: Run them and see them fail**

Run: `npx jest tests/utils/StreamNoData.test.ts`
Expected: FAIL, cannot find module `../../utils/StreamNoData`.

- [ ] **Step 3: Implement `utils/StreamNoData.ts`**
  - `DEFAULT_NO_DATA_KEYS` lists the 35 items as `TelematicKey.*` members, grouped with short comments in the same order as README step 2.
  - `evaluateStreamNoData` works like this:
    - The compared keys are `learnedKeys` when it isn't empty, otherwise `DEFAULT_NO_DATA_KEYS`.
    - `pollTimeMs` is the newest `parseTimestampMs(point.timestamp)` among polled entries whose key is compared, clamped to `now`.
    - `baselineMs` is `Math.max(streamDataTimeMs ?? -Infinity, connectedSinceMs)`.
    - `noData` is `pollTimeMs !== undefined && pollTimeMs > baselineMs + NO_DATA_GRACE_MS`.
  - TSDoc on every export, in the style of `utils/CarDataFreshness.ts`.

- [ ] **Step 4: Run them and see them pass**

Run: `npx jest tests/utils/StreamNoData.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add utils/StreamNoData.ts tests/utils/StreamNoData.test.ts
git commit -m "Add the rule that tells a silent stream from a parked car"
```

### Task 2: The No data stream state value

**Files:**

- Modify: `utils/StreamState.ts` (the `StreamState` object, `STREAM_STATE_TITLES`)
- Modify: `.homeycompose/capabilities/cardata_stream_state.json`
- Modify: `.homeycompose/flow/conditions/car_data_stream_live.json` (hint)
- Regenerate: `app.json`
- Test: `tests/utils/StreamState.test.ts`

**Interfaces:**

- Produces: `StreamState.NO_DATA` (`'no_data'`), `STREAM_STATE_TITLES[StreamState.NO_DATA] === 'No data'`. `mapConnectionState` is unchanged: it never returns `NO_DATA`. Only `Vehicle` sets it.

- [ ] **Step 1: Update the test.** In `should_useTheEnglishCapabilityTitles`, add `no_data: 'No data'` to the expected object. Add `should_keepCapabilityValuesInSyncWithTitles`: read `.homeycompose/capabilities/cardata_stream_state.json`, then expect its `values.map(v => v.id).sort()` to equal `Object.keys(STREAM_STATE_TITLES).sort()`, and each value's `title.en` to equal `STREAM_STATE_TITLES[id]`.

- [ ] **Step 2: Run and see it fail**

Run: `npx jest tests/utils/StreamState.test.ts`
Expected: FAIL on the titles object.

- [ ] **Step 3: Implement.**
  - Add `NO_DATA: 'no_data'` to `StreamState`, with the doc comment "Connected, but BMW sends nothing the car is known to have uploaded (see utils/StreamNoData.ts)".
  - Add the title.
  - Add `{ "id": "no_data", "title": { "en": "No data", "nl": "Geen data" } }` to the capability values, after `connected`.
  - Hint of `car_data_stream_live`:
    - en: "Checks whether the real-time car data stream is connected and delivering data. While it is live, changes in the car reach Homey within seconds. When it shows No data, Reconnecting, Off or Unavailable, it isn't live: the app falls back to periodic API polling, which can be minutes or hours behind."
    - nl: "Controleert of de realtime autodata-stream verbonden is en data levert. Zolang de stream live is, komen wijzigingen in de auto binnen enkele seconden in Homey aan. Bij Geen data, Opnieuw verbinden, Uit of Niet beschikbaar is hij niet live: de app valt terug op periodiek pollen van de API, wat minuten of uren achterloopt."
  - Run `homey app build` to regenerate `app.json`.

- [ ] **Step 4: Run and see it pass**

Run: `npx jest tests/utils/StreamState.test.ts tests/flowCards.definitions.test.ts`
Expected: PASS. `git diff app.json` shows only the new value and the new hint.

- [ ] **Step 5: Commit**

```bash
git add utils/StreamState.ts tests/utils/StreamState.test.ts .homeycompose/capabilities/cardata_stream_state.json .homeycompose/flow/conditions/car_data_stream_live.json app.json
git commit -m "Add the No data value to the car data stream state"
```

### Task 3: Vehicle sets and clears No data

**Files:**

- Modify: `utils/StoreKeys.ts`
- Modify: `drivers/Vehicle.ts` (fields near line 100; `setStreamState` ~684; `initializeMqttStreaming` disabled branch ~322; `stopMqttStreaming` ~658; `handleMqttMessage` ~954; `executePoll` ~1091)
- Test: create `tests/drivers/Vehicle.streamNoData.test.ts`

**Interfaces:**

- Consumes: Task 1's `evaluateStreamNoData`, `STREAM_OUTAGE_RESET_MS`. Task 2's `StreamState.NO_DATA`.
- Produces (store keys): `STORE_KEY_STREAM_NO_DATA = 'streamNoData'` (boolean). `STORE_KEY_STREAM_LEARNED_KEYS = 'streamLearnedKeys'` (string array).
- Private `Vehicle` members. Tests reach them with `vehicle['name']`.
  - Fields:
    - `_streamNoData?: boolean`: in-memory copy of the flag, `undefined` until read from the store.
    - `_learnedStreamKeys?: Set<string>`
    - `_streamDataTimeMs?: number`
    - `_streamConnectedSinceMs?: number`
    - `_streamDownSinceMs?: number`
    - `_streamUp?: boolean`
  - `isStreamNoData(): boolean`: memory first, then the store. Anything other than `true` counts as false.
  - `setStreamNoData(value: boolean): Promise<void>`: memory, plus an immediate store write. A store failure is logged as a warning and never thrown.
  - `noteStreamConnectivity(up: boolean, now: number): void`. When it goes from not up to up:
    - if `_streamDownSinceMs` is `undefined` or `now - _streamDownSinceMs > STREAM_OUTAGE_RESET_MS`, set `_streamConnectedSinceMs = now`.

    When it goes from up to not up, set `_streamDownSinceMs = now`.

  - `noteStreamDelivery(message: StreamMessage): Promise<void>`:
    - learn the keys and persist them only when the set grew,
    - `_streamDataTimeMs = max(previous, resolveCarDataTimeMs(message.data, message.timestamp))`,
    - if the flag is set: clear it, record the `cleared` event (see Step 1), log at info level, and `setStreamState(StreamState.CONNECTED)`.
  - `detectStreamNoData(rawData: Record<string, unknown>): Promise<void>`. It runs only when `_streamState === StreamState.CONNECTED` and `_streamConnectedSinceMs !== undefined`. If `evaluateStreamNoData(...).noData`, it:
    - sets the flag,
    - records `eventLog.record('stream', { event: 'no data', pollTime, streamTime, connectedSince, newestItem })` with ISO strings (`streamTime` is `null` when unknown),
    - logs at info level,
    - calls `setStreamState(StreamState.NO_DATA)`.
  - `clearStreamNoData(by: 'stream message' | 'streaming turned off'): Promise<void>`: does nothing when the flag isn't set. Otherwise it clears the flag and records `eventLog.record('stream', { event: 'no data cleared', by })`.

- [ ] **Step 1: Write the failing tests** in `tests/drivers/Vehicle.streamNoData.test.ts`.
  - Copy the harness of `tests/drivers/Vehicle.streamHealth.test.ts`: the `beforeEach` and `afterEach`, `createFakeClient`, `connectsAndReports`, `settle`, `streamState`, `handleMessage`, `pollReturns` (with real key names instead of `vehicle.key${i}`), and the stream-message builder.
  - Set `vehicle['eventLog'] = { record: jest.fn() }`.
  - `K = 'vehicle.vehicle.travelledDistance'`, `P = 'vehicle.electricalSystem.battery.stateOfCharge'`, `T0 = NOW`.
  - "Connect" means `connectImpl.mockImplementation(connectsAndReports); await vehicle['initializeMqttStreaming']()`.

  Tests:
  - `should_showNoDataAndFireTrigger_when_pollProvesStreamMissedAnUpload`: connect at T0, stream message with K measured at T0. Then at T0+40min, poll K measured at T0+20min. Expect:
    - `streamState()` is `'no_data'`,
    - `triggerCard.trigger` was called with `(vehicle, { state: 'No data' }, {})`,
    - `store.get(STORE_KEY_STREAM_NO_DATA)` is `true`,
    - `eventLog.record` was called with `('stream', expect.objectContaining({ event: 'no data', newestItem: K }))`,
    - `vehicle.isCarDataStreamLive()` is `false`.
  - `should_stayLive_when_pollDataIsWithinGrace`: as above, but the poll's K is measured at T0+14min → `'connected'`.
  - `should_stayLive_when_pollBringsOnlyItemsTheStreamNeverCarried`: stream delivered K, poll P at T0+40min → `'connected'`.
  - `should_useReadmeItems_when_streamDeliveredNothingYet`: connect at T0, no messages, poll K at T0+20min → `'no_data'`.
  - `should_returnToLive_when_streamMessageArrivesDuringNoData`: from No data, handle a message → `'connected'`, trigger called with `{ state: 'Live' }`, store flag `false`, record called with `('stream', { event: 'no data cleared', by: 'stream message' })`.
  - `should_stayNoData_when_hourlyLoginRenewalReconnects`: from No data, `clients[0].emitState('reconnecting')` then `emitState('connected')` → `streamStateWrites()` ends with `['reconnecting', 'no_data']` and never contains `'connected'` after No data was set.
  - `should_keepConnectedSince_when_outageShorterThan5Minutes`:
    - connect at T0 with a message (K at T0),
    - at T0+30min emit `reconnecting`, then at T0+30min+1s emit `connected`,
    - at T0+50min poll K measured at T0+20min → `'no_data'`.
  - `should_ignoreDataMeasuredDuringLongOutage`:
    - connect at T0,
    - at T0+10min emit `reconnecting`, then at T0+40min emit `connected`,
    - at T0+50min poll K measured at T0+25min → `'connected'`.
  - `should_showNoDataOnFirstConnect_when_flagStoredBeforeRestart`: `store.set(STORE_KEY_STREAM_NO_DATA, true)` before connecting → `streamStateWrites()` contains `'no_data'` and no `'connected'`.
  - `should_notCountDataFromBeforeRestart_when_flagNotStored`: connect at T0, poll K measured at T0-10min → `'connected'`.
  - `should_clearNoDataAndShowOff_when_streamingTurnedOff`: from No data, call `vehicle['stopMqttStreaming']()`:
    - expect `'disabled'`, store flag `false`, record `('stream', { event: 'no data cleared', by: 'streaming turned off' })`,
    - then re-enable (`setStreamingSettingInStore(true)` and `initializeMqttStreaming`) → `'connected'`.
  - `should_persistLearnedItems_when_streamDeliversNewKeys`: two messages with keys `{K}` then `{K, 'vehicle.body.trunk.isOpen'}` → `store.get(STORE_KEY_STREAM_LEARNED_KEYS)` has both, and there are exactly 2 store writes for that key (a repeat message with K alone writes nothing).
  - `should_useStoredLearnedItems_when_restarted`:
    - `store.set(STORE_KEY_STREAM_LEARNED_KEYS, [K])`,
    - connect at T0,
    - poll P at T0+20min → `'connected'`; poll K at T0+20min → `'no_data'`.
  - `should_notCheck_when_streamIsNotLive`: connect, `emitState('reconnecting')`, poll K at T0+40min → no `'no_data'` write.

- [ ] **Step 2: Run them and see them fail**

Run: `npx jest tests/drivers/Vehicle.streamNoData.test.ts`
Expected: FAIL. The store keys don't exist yet, and the states don't match.

- [ ] **Step 3: Implement.**
  - Add the two store keys, with doc comments, to `utils/StoreKeys.ts`.
  - In `setStreamState(next)`, before the duplicate check:
    - call `this.noteStreamConnectivity(next === StreamState.CONNECTED || next === StreamState.NO_DATA, Date.now())`,
    - map `next` to `StreamState.NO_DATA` when it is `CONNECTED` and `isStreamNoData()` is true,
    - then continue with the mapped value.
  - In `handleMqttMessage`, after `recordCarDataUpdate`, call `noteStreamDelivery(message)` when `Object.keys(message.data ?? {}).length > 0`.
  - In `executePoll`, after `recordCarDataUpdate`, call `detectStreamNoData(rawData)`.
  - Call `clearStreamNoData('streaming turned off')` before `setStreamState(StreamState.DISABLED)` in two places: the disabled branch of `initializeMqttStreaming` and in `stopMqttStreaming`.
  - New code never throws out of message or poll handling: catch errors and log them, as the neighbouring code does.

- [ ] **Step 4: Run them and see them pass, plus the existing stream tests**

Run: `npx jest tests/drivers/Vehicle.streamNoData.test.ts tests/drivers/Vehicle.streamHealth.test.ts tests/drivers/Vehicle.apiPolling.test.ts tests/drivers/Vehicle.eventLog.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add utils/StoreKeys.ts drivers/Vehicle.ts tests/drivers/Vehicle.streamNoData.test.ts
git commit -m "Show No data when the stream is connected but BMW sends nothing"
```

### Task 4: Docs, changelog and version 1.1.1

**Files:**

- Modify: `README.md` (trigger row ~line 135; stream states ~line 167; troubleshooting ~line 192)
- Modify: `.homeychangelog.json`, `package.json`, `package-lock.json`, `.homeycompose/app.json`
- Regenerate: `app.json`

- [ ] **Step 1: README.**
  - Trigger row: "the stream goes Live, Reconnecting, No data, Off or Unavailable (the new state is a tag)".
  - Stream states line: "Live, Connecting, Reconnecting, No data (connected, but BMW sends nothing the car is known to have uploaded), Off (turned off in the device settings) or Unavailable (the app can't start the stream at all, for example after a failed sign-in)."
  - After it, add one paragraph: the app compares the half-hourly poll with what the stream delivered. If the poll shows the car uploaded data more than 15 minutes after the newest data the stream delivered, the stream shows No data until the next stream message. A parked car never causes it.
  - New troubleshooting entry after the "Unavailable" one: "**Car data stream says No data.** BMW sends nothing on the stream. Usually the data selection is empty or was reset. Open the CarData tile in the BMW portal, check the items under **Change data selection** (step 2, linked to `#step-2-choose-the-data-the-stream-sends`) and press **Submit and initiate stream**. Then lock or unlock the car: the stream shows Live again with the first message."

- [ ] **Step 2: Changelog and version.**
  - Add `"1.1.1": { "en": "The car data stream now shows No data when it stays connected but BMW sends nothing, for example when the data selection in the BMW portal is empty. It used to show Live. The Car data stream changed trigger fires with No data, and Car data stream is live reads false until data arrives again." }` after `1.1.0`.
  - Set the version to `1.1.1` in `package.json`, in `package-lock.json` (the root `version` and `packages[""].version`) and in `.homeycompose/app.json`.
  - Run `homey app build`.

- [ ] **Step 3: Verify**

Run: `npm run validate && homey app build && homey app validate && git diff --stat`
Expected: all pass. The diff covers exactly the files above, and `app.json` changes only the version.

- [ ] **Step 4: Commit**

```bash
git add README.md .homeychangelog.json package.json package-lock.json .homeycompose/app.json app.json
git commit -m "Document the No data stream state and bump to 1.1.1"
```

### Task 5: Whole-branch gate and merge

- [ ] **Step 1:** After Tasks 1–4 are merged into the feature worktree, run the full gate: `npm run build && npm run test:coverage && npm run validate && homey app build && homey app validate`. Expected: all pass, coverage not lower than on `main`.
- [ ] **Step 2:** Whole-branch review on the session model. Fix what it finds.
- [ ] **Step 3:** Merge into `main` in the primary working copy, delete the worktrees and their branches. Do not push. Do not install on the Homey.

### Task 6: Replay on real data, then install (not before 15 Dec 2026)

- [x] **Step 1 (done 2026-12-29):** Wait until the event log holds a parked night and at least one drive after 14 Dec 17:25 UTC. Fetch it: `homey api raw --path /api/app/com.seyedjafari.bmwconnected/getEventLog --json`.
- [x] **Step 2 (done 2026-12-29):** Write a throwaway replay script in the session scratchpad, not in the repo. It walks the entries in order and keeps the learned keys, stream time and connected-since:
  - stream `data` entries feed the stream side,
  - `stream_state_changed` triggers feed connectivity,
  - each poll `data` entry is checked with the same rule and constants as `evaluateStreamNoData`.

  Expected: no poll would have set No data.

  Result 2026-12-29: 38 polls over 19 h (28 Dec 18:36 to 29 Dec 13:37 UTC, parked stretches and six drives), 0 would have set No data. In every poll the newest compared item (position) carried exactly the stream's newest time. The rule fired on 5 of 6 polls when one drive's stream messages were removed from the log.

- [x] **Step 3 (installed 2026-12-29 13:42 UTC from ea0a9eb; stream Live 13:47:59):** If any would have, stop. Bring the case to the owner with the entries. Otherwise run `homey app install` from `main`, confirm the device shows **Car data stream: Live**, and check the event log for the next poll.

  Still to look at: the event log for the first poll after the install (14:17 UTC or later) should show no `no data` entry.
