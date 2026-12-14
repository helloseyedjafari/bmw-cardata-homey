# Stream "No data" state: design

Date: 2026-12-14
Status: APPROVED 2026-12-14

## Why

From 10 Nov to 14 Dec 2026 the BMW CarData stream for the iX3 sent nothing, because its data selection in the BMW portal was empty. The app stayed connected and showed **Car data stream: Live** for 34 days, so nothing warned the owner. Conditions such as "the car is locked" quietly read a value from 10 Nov, and climate notifications arrived up to 30 minutes late from the half-hourly poll.

The owner wants a push notification whenever the stream stops working, so they can find out what is going on. A Homey flow (part 1, below) covers a stream that is down. This design is part 2: the app must notice a stream that is connected but delivers nothing, and stop calling it Live.

## Goals

- Detect "connected, but BMW sends nothing" within about an hour of the car uploading data the stream should have carried.
- Report it as a new stream state, **No data**, so that:
  - the device tile stops saying Live,
  - the existing **Car data stream changed** trigger fires, with the token `No data`,
  - the **Car data stream is / isn't live** condition reads "isn't live".
- Make the owner's alert flow (part 1) catch it with no changes to the flow.
- Return to **Live** as soon as a stream message really arrives.

## Non-goals

- Fixing the cause. The cause sits in the BMW portal (data selection) or on BMW's side. The app cannot change the data selection. Restarting the stream was considered and rejected: the app already reconnected every hour during those 34 days, and it did not help.
- Telling the owner which data items are missing from the selection. That would need knowledge of the selection, and the app does not have it.
- New flow cards. The existing trigger and condition carry the new state.

## Anti-goals: a failure even if the code works

- **False alarms for a parked car.** A parked car can send nothing for days while the stream is fine. Silence alone must never mean No data.
- **Flapping.** The app renews its BMW login about once an hour (a 0.5 s Reconnecting → Live blip, seen 313 times between 2 and 14 Dec). These blips must not reset or re-raise No data, and a stream in No data must not flip to Live and back every hour.
- **Alarms caused by data the stream was never asked to carry.** The poll container holds items (for example `vehicle.electricalSystem.battery.stateOfCharge`, the 12V battery) that the owner may not stream. A poll bringing such an item must not set No data.

## Approaches considered

- **A. New stream state "No data" (chosen by the owner).** It reuses the existing trigger, condition and tile, so the part 1 flow catches it unchanged. The capability value finally matches its documented meaning ("connected and delivering data").
- **B. Separate cards ("Stream stopped / started delivering data").** These leave the current states alone, but the tile would keep saying Live during an outage (what hid this one), and flows would need a second trigger. Rejected.
- **Restart the stream on detection.** Rejected, see Non-goals.

## Part 1: the alert flow (Homey configuration, not in this repo)

For context only: built on 14 Dec 2026 directly on the owner's Homey, in the Car folder, as three standard flows and the Yes/No variable **CarData stream alert sent**:

- **Car data stream check**: on **Car data stream changed**, if the stream isn't live, start **Car data stream alert** after 5 minutes with the new state as a tag.
- **Car data stream alert**: if the stream still isn't live and no alert has gone out yet, push "⚠️ The car data stream went "\<state\>" and still isn't live after 5 minutes." and set the variable.
- **Car data stream recovered**: on **Car data stream changed**, if the stream is live and an alert went out, push "✅ The car data stream is back to Live." and clear the variable.

The 5-minute wait absorbs the hourly login renewal. The variable stops repeat pushes during a long outage, including the hourly Reconnecting → No data blips described below.

## Part 2: the app change

### The new state

- Capability `cardata_stream_state` gets a sixth value: id `no_data`, title en "No data", nl "Geen data".
- `StreamState.NO_DATA = 'no_data'`, `STREAM_STATE_TITLES[NO_DATA] = 'No data'`. The capability JSON and the titles must stay in sync, as they do today.
- `isCarDataStreamLive()` stays `state === CONNECTED`, so No data reads as "isn't live" without further change.

### Detection rule

The car uploads a batch of values, the stream pushes that batch within seconds, and BMW also stores it for the REST poll. On 14 Dec, values the car re-sent while parked (location, mileage, climate activity) arrived on the stream together with the lock change. So when the poll shows the car uploaded something the stream has carried before, the stream should have delivered data from around that time too.

On every successful poll, while the shown state is **Live**:

