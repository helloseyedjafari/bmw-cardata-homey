import { TelematicKey } from '../lib/types/TelematicKeys';
import { parseTimestampMs } from './CarDataFreshness';

/**
 * How far a polled value may be measured after the stream's baseline before the stream counts as
 * silent (milliseconds). A stream that is only a little behind the poll is not flagged.
 */
export const NO_DATA_GRACE_MS = 15 * 60 * 1000;

/**
 * How long the stream must stay down before "connected since" restarts (milliseconds).
 * Shorter outages, such as the hourly login renewal, keep the earlier connected-since time.
 */
export const STREAM_OUTAGE_RESET_MS = 5 * 60 * 1000;

/**
 * Items compared with the poll until the stream has delivered anything: the data items README
 * "Step 2" asks the owner to tick that the poll container also carries.
 *
 * Same order as the README table. `vehicle.body.flap.isLocked`, `vehicle.trip.segment.end.time`
 * and `vehicle.trip.segment.end.travelledDistance` are left out because the poll never returns them.
 */
export const DEFAULT_NO_DATA_KEYS: readonly string[] = [
  // Battery and charging
  TelematicKey.VEHICLE_DRIVETRAIN_BATTERYMANAGEMENT_HEADER,
  TelematicKey.VEHICLE_DRIVETRAIN_ELECTRICENGINE_CHARGING_STATUS,
  TelematicKey.VEHICLE_DRIVETRAIN_ELECTRICENGINE_CHARGING_TIMETOFULLYCHARGED,
  TelematicKey.VEHICLE_DRIVETRAIN_ELECTRICENGINE_KOMBIREMAININGELECTRICRANGE,
  TelematicKey.VEHICLE_DRIVETRAIN_LASTREMAININGRANGE,
  TelematicKey.VEHICLE_POWERTRAIN_ELECTRIC_BATTERY_STATEOFCHARGE_TARGET,
  TelematicKey.VEHICLE_BODY_CHARGINGPORT_STATUS,

  // Location and mileage
  TelematicKey.VEHICLE_CABIN_INFOTAINMENT_NAVIGATION_CURRENTLOCATION_LATITUDE,
  TelematicKey.VEHICLE_CABIN_INFOTAINMENT_NAVIGATION_CURRENTLOCATION_LONGITUDE,
  TelematicKey.VEHICLE_CABIN_INFOTAINMENT_NAVIGATION_CURRENTLOCATION_HEADING,
  TelematicKey.VEHICLE_VEHICLE_TRAVELLEDDISTANCE,

  // Doors, locks and windows
  TelematicKey.VEHICLE_CABIN_DOOR_STATUS,
  TelematicKey.VEHICLE_CABIN_DOOR_ROW1_DRIVER_ISOPEN,
  TelematicKey.VEHICLE_CABIN_DOOR_ROW1_PASSENGER_ISOPEN,
  TelematicKey.VEHICLE_CABIN_DOOR_ROW2_DRIVER_ISOPEN,
  TelematicKey.VEHICLE_CABIN_DOOR_ROW2_PASSENGER_ISOPEN,
  TelematicKey.VEHICLE_BODY_HOOD_ISOPEN,
  TelematicKey.VEHICLE_BODY_TRUNK_ISOPEN,
  TelematicKey.VEHICLE_CABIN_WINDOW_ROW1_DRIVER_STATUS,
  TelematicKey.VEHICLE_CABIN_WINDOW_ROW1_PASSENGER_STATUS,
  TelematicKey.VEHICLE_CABIN_WINDOW_ROW2_DRIVER_STATUS,
  TelematicKey.VEHICLE_CABIN_WINDOW_ROW2_PASSENGER_STATUS,

  // Climate
  TelematicKey.VEHICLE_VEHICLE_PRECONDITIONING_ACTIVITY,
  TelematicKey.VEHICLE_CABIN_HVAC_PRECONDITIONING_STATUS_COMFORTSTATE,

  // Tyres
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW1_WHEEL_LEFT_TIRE_PRESSURE,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW1_WHEEL_RIGHT_TIRE_PRESSURE,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW2_WHEEL_LEFT_TIRE_PRESSURE,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW2_WHEEL_RIGHT_TIRE_PRESSURE,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW1_WHEEL_LEFT_TIRE_PRESSURETARGET,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW1_WHEEL_RIGHT_TIRE_PRESSURETARGET,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW2_WHEEL_LEFT_TIRE_PRESSURETARGET,
  TelematicKey.VEHICLE_CHASSIS_AXLE_ROW2_WHEEL_RIGHT_TIRE_PRESSURETARGET,

  // Fuel
  TelematicKey.VEHICLE_DRIVETRAIN_FUELSYSTEM_LEVEL,
  TelematicKey.VEHICLE_DRIVETRAIN_FUELSYSTEM_REMAININGFUEL,

  // Service
  TelematicKey.VEHICLE_STATUS_CONDITIONBASEDSERVICESCOUNT,
];

