/**
 * Clock and numeric date format preferences.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { isRecord } from '../support/is-record';

const HOUR_CYCLES: readonly unknown[] = ['auto', 'h12', 'h23'];

const ORDERS: readonly unknown[] = ['mdy', 'dmy', 'ymd'];

const SEPARATORS: readonly unknown[] = ['/', '.', '-'];

/**
 * The clock: `auto` keeps the locale's, `h12` and `h23` override it. Apply an
 * override as the Intl `hourCycle` option with `hour12` removed, since `hour12`
 * takes precedence over it.
 */
export type HourCyclePreference = 'auto' | 'h12' | 'h23';

/**
 * A selectable order of the day, month and year in a numeric date.
 */
export type NumericDateOrder = 'mdy' | 'dmy' | 'ymd';

/**
 * A selectable separator between the fields of a numeric date.
 */
export type NumericDateSeparator = '/' | '.' | '-';

/**
 * An explicit numeric date format.
 */
export interface NumericDateFormat {
    /** The field order. */
    readonly order: NumericDateOrder;

    /** The separator between fields. */
    readonly separator: NumericDateSeparator;
}

/**
 * The numeric date format: `auto` follows the locale, or an explicit format.
 */
export type NumericDatePreference = 'auto' | NumericDateFormat;

/**
 * The format preferences, each stored as chosen, never as what it resolved to.
 */
export interface FormatPreferences {
    /** The clock. */
    readonly hourCycle: HourCyclePreference;

    /** The numeric date format. */
    readonly numericDate: NumericDatePreference;
}

export const FORMAT_PREFERENCES_STORAGE_KEY = 'formatPreferences';

export const DEFAULT_FORMAT_PREFERENCES: FormatPreferences = Object.freeze({ hourCycle: 'auto', numericDate: 'auto' });

/**
 * Determine whether a value is an hour-cycle preference.
 */
export function isHourCyclePreference(value: unknown): value is HourCyclePreference {
    return HOUR_CYCLES.includes(value);
}

/**
 * Determine whether a value is a numeric date preference: `auto`, or an object
 * with exactly a supported order and separator.
 */
export function isNumericDatePreference(value: unknown): value is NumericDatePreference {
    if (value === 'auto') {
        return true;
    }

    if (!isRecord(value) || Object.keys(value).sort().join() !== 'order,separator') {
        return false;
    }

    return ORDERS.includes(value['order']) && SEPARATORS.includes(value['separator']);
}
