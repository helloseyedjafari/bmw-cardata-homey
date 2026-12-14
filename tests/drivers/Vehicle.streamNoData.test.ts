/**
 * Vehicle "No data" stream state tests
 *
 * Covers how the Vehicle sets and clears the `no_data` value of the `cardata_stream_state`
 * capability: the stream is connected, but a REST poll shows the car uploaded data the stream never
 * delivered (see utils/StreamNoData.ts for the rule itself).
 * - a poll sets No data, a stream message and turning streaming off clear it
 * - reconnects keep showing No data while the flag is set, and the flag survives an app restart
 * - connected-since only restarts after an outage longer than 5 minutes
 * - the items the stream delivered are learned and persisted
 */

jest.mock('geolocation-utils');
jest.mock('../../lib/streaming/MqttStreamClient');

import { Vehicle } from '../../drivers/Vehicle';
import { MqttStreamClient } from '../../lib/streaming/MqttStreamClient';
import type { ConnectionState } from '../../lib/streaming/IMqttClient';
import type { StreamMessage } from '../../lib/streaming/StreamMessage';
import { DriveTrainType } from '../../lib/types/DriveTrainType';
import { Capabilities } from '../../utils/Capabilities';
import { Flows } from '../../utils/Flows';
import { STORE_KEY_STREAM_LEARNED_KEYS, STORE_KEY_STREAM_NO_DATA } from '../../utils/StoreKeys';
import { createHomeyTimers, createMockedVehicle } from '../helpers/vehicleTestHelper';

interface FakeMqttClient {
  connect: jest.Mock;
  subscribe: jest.Mock;
  disconnect: jest.Mock;
  getConnectionState: jest.Mock;
  onConnect: jest.Mock;
  onDisconnect: jest.Mock;
  onError: jest.Mock;
  onReconnect: jest.Mock;
  onMessage: jest.Mock;
  onStateChange: jest.Mock;
  emitState: (state: ConnectionState) => void;
}

const NOW = new Date('2026-11-04T13:32:00Z');
const T0 = NOW.getTime();
const MINUTE = 60 * 1000;

/** An item the README default set contains (so it is compared before the stream delivered anything). */
const K = 'vehicle.vehicle.travelledDistance';
/** An item the README default set does not contain. */
const P = 'vehicle.electricalSystem.battery.stateOfCharge';
const TRUNK = 'vehicle.body.trunk.isOpen';