/** `DEFAULT_NO_DATA_KEYS` as a set, built once for the per-poll lookups. */
const DEFAULT_NO_DATA_KEY_SET: ReadonlySet<string> = new Set(DEFAULT_NO_DATA_KEYS);

/** Inputs of one No data check, made after a successful poll. */
export interface NoDataCheck {
  /** Result of the REST poll: telematic key to data point (`{ timestamp, value }`). */
  polled: Record<string, unknown>;
  /** Item keys the stream has delivered at least once. Empty means "none yet": defaults apply. */
  learnedKeys: ReadonlySet<string>;
  /** Newest time the car measured any streamed item, or undefined when the stream delivered nothing. */
  streamDataTimeMs: number | undefined;
  /** When the stream last became live after an outage longer than `STREAM_OUTAGE_RESET_MS`. */
  connectedSinceMs: number;
  /** Current time in epoch milliseconds (injectable for tests). */
  now: number;
}

/**
 * What one No data check found.
 *
 * - `NO_DATA`: the poll shows the car uploaded data the stream should have delivered but did not.
 * - `STREAM_KEPT_UP`: the poll has data to compare, and the stream delivered it or was never due
 *   to (the newest compared item was measured within the grace period of the stream's baseline,
 *   or before it).
 * - `NOTHING_TO_COMPARE`: no compared item in the poll has a valid timestamp, so the poll says
 *   nothing about the stream either way.
 */
export type NoDataOutcome = 'NO_DATA' | 'STREAM_KEPT_UP' | 'NOTHING_TO_COMPARE';

/** Outcome of one No data check, with the numbers behind it for the event log. */
export interface NoDataVerdict {
  /** What the check found. Only `NO_DATA` is a reason to show No data. */
  outcome: NoDataOutcome;
  /** Newest time the car measured any compared item in the poll, or undefined when none had a valid timestamp. */
  pollTimeMs: number | undefined;
  /** Key of the compared item behind `pollTimeMs`. */
  newestItem: string | undefined;
  /** Stream time or connected-since, whichever is later: what the poll is measured against. */
  baselineMs: number;
}

/**
 * Decide whether a connected stream is silent while the car is still uploading data.
 *
 * Compares the newest time the car measured any item the stream is known to carry (the learned
 * keys, or `DEFAULT_NO_DATA_KEYS` until the stream has delivered anything) in the REST poll with
 * the stream's baseline: the later of the newest streamed measurement and the time the stream
 * (re)connected. When the poll is more than `NO_DATA_GRACE_MS` ahead, the stream missed an upload.
 * Data measured before the baseline never counts, and a poll time in the future is clamped to `now`
 * because BMW and Homey clocks can differ.
 *
 * @param check - Poll result, stream knowledge and clock (see `NoDataCheck`)
 * @returns Verdict with the outcome, the poll time, the item behind it and the baseline used
 */
export function evaluateStreamNoData(check: NoDataCheck): NoDataVerdict {
  const comparedKeys: ReadonlySet<string> =
    check.learnedKeys.size > 0 ? check.learnedKeys : DEFAULT_NO_DATA_KEY_SET;

  let pollTimeMs: number | undefined;
  let newestItem: string | undefined;
  for (const [key, point] of Object.entries(check.polled)) {
    if (!comparedKeys.has(key) || typeof point !== 'object' || point === null) {
      continue;
    }
    const parsed = parseTimestampMs((point as { timestamp?: unknown }).timestamp);
    if (parsed === undefined) {
      continue;
    }
    const measuredAt = Math.min(parsed, check.now);
    if (pollTimeMs === undefined || measuredAt > pollTimeMs) {
      pollTimeMs = measuredAt;
      newestItem = key;
    }
  }

  const baselineMs = Math.max(check.streamDataTimeMs ?? -Infinity, check.connectedSinceMs);

  let outcome: NoDataOutcome;
  if (pollTimeMs === undefined) {
    outcome = 'NOTHING_TO_COMPARE';
  } else if (pollTimeMs > baselineMs + NO_DATA_GRACE_MS) {
    outcome = 'NO_DATA';
  } else {
    outcome = 'STREAM_KEPT_UP';
  }

  return { outcome, pollTimeMs, newestItem, baselineMs };
}
