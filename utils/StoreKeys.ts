/**
 * Device Store Keys
 *
 * Centralized constants for all device store keys used throughout the application.
 * This prevents typos and makes refactoring easier.
 */

/**
 * Main device state cache (telematic data, VIN, drive train, etc.)
 */
export const STORE_KEY_DEVICE_STATE = 'deviceState';

/**
 * Last trip completion location (where previous trip ended, used as next trip start)
 */
export const STORE_KEY_LAST_TRIP_COMPLETE_LOCATION = 'lastTripCompleteLocation';

/**
 * Last trip completion mileage (where previous trip ended, used as next trip start)
 */
export const STORE_KEY_LAST_TRIP_COMPLETE_MILEAGE = 'lastTripCompleteMileage';

/**
 * Last known location with geofence info (Homey LocationType format)
 */
export const STORE_KEY_LAST_LOCATION = 'lastLocation';

/**
 * Client ID for BMW CarData API authentication
 */
export const STORE_KEY_CLIENT_ID = 'clientId';

/**
 * Container ID for telematic data access
 */
export const STORE_KEY_CONTAINER_ID = 'containerId';

/**
 * Time of the last real car data update (MQTT message or successful REST poll),
 * in epoch milliseconds. Cached state restored at startup does not count.
 */
export const STORE_KEY_LAST_DATA_UPDATE = 'lastCarDataUpdate';

/**
 * Persistent event log: Flow triggers fired and car data received (see utils/EventLog.ts)
 */
export const STORE_KEY_EVENT_LOG = 'eventLog';

/**
 * Whether the stream is shown as "No data": connected, but a REST poll showed the car uploaded
 * data the stream never delivered (boolean). Survives an app restart so a restart does not turn
 * No data into Live and back (see utils/StreamNoData.ts).
 */
export const STORE_KEY_STREAM_NO_DATA = 'streamNoData';

/**
 * Telematic item keys the stream has delivered at least once (string array). Only grows. The No
 * data check compares the REST poll with these items (see utils/StreamNoData.ts).
 */
export const STORE_KEY_STREAM_LEARNED_KEYS = 'streamLearnedKeys';