1. Take the **compared items**: the poll's items that the stream has delivered at least once (the _learned items_, see below). Until the stream has delivered anything, use the default set instead: the README "Step 2" items that are also in the poll container.
2. **Poll time**: the newest time the car measured any compared item in this poll.
3. **Stream time**: the newest time the car measured any item the stream delivered (any item, not only compared ones). If the stream has delivered nothing yet, use the **connected-since** time instead.
4. **Connected-since**: when the stream last became Live after an outage longer than **5 minutes**. Shorter outages (the hourly renewal) don't reset it. Data measured while the stream was down doesn't count against it: if poll time is before connected-since, do nothing.
5. If poll time is later than **max(stream time, connected-since) + 15 minutes**, set the state to **No data**.

Why "any item" for stream time: if the owner later unticks one item, the stream still delivers the rest of each batch, so there is no alarm. Only a stream that delivers nothing from batches the car is known to have uploaded is flagged, which is exactly the empty-selection failure.

### Learned items

- A persisted set of item keys the stream has delivered (device store), updated from every stream message. It only grows.
- While it is empty, the README default set is used (rule step 1). This covers the empty-selection case from day one, and an upgrade where nothing was learned yet.

### Leaving No data

- Any stream message carrying data sets the state back to **Live** (the trigger fires with `Live`).
- Turning streaming off in the device settings clears No data (the state shows Off). Turning it back on starts fresh.

### Persistence and reconnects

- The No data flag and the learned items are persisted in the device store and written when they change. They change rarely: the learned items only grow.
- Stream time and connected-since live in memory only. An app restart counts as an outage longer than 5 minutes, so connected-since restarts at the first connection after a restart. Data measured before or during a restart therefore never counts against the stream. This is the cautious choice: it can only delay a detection, never cause a false one.
- While the flag is set, an MQTT `connected` shows **No data** instead of **Live**. Reconnecting, Off and Unavailable still show as themselves while the flag is set, so the hourly renewal reads Reconnecting → No data, never Live.
- After an app restart, the flag is read back, so a restart does not flip No data → Live → No data or raise a second alarm.

### Visibility for debugging

- The event log (`getEventLog`) gets a `stream` entry when No data is set, with poll time, stream time, connected-since and the newest compared item. It gets another entry when No data is cleared, saying which message cleared it.
- The app log (info level) says the same.

### Docs and texts

- README:
  - the stream states list gets **No data**: the stream is connected, but BMW sent nothing the car is known to have uploaded,
  - the trigger table row lists No data,
  - a troubleshooting entry: "Car data stream says No data": check the data selection in the BMW portal (step 2), press **Submit and initiate stream**, then lock or unlock the car.
- The hint of the **Car data stream is / isn't live** condition (en and nl) says No data counts as not live.
- `.homeychangelog.json` and the version: see Decisions.

### Tests

- Unit tests for the detection rule as a pure function: parked car, empty selection, unticked item, outage longer and shorter than 5 minutes, data measured during an outage, empty learned set using the defaults, clock skew (a data time in the future is clamped to now, as `resolveCarDataTimeMs` already does).
- Vehicle tests next to `tests/drivers/Vehicle.streamHealth.test.ts`:
  - a poll sets No data and fires the trigger with `No data`,
  - a stream message restores Live,
  - a reconnect during No data stays No data,
  - the flag survives a restart,
  - the condition reads "isn't live" during No data,
  - turning streaming off clears it.
- The existing capability/titles sync test and the flow card definition tests pass with the sixth value.

## Left to the builder

- Where the rule lives: a pure function, for example `utils/StreamSilence.ts`, is preferred over more logic in `Vehicle.ts`.
- Store key names and the exact throttle.
- How the README default set is kept as a constant (it should come from the same list the README documents).

The thresholds (15-minute grace, 5-minute outage) are this design's calls. Keep them as named constants.

## Decisions

- **Release version: 1.1.1** (owner's decision). Bump the version in `package.json`, `package-lock.json`, `.homeycompose/app.json` and the generated `app.json`, and add a new 1.1.1 entry to `.homeychangelog.json`. The 1.1.0 text stays as it is.
- **No App Store submission** (owner's decision). 1.1.1 is installed only on the owner's Homey (`homey app install`), after the replay below. Nothing is published.
- **Check the rule on real data before it goes on the Homey** (owner's decision). The detection rule assumes a working stream delivers part of every upload the poll later shows. That has been seen for one upload only, and the event log before 14 Dec covers only the outage. So:
  1. Build and test as above, merge to `main`, but don't install on the Homey yet.
  2. Once the event log holds at least one parked night and one drive with the working stream (from 14 Dec 17:25 UTC on), replay the rule against it. Use the logged poll and stream entries: the event log records the main items (location, mileage, battery, charging, range, climate), which are the README defaults the rule compares. The replay is a throwaway script, not part of the app.
  3. Install only if the replay raises no No data on a working stream. If it does, adjust the rule (thresholds or compared items) and replay again first.
- **No log-only release.** The replay replaces it.
