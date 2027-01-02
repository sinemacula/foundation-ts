/**
 * Unit and property tests for Retry-After field parsing.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseRetryAfter } from './retry-after';

/** Seven seconds before the example date every form below names. */
const NOW = Date.parse('1994-11-06T08:49:30Z');

/** The first instant of year 0000. */
const FIRST_NOW = Date.parse('0000-01-01T00:00:00Z');

/** The first instant of year 10000. */
const END_NOW = Date.parse('+010000-01-01T00:00:00Z');

/** Fifty years of 365 days, inside any 50 calendar years. */
const FIFTY_YEARS = 50 * 365 * 86_400_000;

/** The month names, from January. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** The abbreviated day names, from Sunday. */
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

/** The full day names, from Sunday. */
const LONG_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'] as const;

/** The example date in each of the three forms. */
const FORMS = [
    ['IMF-fixdate', 'Sun, 06 Nov 1994 08:49:37 GMT'],
    ['RFC 850', 'Sunday, 06-Nov-94 08:49:37 GMT'],
    ['asctime', 'Sun Nov  6 08:49:37 1994'],
] as const;

/**
 * Read an ISO 8601 UTC timestamp as epoch milliseconds.
 */
function at(iso: string): number {
    return Date.parse(iso);
}

/**
 * Zero-pad a field to a width.
 */
function pad(value: number, width = 2): string {
    return String(value).padStart(width, '0');
}

/**
 * Write an instant's time of day as `hh:mm:ss`.
 */
