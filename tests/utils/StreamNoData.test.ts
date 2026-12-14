import { readFileSync } from 'fs';
import { join } from 'path';

import { ESSENTIAL_KEYS } from '../../lib/types/TelematicKeys';
import {
  DEFAULT_NO_DATA_KEYS,
  NO_DATA_GRACE_MS,
  NoDataCheck,
  STREAM_OUTAGE_RESET_MS,
  evaluateStreamNoData,
} from '../../utils/StreamNoData';

const T0 = Date.parse('2026-12-14T12:00:00Z');
const min = 60_000;

const K = 'vehicle.vehicle.travelledDistance';
const P = 'vehicle.electricalSystem.battery.stateOfCharge';

const point = (measuredAt: string | number) => ({
  timestamp: typeof measuredAt === 'number' ? new Date(measuredAt).toISOString() : measuredAt,
  value: 1,
});

/** A check where the stream delivered `K` at T0 and nothing else is known; override per test. */
const check = (overrides: Partial<NoDataCheck> = {}): NoDataCheck => ({
  polled: {},
  learnedKeys: new Set([K]),
  streamDataTimeMs: T0,
  connectedSinceMs: T0,
  now: T0 + 40 * min,
  ...overrides,
});

describe('StreamNoData', () => {
  describe('constants', () => {
    it('should_waitFifteenMinutesBeforeReportingNoData', () => {
      expect(NO_DATA_GRACE_MS).toBe(15 * min);
    });

    it('should_treatOutagesLongerThanFiveMinutesAsAReset', () => {
      expect(STREAM_OUTAGE_RESET_MS).toBe(5 * min);
    });
  });

  describe('evaluateStreamNoData', () => {
    it('should_reportNoData_when_comparedItemMeasuredMoreThanGraceAfterBaseline', () => {
      const verdict = evaluateStreamNoData(check({ polled: { [K]: point(T0 + 20 * min) } }));

      expect(verdict).toEqual({
        outcome: 'NO_DATA',
        pollTimeMs: T0 + 20 * min,
        newestItem: K,
        baselineMs: T0,
      });
    });

    it('should_notReportNoData_when_exactlyAtGrace', () => {
      const atGrace = evaluateStreamNoData(check({ polled: { [K]: point(T0 + 15 * min) } }));
      const justPastGrace = evaluateStreamNoData(
        check({ polled: { [K]: point(T0 + 15 * min + 1) } })
      );

      expect(atGrace.outcome).toBe('STREAM_KEPT_UP');
      expect(justPastGrace.outcome).toBe('NO_DATA');
    });

    it('should_notReportNoData_when_parkedCarPollRepeatsStreamedData', () => {
      const verdict = evaluateStreamNoData(
        check({ polled: { [K]: point(T0) }, now: T0 + 6 * 60 * min })
      );

      expect(verdict.outcome).toBe('STREAM_KEPT_UP');
      expect(verdict.pollTimeMs).toBe(T0);
    });

    it('should_ignoreItemsTheStreamNeverDelivered_when_learnedKeysExist', () => {
      const verdict = evaluateStreamNoData(check({ polled: { [P]: point(T0 + 40 * min) } }));

      expect(verdict.outcome).toBe('NOTHING_TO_COMPARE');
      expect(verdict.pollTimeMs).toBeUndefined();
      expect(verdict.newestItem).toBeUndefined();
    });

    it('should_useDefaultKeys_when_nothingLearned', () => {
      const base = { learnedKeys: new Set<string>(), streamDataTimeMs: undefined };

      const defaultItem = evaluateStreamNoData(
        check({ ...base, polled: { [K]: point(T0 + 20 * min) } })
      );
      const otherItem = evaluateStreamNoData(
        check({ ...base, polled: { [P]: point(T0 + 20 * min) } })
      );

      expect(defaultItem.outcome).toBe('NO_DATA');
      expect(otherItem.outcome).toBe('NOTHING_TO_COMPARE');
    });

    it('should_useConnectedSince_when_streamTimeIsOlderOrMissing', () => {
      const polled = { [K]: point(T0 + 10 * min) };

      const older = evaluateStreamNoData(check({ polled, streamDataTimeMs: T0 - 60 * min }));
      const missing = evaluateStreamNoData(check({ polled, streamDataTimeMs: undefined }));

      expect(older.outcome).toBe('STREAM_KEPT_UP');
      expect(older.baselineMs).toBe(T0);
      expect(missing.outcome).toBe('STREAM_KEPT_UP');
      expect(missing.baselineMs).toBe(T0);
    });

    it('should_useStreamTime_when_newerThanConnectedSince', () => {
      const verdict = evaluateStreamNoData(
        check({
          polled: { [K]: point(T0 + 40 * min) },
          streamDataTimeMs: T0 + 30 * min,
          now: T0 + 60 * min,
        })
      );

      expect(verdict.baselineMs).toBe(T0 + 30 * min);
      expect(verdict.outcome).toBe('STREAM_KEPT_UP');
    });

    it('should_notReportNoData_when_dataMeasuredBeforeConnectedSince', () => {
      const verdict = evaluateStreamNoData(check({ polled: { [K]: point(T0 - 30 * min) } }));

      expect(verdict.outcome).toBe('STREAM_KEPT_UP');
    });

    it('should_clampFutureTimestampsToNow_when_clocksDiffer', () => {
      const verdict = evaluateStreamNoData(
        check({ polled: { [K]: point(T0 + 60 * min) }, now: T0 + 10 * min })
      );

      expect(verdict.pollTimeMs).toBe(T0 + 10 * min);
      expect(verdict.outcome).toBe('STREAM_KEPT_UP');
    });

    it('should_keepTheFirstItem_when_severalFutureTimestampsClampToNow', () => {
      const other = 'vehicle.drivetrain.batteryManagement.header';
      const verdict = evaluateStreamNoData(
        check({
          learnedKeys: new Set([K, other]),
          polled: { [K]: point(T0 + 60 * min), [other]: point(T0 + 90 * min) },
          now: T0 + 10 * min,
        })
      );

      expect(verdict.pollTimeMs).toBe(T0 + 10 * min);
      expect(verdict.newestItem).toBe(K);
    });

    it('should_ignoreUnparseableTimestamps', () => {
      const verdict = evaluateStreamNoData(
        check({ polled: { [K]: { timestamp: 'foo 1', value: 1 } } })
      );

      expect(verdict.outcome).toBe('NOTHING_TO_COMPARE');
      expect(verdict.pollTimeMs).toBeUndefined();
    });

    it('should_haveNothingToCompare_when_pollIsEmpty', () => {
      const verdict = evaluateStreamNoData(check({ polled: {} }));

      expect(verdict.outcome).toBe('NOTHING_TO_COMPARE');
      expect(verdict.pollTimeMs).toBeUndefined();
      expect(verdict.newestItem).toBeUndefined();
      expect(verdict.baselineMs).toBe(T0);
    });

    it('should_tellStreamKeptUpFromNothingToCompare', () => {
      // A compared item measured before the baseline: there is something to compare, and it is fine
      const keptUp = evaluateStreamNoData(check({ polled: { [K]: point(T0 - 5 * min) } }));
      // Only an item the stream never carried: there is nothing to compare
      const nothing = evaluateStreamNoData(check({ polled: { [P]: point(T0 + 40 * min) } }));

      expect(keptUp.outcome).toBe('STREAM_KEPT_UP');
      expect(keptUp.pollTimeMs).toBe(T0 - 5 * min);
      expect(nothing.outcome).toBe('NOTHING_TO_COMPARE');
      expect(nothing.pollTimeMs).toBeUndefined();
    });

    it('should_pickTheNewestComparedItem_when_severalAreCompared', () => {
      const other = 'vehicle.drivetrain.batteryManagement.header';
      const verdict = evaluateStreamNoData(
        check({
          learnedKeys: new Set([K, other]),
          polled: {
            [K]: point(T0 + 20 * min),
            [other]: point(T0 + 25 * min),
            [P]: point(T0 + 35 * min),
          },
        })
      );

      expect(verdict.newestItem).toBe(other);
      expect(verdict.pollTimeMs).toBe(T0 + 25 * min);
    });

    it('should_ignoreMalformedPoints', () => {
      const verdict = evaluateStreamNoData(check({ polled: { [K]: null, [P]: 'text' } }));

      expect(verdict.outcome).toBe('NOTHING_TO_COMPARE');
      expect(verdict.pollTimeMs).toBeUndefined();
    });
  });

  describe('DEFAULT_NO_DATA_KEYS', () => {
    it('should_matchReadmeStep2ItemsThatThePollCarries', () => {
      const readme = readFileSync(join(__dirname, '../../README.md'), 'utf8');
      const step2 = readme.slice(readme.indexOf('### Step 2'), readme.indexOf('### Step 3'));
      const essential = new Set<string>(ESSENTIAL_KEYS);
      const expected = [...step2.matchAll(/`(vehicle\.[^`]+)`/g)]
        .map((match) => match[1])
        .filter((item) => essential.has(item));

      expect(expected).toHaveLength(35);
      expect([...DEFAULT_NO_DATA_KEYS].sort()).toEqual([...expected].sort());
    });

    it('should_onlyListEssentialKeys', () => {
      const essential = new Set<string>(ESSENTIAL_KEYS);

      for (const key of DEFAULT_NO_DATA_KEYS) {
        expect(essential.has(key)).toBe(true);
      }
    });
  });
});
