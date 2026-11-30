/**
 * Platform-agnostic time-zone types, storage key and validation.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { I18nError } from './i18n-error';

const NUMERIC_OFFSET = /^[+\-\u2212]/;

/**
 * A user's time-zone choice: an IANA zone id, or `system` to defer to the
 * device.
 */
export type TimeZonePreference = 'system' | (string & {});

/**
 * The storage key for the persisted time-zone preference.
 */
export const TIME_ZONE_STORAGE_KEY = 'timeZone';

/**
 * Resolve a zone id to the identifier the runtime formats with, ignoring case
 * and accepting aliases. `Intl.supportedValuesOf('timeZone')` omits aliases, so
 * use it to build pickers, not to validate. Numeric offsets such as `+01:00`
 * are rejected, as they carry no daylight saving rules; named fixed-offset
 * zones such as `Etc/GMT+1` are accepted.
 *
 * @throws {I18nError} when the zone is empty, a numeric offset, or unknown to
 * the runtime
 */
export function resolveTimeZone(zone: string): string {
    if (zone === '' || NUMERIC_OFFSET.test(zone)) {
        throw new I18nError(`"${zone}" is not an IANA time zone`);
    }

    try {
        return new Intl.DateTimeFormat(undefined, { timeZone: zone }).resolvedOptions().timeZone;
    } catch (error) {
        throw new I18nError(`Time zone "${zone}" is not supported by this runtime`, { cause: error });
    }
}