describe('Vehicle No data stream state', () => {
  let vehicle: Vehicle;
  let mockLogger: any;
  let mockSettings: any;
  let triggerCard: { trigger: jest.Mock };
  let eventLogRecord: jest.Mock;
  let clients: FakeMqttClient[];
  let connectImpl: jest.Mock;
  let capabilities: Map<string, unknown>;
  let store: Map<string, unknown>;

  const createFakeClient = (): FakeMqttClient => {
    let stateHandler: ((state: ConnectionState) => void) | undefined;
    // The real client starts out 'disconnected'
    let connectionState: ConnectionState = 'disconnected';
    const client: FakeMqttClient = {
      connect: jest.fn(() => connectImpl(client)),
      subscribe: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn().mockResolvedValue(undefined),
      getConnectionState: jest.fn(() => connectionState),
      onConnect: jest.fn(),
      onDisconnect: jest.fn(),
      onError: jest.fn(),
      onReconnect: jest.fn(),
      onMessage: jest.fn(),
      onStateChange: jest.fn((handler: (state: ConnectionState) => void) => {
        stateHandler = handler;
      }),
      emitState: (state) => {
        connectionState = state;
        stateHandler?.(state);
      },
    };
    return client;
  };

  /** Let all pending promise callbacks run (fake timers do not stop microtasks). */
  const settle = () => jest.advanceTimersByTimeAsync(0);

  const streamState = () => capabilities.get(Capabilities.CARDATA_STREAM_STATE);
  const streamStateWrites = () =>
    (vehicle.setCapabilityValue as jest.Mock).mock.calls
      .filter(([id]) => id === Capabilities.CARDATA_STREAM_STATE)
      .map(([, value]) => value);

  /** A connect() that succeeds and reports the states of a healthy client. */
  const connectsAndReports = (client: FakeMqttClient): Promise<void> => {
    client.emitState('connecting');
    client.emitState('connected');
    return Promise.resolve();
  };

  const setStreamingSettingInStore = (enabled: boolean) => {
    mockSettings.streamingEnabled = enabled;
  };

  /** Start the stream the way a healthy client does, and let the state changes through. */
  const connect = async () => {
    connectImpl.mockImplementation(connectsAndReports);
    await vehicle['initializeMqttStreaming']();
    await settle();
  };

  /** Move the (fake) clock to `minutes` after T0. */
  const setTime = (minutes: number) => jest.setSystemTime(new Date(T0 + minutes * MINUTE));

  /** ISO time `minutes` after T0. */
  const at = (minutes: number) => new Date(T0 + minutes * MINUTE).toISOString();

  /** Build a stream message carrying one value per key, all measured at `measuredAt`. */
  const streamMessage = (measuredAt: string, ...keys: string[]): StreamMessage =>
    ({
      vin: 'TEST_VIN_123',
      entityId: 'entity-1',
      topic: 'gcid/TEST_VIN_123',
      timestamp: measuredAt,
      data: Object.fromEntries(keys.map((key, i) => [key, { timestamp: measuredAt, value: i }])),
    }) as unknown as StreamMessage;

  const handleMessage = (message: StreamMessage) =>
    vehicle['handleMqttMessage']('gcid/TEST_VIN_123', message);

  /** Make the next REST poll return the given items, each with its measurement time. */
  const pollReturns = (items: Record<string, string>) => {
    (vehicle['_carDataClient'] as any).getRawTelematicData.mockResolvedValue(
      Object.fromEntries(
        Object.entries(items).map(([key, timestamp], i) => [key, { timestamp, value: i }])
      )
    );
  };

  const poll = () => vehicle['executePoll']();

  /**
   * Connect at T0, let the stream deliver K, then poll 40 minutes later with K measured 20 minutes
   * after T0: the poll shows an upload the stream missed.
   */
  const reachNoData = async () => {
    await connect();
    await handleMessage(streamMessage(at(0), K));
    setTime(40);
    pollReturns({ [K]: at(20) });
    await poll();
    await settle();
    expect(streamState()).toBe('no_data');
  };

  const streamEvents = () =>
    eventLogRecord.mock.calls.filter(([type]) => type === 'stream').map(([, details]) => details);

  /** Make writes of one store key fail, the way a full store does. */
  const failStoreWrites = (failingKey: string) => {
    (vehicle.setStoreValue as jest.Mock).mockImplementation((key: string, value: unknown) => {
      if (key === failingKey) {
        return Promise.reject(new Error('store is full'));
      }
      store.set(key, value);
      return Promise.resolve();
    });
  };

  const learnedKeyWrites = () =>
    (vehicle.setStoreValue as jest.Mock).mock.calls.filter(
      ([key]) => key === STORE_KEY_STREAM_LEARNED_KEYS
    );

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW });

    const result = createMockedVehicle();
    vehicle = result.vehicle;
    mockLogger = result.mocks.mockLogger;
    mockSettings = result.mocks.mockSettings;

    capabilities = new Map();
    store = new Map();
    clients = [];
    connectImpl = jest.fn().mockResolvedValue(undefined);
    triggerCard = { trigger: jest.fn().mockResolvedValue(undefined) };
    eventLogRecord = jest.fn();

    (MqttStreamClient as unknown as jest.Mock).mockImplementation(() => {
      const client = createFakeClient();
      clients.push(client);
      return client;
    });

    // Homey-managed timers: spies that delegate to the global timers, so fake timers drive them
    const timers = createHomeyTimers();
    vehicle.homey = {
      app: result.mocks.mockApp,
      version: '12.5.0',
      clock: { getTimezone: jest.fn().mockReturnValue('Europe/Amsterdam') },
      flow: { getDeviceTriggerCard: jest.fn().mockReturnValue(triggerCard) },
      setTimeout: jest.fn(timers.setTimeout),
      clearTimeout: jest.fn(timers.clearTimeout),
      setInterval: jest.fn(timers.setInterval),
      clearInterval: jest.fn(timers.clearInterval),
    } as any;

    vehicle.hasCapability = jest.fn((id: string) => capabilities.has(id));
    vehicle.addCapability = jest.fn((id: string) => {
      capabilities.set(id, null);
      return Promise.resolve();
    });
    vehicle.setCapabilityValue = jest.fn((id: string, value: unknown) => {
      capabilities.set(id, value);
      return Promise.resolve();
    });
    vehicle.getCapabilityValue = jest.fn((id: string) => capabilities.get(id)) as any;
    vehicle.getStoreValue = jest.fn((key: string) => store.get(key));
    vehicle.setStoreValue = jest.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve();
    });

    vehicle['stateManager'] = {
      updateFromMqttMessage: jest.fn(),
      updateFromApi: jest.fn().mockResolvedValue(undefined),
      getContainerId: jest.fn().mockReturnValue('container-1'),
      getClientId: jest.fn().mockReturnValue('client-1'),
      getDriveTrain: jest.fn().mockReturnValue(DriveTrainType.ELECTRIC),
      getLastLocation: jest.fn().mockReturnValue(null),
      getLastFlowTriggeredLocation: jest.fn().mockReturnValue(null),
    } as any;
    vehicle['_authProvider'] = { getAccessToken: jest.fn() } as any;
    vehicle['_carDataClient'] = {
      getRawTelematicData: jest.fn().mockResolvedValue({}),
    } as any;
    vehicle['eventLog'] = { record: eventLogRecord } as any;
  });

  afterEach(() => {
    vehicle['cancelStreamRetry']();
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  describe('setting No data', () => {
    it('should_showNoDataAndFireTrigger_when_pollProvesStreamMissedAnUpload', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));
      setTime(40);
      pollReturns({ [K]: at(20) });

      await poll();
      await settle();

      expect(streamState()).toBe('no_data');
      expect(vehicle.homey.flow.getDeviceTriggerCard).toHaveBeenCalledWith(
        Flows.STREAM_STATE_CHANGED
      );
      expect(triggerCard.trigger).toHaveBeenCalledWith(vehicle, { state: 'No data' }, {});
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(true);
      expect(eventLogRecord).toHaveBeenCalledWith(
        'stream',
        expect.objectContaining({ event: 'no data', newestItem: K })
      );
      expect(vehicle.isCarDataStreamLive()).toBe(false);
    });

    it('should_recordTimesAsIsoStrings_when_noDataSet', async () => {
      await reachNoData();

      expect(streamEvents()).toEqual([
        {
          event: 'no data',
          pollTime: at(20),
          streamTime: at(0),
          connectedSince: at(0),
          newestItem: K,
        },
      ]);
      expect(mockLogger.info).toHaveBeenCalledWith(expect.stringContaining('No data'));
    });

    it('should_recordNullStreamTime_when_streamDeliveredNothing', async () => {
      await connect();
      setTime(40);
      pollReturns({ [K]: at(20) });

      await poll();

      expect(streamEvents()).toEqual([
        expect.objectContaining({ event: 'no data', streamTime: null, connectedSince: at(0) }),
      ]);
    });

    it('should_stayLive_when_pollDataIsWithinGrace', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));
      setTime(40);
      pollReturns({ [K]: at(14) });

      await poll();
      await settle();

      expect(streamState()).toBe('connected');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBeUndefined();
      expect(streamEvents()).toEqual([]);
    });

    it('should_stayLive_when_pollBringsOnlyItemsTheStreamNeverCarried', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));
      setTime(40);
      // A README default item, but not one this stream delivered: the learned set replaces the defaults
      pollReturns({ [TRUNK]: at(20) });

      await poll();
      await settle();

      expect(streamState()).toBe('connected');
    });

    it('should_stayLive_when_streamDeliversOnlyOtherItemsOfTheSameUpload', async () => {
      // The owner unticked TRUNK later: it was learned, but the stream no longer carries it
      store.set(STORE_KEY_STREAM_LEARNED_KEYS, [K, TRUNK]);
      await connect();
      setTime(20);
      await handleMessage(streamMessage(at(20), K));
      setTime(40);
      pollReturns({ [TRUNK]: at(20) });

      await poll();
      await settle();

      // Any streamed item counts for the stream time, so the rest of the batch shows the stream is alive
      expect(streamState()).toBe('connected');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBeUndefined();
      expect(streamEvents()).toEqual([]);
    });

    it('should_useReadmeItems_when_streamDeliveredNothingYet', async () => {
      await connect();
      setTime(20);
      pollReturns({ [K]: at(20) });

      await poll();
      await settle();

      expect(streamState()).toBe('no_data');
    });

    it('should_notCheck_when_streamIsNotLive', async () => {
      await connect();
      clients[0].emitState('reconnecting');
      await settle();
      setTime(40);
      pollReturns({ [K]: at(20) });

      await poll();
      await settle();

      expect(streamStateWrites()).not.toContain('no_data');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBeUndefined();
    });

    it('should_notCountDataFromBeforeRestart_when_flagNotStored', async () => {
      await connect();
      setTime(20);
      pollReturns({ [K]: at(-10) });

      await poll();
      await settle();

      expect(streamState()).toBe('connected');
    });

    it('should_clampStreamTimeToNow_when_messageMeasuredInTheFuture', async () => {
      await connect();
      // BMW's clock runs ahead: the message claims to be measured two hours from now
      await handleMessage(streamMessage(at(120), K));
      setTime(40);
      pollReturns({ [K]: at(20) });

      await poll();
      await settle();

      expect(streamState()).toBe('no_data');
    });

    it('should_showNoData_when_flagCannotBePersisted', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));
      failStoreWrites(STORE_KEY_STREAM_NO_DATA);
      setTime(40);
      pollReturns({ [K]: at(20) });

      await expect(poll()).resolves.toBeUndefined();
      await settle();

      // The flag lives in memory even though it could not be persisted
      expect(streamState()).toBe('no_data');
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('store is full'));
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('clearing No data', () => {
    it('should_returnToLive_when_streamMessageArrivesDuringNoData', async () => {
      await reachNoData();
      triggerCard.trigger.mockClear();
      eventLogRecord.mockClear();

      await handleMessage(streamMessage(at(40), K));
      await settle();

      expect(streamState()).toBe('connected');
      expect(triggerCard.trigger).toHaveBeenCalledWith(vehicle, { state: 'Live' }, {});
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
      expect(eventLogRecord).toHaveBeenCalledWith('stream', {
        event: 'no data cleared',
        by: 'stream message',
        messageTime: at(40),
        items: 1,
      });
    });

    it('should_recordMessageTimeAndItemCount_when_streamMessageClearsNoData', async () => {
      await reachNoData();
      eventLogRecord.mockClear();

      // Measured 5 minutes ago, carrying two items
      await handleMessage(streamMessage(at(35), K, TRUNK));
      await settle();

      expect(streamEvents()).toEqual([
        { event: 'no data cleared', by: 'stream message', messageTime: at(35), items: 2 },
      ]);
    });

    it('should_clearOnlyOnce_when_messagesArriveTogetherDuringNoData', async () => {
      await reachNoData();
      triggerCard.trigger.mockClear();
      eventLogRecord.mockClear();

      await Promise.all([
        handleMessage(streamMessage(at(40), K)),
        handleMessage(streamMessage(at(40), K)),
      ]);
      await settle();

      expect(streamEvents()).toEqual([
        { event: 'no data cleared', by: 'stream message', messageTime: at(40), items: 1 },
      ]);
      expect(triggerCard.trigger).toHaveBeenCalledTimes(1);
    });

    it('should_clearFlagButStayReconnecting_when_messageArrivesWhileReconnecting', async () => {
      store.set(STORE_KEY_STREAM_NO_DATA, true);
      await connect();
      clients[0].emitState('reconnecting');
      await settle();
      expect(streamState()).toBe('reconnecting');

      // A late message of the client that is being replaced
      await handleMessage(streamMessage(at(1), K));
      await settle();

      expect(streamState()).toBe('reconnecting');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);

      // The next connected state shows Live: the flag is gone
      clients[0].emitState('connected');
      await settle();
      expect(streamState()).toBe('connected');
    });

    it('should_stayNoData_when_messageCarriesNoData', async () => {
      await reachNoData();

      await handleMessage(streamMessage(at(40)));
      await settle();

      expect(streamState()).toBe('no_data');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(true);
    });

    it('should_clearNoDataAndShowOff_when_streamingTurnedOff', async () => {
      await reachNoData();
      eventLogRecord.mockClear();

      setTime(41);
      await vehicle['stopMqttStreaming']();

      expect(streamState()).toBe('disabled');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
      expect(eventLogRecord).toHaveBeenCalledWith('stream', {
        event: 'no data cleared',
        by: 'streaming turned off',
      });

      // Turned back on within 5 minutes: starts fresh
      setStreamingSettingInStore(true);
      setTime(42);
      await connect();

      expect(streamState()).toBe('connected');

      // The upload that raised No data was measured before the toggle: it does not count again
      setTime(70);
      pollReturns({ [K]: at(20) });
      await poll();
      await settle();

      expect(streamState()).toBe('connected');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
    });

    it('should_notCountDataMeasuredWhileStreamingWasOff_when_turnedBackOnWithinFiveMinutes', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));

      setTime(20);
      await vehicle['stopMqttStreaming']();
      setStreamingSettingInStore(true);
      setTime(22);
      await connect();

      // The car uploaded while streaming was off: nothing the stream could have delivered
      setTime(40);
      pollReturns({ [K]: at(21) });
      await poll();
      await settle();

      expect(streamState()).toBe('connected');
      expect(streamEvents()).toEqual([]);
    });

    it('should_notCountDataMeasuredWhileStreamingWasOff_when_disabledAtInitAndTurnedBackOn', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));

      setTime(20);
      setStreamingSettingInStore(false);
      await vehicle['initializeMqttStreaming']();
      expect(streamState()).toBe('disabled');
      setStreamingSettingInStore(true);
      setTime(22);
      await connect();

      setTime(40);
      pollReturns({ [K]: at(21) });
      await poll();
      await settle();

      expect(streamState()).toBe('connected');
      expect(streamEvents()).toEqual([]);
    });

    it('should_stillDetectNoData_when_streamMissesAnUploadAfterBeingTurnedBackOn', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));

      setTime(20);
      await vehicle['stopMqttStreaming']();
      setStreamingSettingInStore(true);
      setTime(22);
      await connect();

      // Measured after the stream came back, more than 15 minutes later, and never delivered
      setTime(60);
      pollReturns({ [K]: at(40) });
      await poll();
      await settle();

      expect(streamState()).toBe('no_data');
    });

    it('should_clearNoDataAndShowOff_when_streamingDisabledAtInit', async () => {
      await reachNoData();
      eventLogRecord.mockClear();

      setStreamingSettingInStore(false);
      await vehicle['initializeMqttStreaming']();

      expect(streamState()).toBe('disabled');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
      expect(streamEvents()).toEqual([{ event: 'no data cleared', by: 'streaming turned off' }]);
    });

    it('should_recordNothing_when_streamingTurnedOffWithoutNoData', async () => {
      await connect();

      await vehicle['stopMqttStreaming']();

      expect(streamState()).toBe('disabled');
      expect(streamEvents()).toEqual([]);
      expect(store.has(STORE_KEY_STREAM_NO_DATA)).toBe(false);
    });
  });

  describe('while the No data flag is being written to the store', () => {
    /** Hold back writes of the No data flag until `release` is called; they land in order. */
    const holdFlagWrites = () => {
      const pending: Array<() => void> = [];
      (vehicle.setStoreValue as jest.Mock).mockImplementation((key: string, value: unknown) => {
        if (key !== STORE_KEY_STREAM_NO_DATA) {
          store.set(key, value);
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          pending.push(() => {
            store.set(key, value);
            resolve();
          });
        });
      });
      return {
        pendingCount: () => pending.length,
        release: () => pending.splice(0).forEach((land) => land()),
      };
    };

    /** Let a chain of awaits run as far as it can without a promise being resolved by the test. */
    const settleFully = async () => {
      for (let i = 0; i < 10; i++) {
        await settle();
      }
    };

    /** Connect, deliver K, then start a poll that proves the stream missed an upload. */
    const startDetectionWithSlowStore = async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));
      const flagWrites = holdFlagWrites();
      setTime(40);
      pollReturns({ [K]: at(20) });

      const polling = poll();
      await settleFully();
      // Detection has shown No data and is waiting for the store
      expect(streamState()).toBe('no_data');
      expect(flagWrites.pendingCount()).toBe(1);
      return { polling, flagWrites };
    };

    it('should_endLive_when_streamMessageArrivesWhileDetectionWritesFlag', async () => {
      const { polling, flagWrites } = await startDetectionWithSlowStore();

      const handling = handleMessage(streamMessage(at(40), K));
      await settleFully();
      // The message has already cleared the flag and shown Live, before any write has landed
      expect(streamState()).toBe('connected');

      flagWrites.release();
      await Promise.all([polling, handling]);
      await settleFully();

      expect(streamState()).toBe('connected');
      expect(vehicle['isStreamNoData']()).toBe(false);
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
      expect(streamEvents().map((details) => details.event)).toEqual([
        'no data',
        'no data cleared',
      ]);
    });

    it('should_showOffAtOnce_when_streamingTurnedOffWhileFlagIsBeingCleared', async () => {
      await reachNoData();
      const flagWrites = holdFlagWrites();

      const stopping = vehicle['stopMqttStreaming']();
      await settleFully();

      // Off is shown before the store answers, and the client is disconnected last
      expect(streamState()).toBe('disabled');
      expect(vehicle['isStreamNoData']()).toBe(false);
      expect(flagWrites.pendingCount()).toBe(1);
      expect(clients[0].disconnect).not.toHaveBeenCalled();

      flagWrites.release();
      await stopping;

      expect(clients[0].disconnect).toHaveBeenCalled();
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
    });

    it('should_showOffAtOnce_when_streamingDisabledAtInitWhileFlagIsBeingCleared', async () => {
      await reachNoData();
      const flagWrites = holdFlagWrites();
      setStreamingSettingInStore(false);

      const initializing = vehicle['initializeMqttStreaming']();
      await settleFully();

      expect(streamState()).toBe('disabled');
      expect(vehicle['isStreamNoData']()).toBe(false);
      expect(flagWrites.pendingCount()).toBe(1);

      flagWrites.release();
      await initializing;

      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
    });

    it('should_endReconnecting_when_connectionDropsWhileDetectionWritesFlag', async () => {
      const { polling, flagWrites } = await startDetectionWithSlowStore();

      clients[0].emitState('reconnecting');
      await settleFully();

      flagWrites.release();
      await polling;
      await settleFully();

      // The drop is not overwritten by the detection that was already under way
      expect(streamState()).toBe('reconnecting');
      expect(streamStateWrites().slice(-2)).toEqual(['no_data', 'reconnecting']);

      // The flag was set, so the reconnect reads No data and not Live
      clients[0].emitState('connected');
      await settleFully();
      expect(streamState()).toBe('no_data');
    });

    it('should_logTheStreamTimeOfTheCheck_when_streamMessageArrivesWhileDetectionWritesFlag', async () => {
      const { polling, flagWrites } = await startDetectionWithSlowStore();

      const handling = handleMessage(streamMessage(at(40), K));
      await settleFully();
      flagWrites.release();
      await Promise.all([polling, handling]);

      // The message that arrived afterwards must not leak into the entry of the check before it
      expect(streamEvents()[0]).toEqual(
        expect.objectContaining({ event: 'no data', streamTime: at(0), pollTime: at(20) })
      );
    });
  });

  describe('reconnects and restarts', () => {
    it('should_stayNoData_when_hourlyLoginRenewalReconnects', async () => {
      await reachNoData();

      clients[0].emitState('reconnecting');
      await settle();
      clients[0].emitState('connected');
      await settle();

      const writes = streamStateWrites();
      expect(writes.slice(-2)).toEqual(['reconnecting', 'no_data']);
      expect(writes.slice(writes.indexOf('no_data'))).not.toContain('connected');
      expect(streamState()).toBe('no_data');
    });

    it('should_keepConnectedSince_when_outageShorterThan5Minutes', async () => {
      await connect();
      await handleMessage(streamMessage(at(0), K));

      setTime(30);
      clients[0].emitState('reconnecting');
      await settle();
      jest.setSystemTime(new Date(T0 + 30 * MINUTE + 1000));
      clients[0].emitState('connected');
      await settle();

      setTime(50);
      pollReturns({ [K]: at(20) });
      await poll();
      await settle();

      expect(streamState()).toBe('no_data');
    });

    it('should_ignoreDataMeasuredDuringLongOutage', async () => {
      await connect();

      setTime(10);
      clients[0].emitState('reconnecting');
      await settle();
      setTime(40);
      clients[0].emitState('connected');
      await settle();

      setTime(50);
      pollReturns({ [K]: at(25) });
      await poll();
      await settle();

      expect(streamState()).toBe('connected');
    });

    it('should_showNoDataOnFirstConnect_when_flagStoredBeforeRestart', async () => {
      store.set(STORE_KEY_STREAM_NO_DATA, true);

      await connect();

      const writes = streamStateWrites();
      expect(writes).toContain('no_data');
      expect(writes).not.toContain('connected');
      expect(streamState()).toBe('no_data');
    });

    it('should_treatStoredFlagAsFalse_when_itIsNotTrue', async () => {
      store.set(STORE_KEY_STREAM_NO_DATA, 'true');

      await connect();

      expect(streamState()).toBe('connected');
    });

    it('should_returnToLiveAfterRestart_when_streamMessageArrivesWithStoredFlag', async () => {
      store.set(STORE_KEY_STREAM_NO_DATA, true);
      await connect();

      await handleMessage(streamMessage(at(1), K));
      await settle();

      expect(streamState()).toBe('connected');
      expect(store.get(STORE_KEY_STREAM_NO_DATA)).toBe(false);
    });
  });

  describe('learned items', () => {
    it('should_persistLearnedItems_when_streamDeliversNewKeys', async () => {
      await connect();

      await handleMessage(streamMessage(at(0), K));
      await handleMessage(streamMessage(at(1), K, TRUNK));
      await handleMessage(streamMessage(at(2), K));

      expect(new Set(store.get(STORE_KEY_STREAM_LEARNED_KEYS) as string[])).toEqual(
        new Set([K, TRUNK])
      );
      expect(learnedKeyWrites()).toHaveLength(2);
    });

    it('should_useStoredLearnedItems_when_restarted', async () => {
      // P is no README default item: only the stored learned set can make it count
      store.set(STORE_KEY_STREAM_LEARNED_KEYS, [P]);
      await connect();
      setTime(20);

      // K is a README default item, but the stream is known to carry P instead
      pollReturns({ [K]: at(20) });
      await poll();
      await settle();
      expect(streamState()).toBe('connected');

      pollReturns({ [P]: at(20) });
      await poll();
      await settle();
      expect(streamState()).toBe('no_data');
    });

    it('should_keepStreaming_when_learnedItemsCannotBePersisted', async () => {
      await connect();
      failStoreWrites(STORE_KEY_STREAM_LEARNED_KEYS);

      await expect(handleMessage(streamMessage(at(0), K))).resolves.toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('store is full'));
      expect(mockLogger.error).not.toHaveBeenCalled();

      // The stream time still counts: a poll within grace of it does not flag No data
      setTime(40);
      pollReturns({ [K]: at(14) });
      await poll();
      await settle();
      expect(streamState()).toBe('connected');
    });
  });
});