function timeOf(date: Date): string {
    return `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/**
 * Write an instant in the asctime form.
 */
function asctime(instant: number): string {
    const date = new Date(instant);
    const day = String(date.getUTCDate()).padStart(2, ' ');

    return `${DAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${day} ${timeOf(date)} ${pad(date.getUTCFullYear(), 4)}`;
}

/**
 * Write an instant in the RFC 850 form, keeping only the last two digits of its
 * year.
 */
function rfc850(instant: number): string {
    const date = new Date(instant);
    const year = pad(date.getUTCFullYear() % 100);

    return `${LONG_DAYS[date.getUTCDay()]}, ${pad(date.getUTCDate())}-${MONTHS[date.getUTCMonth()]}-${year} ${timeOf(date)} GMT`;
}

describe('parseRetryAfter', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    describe('delay-seconds', () => {
        it.each([
            ['0', 0],
            ['120', 120_000],
            ['007', 7_000],
            [' 120', 120_000],
            ['120 ', 120_000],
            ['\t120\t', 120_000],
            [' \t 5 \t ', 5_000],
            ['86400', 86_400_000],
        ])('reads %j as %s ms', (value, expected) => {
            expect(parseRetryAfter(value, NOW)).toBe(expected);
        });

        it('keeps a huge delay uncapped', () => {
            expect(parseRetryAfter(`1${'0'.repeat(300)}`, NOW)).toBe(1e303);
        });

        it('reads a delay too long to represent as Infinity', () => {
            expect(parseRetryAfter('9'.repeat(400), NOW)).toBe(Number.POSITIVE_INFINITY);
        });

        it.each([
            '-1',
            '+1',
            '1.5',
            '1e3',
            '0x10',
            '1 20',
            '',
            ' ',
            '\t \t',
            '120, 120',
            '120\n',
            '\r\n120',
            '120\r',
            '\u00a0120',
            '120\u3000',
            '\v120',
            '\u0661\u0662\u0660',
            'soon',
        ])('reads %j as malformed', value => {
            expect(parseRetryAfter(value, NOW)).toBeNull();
        });

        it.each([null, undefined])('reads an absent value (%s) as null', value => {
            expect(parseRetryAfter(value, NOW)).toBeNull();
        });
    });

    describe('HTTP-date', () => {
        it.each(FORMS)('waits until a future %s date', (_form, value) => {
            expect(parseRetryAfter(value, NOW)).toBe(7_000);
        });

        it.each(FORMS)('asks for no wait at a %s date that is now', (_form, value) => {
            expect(parseRetryAfter(value, at('1994-11-06T08:49:37Z'))).toBe(0);
        });

        it.each(FORMS)('asks for no wait at a past %s date', (_form, value) => {
            expect(parseRetryAfter(value, at('1994-11-06T08:50:00Z'))).toBe(0);
        });

        it.each(FORMS)('ignores spaces and tabs around a %s date', (_form, value) => {
            expect(parseRetryAfter(` \t${value}\t `, NOW)).toBe(7_000);
        });

        it.each([
            [0.25, 7_000],
            [0.75, 7_000],
            [999.75, 6_001],
        ])('rounds the wait up when now is %s ms past a whole millisecond', (late, expected) => {
            expect(parseRetryAfter('Sun, 06 Nov 1994 08:49:37 GMT', NOW + late)).toBe(expected);
        });

        it.each(MONTHS.map((month, index) => [month, index] as const))('reads the month %s', (month, index) => {
            const now = at('2000-01-01T00:00:00Z');
            const expected = Date.UTC(2000, index, 1) - now;

            expect(parseRetryAfter(`Sat, 01 ${month} 2000 00:00:00 GMT`, now)).toBe(expected);
            expect(parseRetryAfter(`Sat ${month}  1 00:00:00 2000`, now)).toBe(expected);
            expect(parseRetryAfter(`Saturday, 01-${month}-00 00:00:00 GMT`, now)).toBe(expected);
        });

        it.each(DAYS)('accepts the day name %s without checking it against the date', day => {
            expect(parseRetryAfter(`${day}, 06 Nov 1994 08:49:37 GMT`, NOW)).toBe(7_000);
            expect(parseRetryAfter(`${day} Nov  6 08:49:37 1994`, NOW)).toBe(7_000);
        });

        it.each(LONG_DAYS)('accepts the RFC 850 day name %s', day => {
            expect(parseRetryAfter(`${day}, 06-Nov-94 08:49:37 GMT`, NOW)).toBe(7_000);
        });

        it.each([
            ['the last second of a day', 'Sun, 06 Nov 1994 23:59:59 GMT', at('1994-11-06T23:59:59Z')],
            ['a leap second, into the next minute', 'Sun, 06 Nov 1994 08:49:60 GMT', at('1994-11-06T08:50:00Z')],
            ['a leap second, into the next year', 'Sat, 31 Dec 1994 23:59:60 GMT', at('1995-01-01T00:00:00Z')],
            ['the last day of April', 'Sat, 30 Apr 1994 00:00:00 GMT', at('1994-04-30T00:00:00Z')],
            ['29 February in a leap year', 'Thu, 29 Feb 1996 00:00:00 GMT', at('1996-02-29T00:00:00Z')],
            ['29 February in a leap century', 'Tue, 29 Feb 2000 00:00:00 GMT', at('2000-02-29T00:00:00Z')],
            ['a two-digit asctime day', 'Wed Nov 16 08:49:37 1994', at('1994-11-16T08:49:37Z')],
            ['a zero-padded asctime day', 'Sun Nov 06 08:49:37 1994', at('1994-11-06T08:49:37Z')],
        ])('reads %s', (_case, value, instant) => {
            const now = at('1994-01-01T00:00:00Z');

            expect(parseRetryAfter(value, now)).toBe(instant - now);
        });

        it.each([
            ['an IMF-fixdate in year 0000', 'Tue, 29 Feb 0000 00:00:00 GMT', at('0000-02-29T00:00:00Z')],
            ['an asctime date in year 0000', 'Tue Feb 29 00:00:00 0000', at('0000-02-29T00:00:00Z')],
            ['an IMF-fixdate in year 0099', 'Thu, 01 Jan 0099 00:00:00 GMT', at('0099-01-01T00:00:00Z')],
            ['an asctime date in year 0099', 'Thu Jan  1 00:00:00 0099', at('0099-01-01T00:00:00Z')],
            ['an IMF-fixdate in year 9999', 'Fri, 31 Dec 9999 23:59:59 GMT', at('9999-12-31T23:59:59Z')],
        ])('takes the year of %s literally', (_case, value, instant) => {
            expect(parseRetryAfter(value, FIRST_NOW)).toBe(instant - FIRST_NOW);
        });

        it.each([
            ['a lower-case day name', 'sun, 06 Nov 1994 08:49:37 GMT'],
            ['a lower-case month name', 'Sun, 06 nov 1994 08:49:37 GMT'],
            ['an upper-case month name', 'Sun, 06 NOV 1994 08:49:37 GMT'],
            ['a lower-case zone', 'Sun, 06 Nov 1994 08:49:37 gmt'],
            ['an unknown day name', 'Sud, 06 Nov 1994 08:49:37 GMT'],
            ['an unknown month name', 'Sun, 06 Nvm 1994 08:49:37 GMT'],
            ['a full day name in an IMF-fixdate', 'Sunday, 06 Nov 1994 08:49:37 GMT'],
            ['an abbreviated day name in an RFC 850 date', 'Sun, 06-Nov-94 08:49:37 GMT'],
            ['31 April', 'Sun, 31 Apr 1994 00:00:00 GMT'],
            ['29 February in a common year', 'Wed, 29 Feb 1995 00:00:00 GMT'],
            ['29 February in a common century', 'Thu, 29 Feb 1900 00:00:00 GMT'],
            ['day 00', 'Sun, 00 Nov 1994 08:49:37 GMT'],
            ['day 32', 'Sun, 32 Dec 1994 08:49:37 GMT'],
            ['hour 24', 'Sun, 06 Nov 1994 24:00:00 GMT'],
            ['minute 60', 'Sun, 06 Nov 1994 08:60:00 GMT'],
            ['second 61', 'Sun, 06 Nov 1994 08:49:61 GMT'],
            ['an RFC 850 date at hour 24', 'Sunday, 06-Nov-94 24:00:00 GMT'],
            ['an asctime date at minute 60', 'Sun Nov  6 08:60:00 1994'],
            ['a one-digit hour', 'Sun, 06 Nov 1994 8:49:37 GMT'],
            ['a one-digit IMF-fixdate day', 'Sun, 6 Nov 1994 08:49:37 GMT'],
            ['an unpadded one-digit asctime day', 'Sun Nov 6 08:49:37 1994'],
            ['a space-padded two-digit asctime day', 'Wed Nov  16 08:49:37 1994'],
            ['a missing zone', 'Sun, 06 Nov 1994 08:49:37'],
            ['a UTC zone', 'Sun, 06 Nov 1994 08:49:37 UTC'],
            ['a numeric zone', 'Sun, 06 Nov 1994 08:49:37 +0000'],
            ['an asctime date with a zone', 'Sun Nov  6 08:49:37 1994 GMT'],
            ['a missing comma', 'Sun 06 Nov 1994 08:49:37 GMT'],
            ['a doubled space', 'Sun,  06 Nov 1994 08:49:37 GMT'],
            ['a two-digit IMF-fixdate year', 'Sun, 06 Nov 94 08:49:37 GMT'],
            ['a four-digit RFC 850 year', 'Sunday, 06-Nov-1994 08:49:37 GMT'],
            ['a two-digit asctime year', 'Sun Nov  6 08:49:37 94'],
            ['trailing text', 'Sun, 06 Nov 1994 08:49:37 GMT later'],
            ['a trailing newline', 'Sun, 06 Nov 1994 08:49:37 GMT\n'],
            ['a leading carriage return', '\rSun, 06 Nov 1994 08:49:37 GMT'],
            ['two joined dates', 'Sun, 06 Nov 1994 08:49:37 GMT, Sun, 06 Nov 1994 08:49:37 GMT'],
            ['an ISO 8601 timestamp', '1994-11-06T08:49:37Z'],
        ])('reads %s as malformed', (_case, value) => {
            expect(parseRetryAfter(value, NOW)).toBeNull();
        });
    });

    describe('RFC 850 two-digit years', () => {
        /** Noon on 15 June 2027. */
        const midyear = at('2027-06-15T12:00:00Z');

        it.each([
            ['exactly 50 years ahead', 'Tuesday, 15-Jun-77 12:00:00 GMT', at('2077-06-15T12:00:00Z')],
            ['earlier in the 50th year ahead', 'Friday, 01-Jan-77 00:00:00 GMT', at('2077-01-01T00:00:00Z')],
            ['later in the 49th year ahead', 'Thursday, 31-Dec-76 23:59:59 GMT', at('2076-12-31T23:59:59Z')],
            ['later this year', 'Friday, 31-Dec-27 00:00:00 GMT', at('2027-12-31T00:00:00Z')],
        ])('reads a date %s in this century', (_case, value, instant) => {
            expect(parseRetryAfter(value, midyear)).toBe(instant - midyear);
        });

        it.each([
            ['a second past 50 years ahead', 'Tuesday, 15-Jun-77 12:00:01 GMT'],
            ['later in the 50th year ahead', 'Tuesday, 31-Dec-77 00:00:00 GMT'],
            ['in the 51st year ahead', 'Monday, 01-Jan-78 00:00:00 GMT'],
        ])('moves a date %s back a century, into the past', (_case, value) => {
            expect(parseRetryAfter(value, midyear)).toBe(0);
        });

        it('keeps a date earlier this year in this century, in the past', () => {
            expect(parseRetryAfter('Friday, 01-Jan-27 00:00:00 GMT', midyear)).toBe(0);
        });

        it('measures the window from a negative fractional now without moving it forward', () => {
            expect(parseRetryAfter('Wednesday, 01-Jan-20 00:00:00 GMT', -0.25)).toBe(0);
            expect(parseRetryAfter('Tuesday, 31-Dec-19 23:59:59 GMT', -0.25)).toBe(at('2019-12-31T23:59:59Z') + 1);
        });

        it('reads 00 as the next century late in a century', () => {
            const now = at('2099-06-01T00:00:00Z');

            expect(parseRetryAfter('Friday, 01-Jan-00 00:00:00 GMT', now)).toBe(at('2100-01-01T00:00:00Z') - now);
        });

        it('compares a 29 February now by its fields, in a year without one', () => {
            const now = at('2024-02-29T12:00:00Z');

            expect(parseRetryAfter('Wednesday, 28-Feb-74 23:59:59 GMT', now)).toBe(at('2074-02-28T23:59:59Z') - now);
            expect(parseRetryAfter('Thursday, 01-Mar-74 00:00:00 GMT', now)).toBe(0);
            expect(parseRetryAfter('Thursday, 29-Feb-74 00:00:00 GMT', now)).toBeNull();
        });

        it('resolves years before year 0050 when now is in year 0000', () => {
            expect(parseRetryAfter('Saturday, 01-Jan-50 00:00:00 GMT', FIRST_NOW)).toBe(
                at('0050-01-01T00:00:00Z') - FIRST_NOW,
            );
            expect(parseRetryAfter('Saturday, 01-Jan-51 00:00:00 GMT', FIRST_NOW)).toBe(0);
            expect(parseRetryAfter('Saturday, 01-Jan-94 00:00:00 GMT', FIRST_NOW)).toBe(0);
        });

        it('resolves years beyond 9999 when now is in year 9999', () => {
            const now = END_NOW - 1;

            expect(parseRetryAfter('Friday, 31-Dec-49 23:59:59 GMT', now)).toBe(at('+010049-12-31T23:59:59Z') - now);
            expect(parseRetryAfter('Saturday, 01-Jan-00 00:00:00 GMT', now)).toBe(END_NOW - now);
            expect(parseRetryAfter('Saturday, 01-Jan-50 00:00:00 GMT', now)).toBe(0);
        });
    });

    describe('the current time', () => {
        it('defaults to the system time when called', () => {
            vi.useFakeTimers({ now: NOW });

            expect(parseRetryAfter('Sun, 06 Nov 1994 08:49:37 GMT')).toBe(7_000);

            vi.advanceTimersByTime(2_000);

            expect(parseRetryAfter('Sun, 06 Nov 1994 08:49:37 GMT')).toBe(5_000);
        });

        it.each([
            ['the first instant of year 0000', FIRST_NOW],
            ['the last instant of year 9999', END_NOW - 1],
        ])('accepts %s', (_case, now) => {
            expect(parseRetryAfter('0', now)).toBe(0);
        });

        it.each([
            ['NaN', Number.NaN],
            ['Infinity', Number.POSITIVE_INFINITY],
            ['-Infinity', Number.NEGATIVE_INFINITY],
            ['before year 0000', FIRST_NOW - 1],
            ['the first instant of year 10000', END_NOW],
        ])('rejects %s, whatever the value', (_case, now) => {
            for (const value of ['120', 'Sun, 06 Nov 1994 08:49:37 GMT', 'soon', null, undefined]) {
                /**
                 * Parse the value against the invalid current time.
                 */
                const parse = (): number | null => parseRetryAfter(value, now);

                expect(parse).toThrow(RangeError);
                expect(parse).toThrow(
                    `The current time must be epoch milliseconds in years 0000 to 9999, got ${String(now)}.`,
                );
            }
        });
    });

    describe('properties', () => {
        /** Any instant on a whole second in years 0000 to 9999. */
        const instant = fc
            .date({ min: new Date(FIRST_NOW), max: new Date(END_NOW - 1), noInvalidDate: true })
            .map(date => Math.floor(date.getTime() / 1_000) * 1_000);

        /** Any valid current time. */
        const now = fc.double({ min: FIRST_NOW, max: END_NOW, maxExcluded: true, noNaN: true });

        /**
         * The wait the parser must return for an instant.
         */
        const waitUntil = (target: number, current: number): number => Math.max(0, Math.ceil(target - current));

        it('round-trips any IMF-fixdate', () => {
            fc.assert(
                fc.property(instant, now, (target, current) => {
                    expect(parseRetryAfter(new Date(target).toUTCString(), current)).toBe(waitUntil(target, current));
                }),
            );
        });

        it('round-trips any asctime date', () => {
            fc.assert(
                fc.property(instant, now, (target, current) => {
                    expect(parseRetryAfter(asctime(target), current)).toBe(waitUntil(target, current));
                }),
            );
        });

        it('round-trips any RFC 850 date inside its window', () => {
            const window = fc.record({
                current: fc.double({ min: FIRST_NOW + FIFTY_YEARS, max: END_NOW - FIFTY_YEARS, noNaN: true }),
                offset: fc.integer({ min: -FIFTY_YEARS / 1_000 + 1, max: FIFTY_YEARS / 1_000 }),
            });

            fc.assert(
                fc.property(window, ({ current, offset }) => {
                    const target = Math.floor(current / 1_000) * 1_000 + offset * 1_000;

                    expect(parseRetryAfter(rfc850(target), current)).toBe(waitUntil(target, current));
                }),
            );
        });

        it('reads any delay-seconds as its milliseconds', () => {
            fc.assert(
                fc.property(fc.stringMatching(/^\d{1,400}$/u), now, (seconds, current) => {
                    expect(parseRetryAfter(seconds, current)).toBe(Number(seconds) * 1_000);
                }),
            );
        });

        it('returns null, a whole number of milliseconds or Infinity for any value', () => {
            fc.assert(
                fc.property(fc.oneof(fc.string(), fc.string({ unit: 'binary' })), now, (value, current) => {
                    const wait = parseRetryAfter(value, current);

                    expect(
                        wait === null || wait === Number.POSITIVE_INFINITY || (Number.isInteger(wait) && wait >= 0),
                    ).toBe(true);
                }),
            );
        });
    });
});
