/**
 * Retry-After field parsing.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

/** The first instant of year 0000, in epoch milliseconds. */
const FIRST_NOW = -62_167_219_200_000;

/** The first instant of year 10000, in epoch milliseconds. */
const END_NOW = 253_402_300_800_000;

/** A leap year, so 29 February compares like any other day. */
const LEAP_YEAR = 2000;

/** The characters a field value may be padded with. */
const PADDING: ReadonlySet<string> = new Set([' ', '\t']);

/** Month names, indexed from zero as Date months are. */
const MONTHS: readonly string[] = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The abbreviated day names. */
const DAY_NAME = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';

/** The full day names of the RFC 850 form. */
const LONG_DAY_NAME = '(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)';

/** A month name, captured. */
const MONTH = `(${MONTHS.join('|')})`;

/** The hour, minute and second, captured. */
const TIME = String.raw`(\d{2}):(\d{2}):(\d{2})`;

/** A delay in whole seconds. */
const DELAY_SECONDS = /^\d+$/u;

/** The IMF-fixdate form, such as `Sun, 06 Nov 1994 08:49:37 GMT`. */
const IMF_FIXDATE = new RegExp(String.raw`^${DAY_NAME}, (\d{2}) ${MONTH} (\d{4}) ${TIME} GMT$`);

/** The obsolete RFC 850 form, such as `Sunday, 06-Nov-94 08:49:37 GMT`. */
const RFC_850_DATE = new RegExp(String.raw`^${LONG_DAY_NAME}, (\d{2})-${MONTH}-(\d{2}) ${TIME} GMT$`);

/** The obsolete asctime form, such as `Sun Nov  6 08:49:37 1994`. */
const ASCTIME_DATE = new RegExp(String.raw`^${DAY_NAME} ${MONTH} ( \d|\d{2}) ${TIME} (\d{4})$`);

/** A matched HTTP-date form: the whole field, then the six parts it captures. */
type DateMatch = readonly [string, string, string, string, string, string, string];

/** The calendar fields an HTTP-date names, in UTC. */
interface DateFields {
    /** The year, read literally. */
    readonly year: number;

    /** The month, from 0 for January. */
    readonly month: number;

    /** The day of the month. */
    readonly day: number;

    /** The hour. */
    readonly hour: number;

    /** The minute. */
    readonly minute: number;

    /** The second, 60 for a leap second. */
    readonly second: number;
}

/**
 * Read a Retry-After value as the wait it asks for: delay-seconds, or an
 * HTTP-date in any of the three forms recipients must accept, matched strictly
 * and measured against `now`. A past date asks for no wait, and a second of 60
 * rolls into the next minute. Bound the result before waiting on it.
 *
 * @param value - the field value, such as `error.headers['retry-after']`
 * @param now - the current time in epoch milliseconds, in years 0000 to 9999;
 * defaults to `Date.now()`
 * @returns the wait in milliseconds, rounded up and Infinity when too long to
 * represent, or null when the value is absent or malformed
 * @throws {RangeError} when `now` is not a time in years 0000 to 9999
 */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | null {
    if (!(now >= FIRST_NOW && now < END_NOW)) {
        throw new RangeError(`The current time must be epoch milliseconds in years 0000 to 9999, got ${String(now)}.`);
    }

    if (value === null || value === undefined) {
        return null;
    }

    const field = trimPadding(value);

    if (DELAY_SECONDS.test(field)) {
        return Number(field) * 1000;
    }

    const instant = parseHttpDate(field, now);

    return instant === null ? null : Math.max(0, Math.ceil(instant - now));
}

/**
 * Strip the spaces and tabs around a field value by scanning; a `[ \t]+$` regex
 * backtracks polynomially.
 */
function trimPadding(value: string): string {
    let start = 0;
    let end = value.length;

    while (PADDING.has(value.charAt(start))) {
        start += 1;
    }

    while (PADDING.has(value.charAt(end - 1))) {
        end -= 1;
    }

    return value.slice(start, end);
}

/**
 * Read an HTTP-date in any of its three forms as an instant.
 *
 * @param now - the current time, which a two-digit year is resolved against
 * @returns the instant in epoch milliseconds, or null when the field is not an
 * HTTP-date naming a real time
 */
function parseHttpDate(field: string, now: number): number | null {
    const fixdate = matchForm(IMF_FIXDATE, field);

    if (fixdate !== null) {
        const [, day, month, year, hour, minute, second] = fixdate;

        return toInstant(readFields(year, month, day, hour, minute, second));
    }

    const rfc850 = matchForm(RFC_850_DATE, field);

    if (rfc850 !== null) {
        const [, day, month, year, hour, minute, second] = rfc850;
        const fields = readFields(year, month, day, hour, minute, second);

        return toInstant({ ...fields, year: fullYear(fields, now) });
    }

    const asctime = matchForm(ASCTIME_DATE, field);

    if (asctime === null) {
        return null;
    }

    const [, month, day, hour, minute, second, year] = asctime;

    return toInstant(readFields(year, month, day, hour, minute, second));
}

/**
 * Match a field against an HTTP-date form, every one of whose groups takes part
 * in a match.
 */
function matchForm(form: RegExp, field: string): DateMatch | null {
    return form.exec(field) as DateMatch | null;
}

/**
 * Convert the captured parts of a matched HTTP-date into numeric fields.
 */
function readFields(
    year: string,
    month: string,
    day: string,
    hour: string,
    minute: string,
    second: string,
): DateFields {
    return {
        year: Number(year),
        month: MONTHS.indexOf(month),
        day: Number(day),
        hour: Number(hour),
        minute: Number(minute),
        second: Number(second),
    };
}

/**
 * Resolve an RFC 850 two-digit year to the latest year with those digits that
 * puts the date at most 50 calendar years after `now`.
 *
 * @param fields - the date, its year the two digits
 */
function fullYear(fields: DateFields, now: number): number {
    // A Date would truncate a negative fraction into the next millisecond.
    const current = Math.floor(now);
    const limit = new Date(current).getUTCFullYear() + 50;
    const year = fields.year + 100 * Math.floor((limit - fields.year) / 100);

    return year === limit && isLaterInYear(fields, current) ? year - 100 : year;
}

/**
 * Determine whether the fields' month, day and time fall after those of a whole
 * millisecond time, whatever the year.
 */
function isLaterInYear({ month, day, hour, minute, second }: DateFields, time: number): boolean {
    return Date.UTC(LEAP_YEAR, month, day, hour, minute, second) > new Date(time).setUTCFullYear(LEAP_YEAR);
}

/**
 * Convert calendar fields into an instant, rejecting a day the month lacks and
 * a time beyond 23:59:60.
 *
 * @returns the instant in epoch milliseconds, or null when the fields name no
 * real time
 */
function toInstant({ year, month, day, hour, minute, second }: DateFields): number | null {
    if (hour > 23 || minute > 59 || second > 60) {
        return null;
    }

    const date = new Date(0);

    // Date.UTC would read years 0 to 99 as 1900 to 1999.
    date.setUTCFullYear(year, month, day);

    if (date.getUTCDate() !== day) {
        return null;
    }

    return date.setUTCHours(hour, minute, second);
}
