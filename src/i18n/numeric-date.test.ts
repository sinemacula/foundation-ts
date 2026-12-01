/**
 * Unit tests for numeric-date.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NumericDatePreference } from './format-preferences';
import { I18nError } from './i18n-error';
import {
    formatNumericDate,
    parseNumericDate,
    resolveNumericDateShape,
    type CalendarDate,
    type NumericDateShape,
} from './numeric-date';

const ASCII = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'];

const DATE: CalendarDate = { year: 2026, month: 3, day: 4 };

/**
 * Build a shape by hand.
 */
function shape(overrides: Partial<NumericDateShape> = {}): NumericDateShape {
    return { order: 'dmy', literals: ['', '/', '/', ''], dayDigits: 2, monthDigits: 2, digits: ASCII, ...overrides };
}

/**
 * Read every space separator as a space, since runtimes differ in which one a
 * locale uses.
 */
function spaced(text: string): string {
    return text.replace(/\p{Zs}/gu, ' ');
}

/**
 * Copy entries with one index left as a hole.
 */
function sparse(entries: readonly string[], hole: number): string[] {
    const copy = new Array<string>(entries.length);

    entries.forEach((entry, index) => {
        if (index !== hole) {
            copy[index] = entry;
        }
    });

    return copy;
}

/**
 * Build formatted parts from comma-separated "type value" pairs.
 */
function parts(spec: string): Intl.DateTimeFormatPart[] {
    return spec.split(', ').map(pair => {
        const [type, value] = pair.split(' ');

        return { type, value } as Intl.DateTimeFormatPart;
    });
}

/**
 * Format the date in a locale's shape under a preference.
 */
function format(locale: string, pref: NumericDatePreference = 'auto', date: CalendarDate = DATE): string {
    return formatNumericDate(date, resolveNumericDateShape(locale, pref));
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('numeric-date', () => {
    describe('resolveNumericDateShape', () => {
        it.each([
            ['en-US', 'mdy', ['', '/', '/', ''], 1, 1],
            ['es-US', 'dmy', ['', '/', '/', ''], 1, 1],
            ['en-GB', 'dmy', ['', '/', '/', ''], 2, 2],
            ['bg', 'dmy', ['', '.', '.', ' г.'], 1, 2],
            ['ko', 'ymd', ['', '. ', '. ', '.'], 1, 1],
            ['sv', 'ymd', ['', '-', '-', ''], 2, 2],
        ])('takes the %s shape from the runtime under auto', (locale, order, literals, dayDigits, monthDigits) => {
            const resolved = resolveNumericDateShape(locale, 'auto');

            expect({ ...resolved, literals: resolved.literals.map(spaced) }).toEqual({
                order,
                literals,
                dayDigits,
                monthDigits,
                digits: ASCII,
            });
        });

        it('keeps bidirectional marks in auto literals', () => {
            expect(resolveNumericDateShape('ar-EG', 'auto').literals).toEqual(['', '‏/', '‏/', '']);
        });

        it.each([
            ['ar-EG', '٠١٢٣٤٥٦٧٨٩'],
            ['fa', '۰۱۲۳۴۵۶۷۸۹'],
            ['zh-u-nu-hanidec', '〇一二三四五六七八九'],
            ['en-u-nu-mathbold', '𝟎𝟏𝟐𝟑𝟒𝟓𝟔𝟕𝟖𝟗'],
        ])('takes %s digits by code point', (locale, digits) => {
            expect(resolveNumericDateShape(locale, 'auto').digits).toEqual(Array.from(digits));
        });

        it('takes the digits of the date formatter numbering system', () => {
            vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
                numberingSystem: 'arab',
            } as Intl.ResolvedDateTimeFormatOptions);

            expect(resolveNumericDateShape('en', { order: 'dmy', separator: '/' }).digits).toEqual(
                Array.from('٠١٢٣٤٥٦٧٨٩'),
            );
        });

        it('uses the Gregorian calendar whatever the locale calendar', () => {
            expect(format('th-TH')).toBe('4/3/2026');
            expect(format('en-US-u-ca-japanese')).toBe('3/4/2026');
        });

        it('builds an explicit shape with padded fields and locale digits', () => {
            expect(resolveNumericDateShape('ar-EG', { order: 'ymd', separator: '.' })).toEqual({
                order: 'ymd',
                literals: ['', '.', '.', ''],
                dayDigits: 2,
                monthDigits: 2,
                digits: Array.from('٠١٢٣٤٥٦٧٨٩'),
            });
        });

        it('drops a locale suffix from an explicit shape', () => {
            expect(format('bg', { order: 'dmy', separator: '/' })).toBe('04/03/2026');
        });

        it.each(['auto', { order: 'mdy', separator: '-' }] as const)('deeply freezes the shape under %s', pref => {
            const resolved = resolveNumericDateShape('en-US', pref);

            expect(Object.isFrozen(resolved)).toBe(true);
            expect(Object.isFrozen(resolved.literals)).toBe(true);
            expect(Object.isFrozen(resolved.digits)).toBe(true);
        });

        it('rejects an invalid locale with the cause', () => {
            expect(() => resolveNumericDateShape('en_US', 'auto')).toThrow(
                new I18nError('Locale "en_US" is not supported by this runtime'),
            );
            expect(() => resolveNumericDateShape('en_US', 'auto')).toThrow(
                expect.objectContaining({ cause: expect.any(RangeError) }) as Error,
            );
        });

        it.each(['locale', { order: 'ydm', separator: '/' }, { order: 'dmy', separator: ' ' }])(
            'rejects the unsupported preference %j',
            pref => {
                expect(() => resolveNumericDateShape('en', pref as NumericDatePreference)).toThrow(
                    new I18nError('Unsupported numeric date preference'),
                );
            },
        );

        it.each([
            ['an unknown part', 'day 4, literal /, month 3, literal /, year 2026, era AD'],
            ['a repeated field', 'day 4, literal /, day 4, literal /, month 3, literal /, year 2026'],
            ['a missing field', 'day 4, literal /, month 3'],
            ['a non-numeric field', 'day 4, literal /, month Mar, literal /, year 2026'],
            ['a field naming another value', 'day 4, literal /, month 4, literal /, year 2026'],
            ['a three-digit day', 'day 004, literal /, month 3, literal /, year 2026'],
            ['a three-digit month', 'day 4, literal /, month 003, literal /, year 2026'],
            ['a two-digit year', 'day 4, literal /, month 3, literal /, year 26'],
            ['a zero-padded year', 'day 4, literal /, month 3, literal /, year 02026'],
            ['a signed field', 'day +4, literal /, month 3, literal /, year 2026'],
            ['a decimal field', 'day 4.0, literal /, month 3, literal /, year 2026'],
            ['fields with nothing between them', 'day 4, month 3, literal /, year 2026'],
            ['a digit in a literal', 'day 4, literal 1, month 3, literal /, year 2026'],
        ])('rejects an auto pattern with %s', (_, spec) => {
            vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockReturnValue(parts(spec));

            expect(() => resolveNumericDateShape('xx', 'auto')).toThrow(
                new I18nError('Locale "xx" has no numeric Gregorian date shape'),
            );
            expect(() => resolveNumericDateShape('xx', { order: 'dmy', separator: '/' })).not.toThrow();
        });

        it('joins adjacent literals', () => {
            vi.spyOn(Intl.DateTimeFormat.prototype, 'formatToParts').mockReturnValue([
                { type: 'literal', value: '(' },
                { type: 'literal', value: '[' },
                { type: 'year', value: '2026' },
                { type: 'literal', value: '/' },
                { type: 'day', value: '04' },
                { type: 'literal', value: '/' },
                { type: 'month', value: '3' },
                { type: 'literal', value: ']' },
                { type: 'literal', value: ')' },
            ]);

            expect(resolveNumericDateShape('en', 'auto')).toMatchObject({
                order: 'ydm',
                literals: ['([', '/', '/', '])'],
                dayDigits: 2,
                monthDigits: 1,
            });
        });

        it.each([
            ['repeat a digit', Array.from('٠٠٢٣٤٥٦٧٨٩')],
            ['span two code points', ['10', '1', '2', '3', '4', '5', '6', '7', '8', '9']],
        ])('rejects digits that %s', (_, digits) => {
            vi.spyOn(Intl, 'NumberFormat').mockImplementation(
                /** A number format writing the stubbed digits. */
                class {
                    /**
                     * Write a digit from the stubbed set.
                     */
                    format(value: number): string {
                        return digits[value] ?? '';
                    }
                } as unknown as typeof Intl.NumberFormat,
            );

            expect(() => resolveNumericDateShape('en', 'auto')).toThrow(
                new I18nError('Locale "en" has no decimal digits'),
            );
        });
    });

    describe('formatNumericDate', () => {
        it.each([
            ['en-US', '3/4/2026'],
            ['en-GB', '04/03/2026'],
            ['de', '4.3.2026'],
            ['bg', '4.03.2026 г.'],
            ['hu', '2026. 03. 04.'],
            ['ja', '2026/3/4'],
            ['ar-EG', '٤‏/٣‏/٢٠٢٦'],
            ['ne', '२०२६-०३-०४'],
        ])('writes %s under auto', (locale, expected) => {
            expect(spaced(format(locale))).toBe(expected);
        });

        it.each([
            [{ order: 'mdy', separator: '/' }, '03/04/2026'],
            [{ order: 'dmy', separator: '.' }, '04.03.2026'],
            [{ order: 'ymd', separator: '-' }, '2026-03-04'],
        ] as const)('writes the explicit %j', (pref, expected) => {
            expect(format('en-US', pref)).toBe(expected);
        });

        it.each([
            [{ year: 1, month: 1, day: 1 }, '01/01/0001'],
            [{ year: 99, month: 12, day: 31 }, '31/12/0099'],
            [{ year: 9999, month: 12, day: 31 }, '31/12/9999'],
            [{ year: 2024, month: 2, day: 29 }, '29/02/2024'],
            [{ year: 2000, month: 2, day: 29 }, '29/02/2000'],
            [{ year: 2026, month: 11, day: 30 }, '30/11/2026'],
        ])('pads the year to four digits for %j', (date, expected) => {
            expect(formatNumericDate(date, shape())).toBe(expected);
        });

        it.each([
            ['year 0', { year: 0, month: 1, day: 1 }],
            ['year 10000', { year: 10000, month: 1, day: 1 }],
            ['month 0', { year: 2026, month: 0, day: 1 }],
            ['month 13', { year: 2026, month: 13, day: 1 }],
            ['day 0', { year: 2026, month: 1, day: 0 }],
            ['31 April', { year: 2026, month: 4, day: 31 }],
            ['32 January', { year: 2026, month: 1, day: 32 }],
            ['29 February in a common year', { year: 2026, month: 2, day: 29 }],
            ['29 February in a common century', { year: 1900, month: 2, day: 29 }],
            ['a fractional day', { year: 2026, month: 1, day: 1.5 }],
            ['a NaN year', { year: Number.NaN, month: 1, day: 1 }],
        ])('rejects %s', (_, date) => {
            expect(() => formatNumericDate(date, shape())).toThrow(
                new I18nError('Not a Gregorian date from year 1 to 9999'),
            );
        });
    });

    describe('parseNumericDate', () => {
        it.each([
            ['en-US', '3/4/2026'],
            ['en-US', '03/04/2026'],
            ['en-GB', '4/3/2026'],
            ['bg', '04.3.2026 г.'],
            ['ko', '2026. 03. 04.'],
            ['ar-EG', '٤/٣/٢٠٢٦'],
            ['ar-EG', '4‏/3‏/2026'],
            ['ar-EG', '٤/3/٢0٢6'],
            ['hu', '2026. 03. 04.'],
        ])('reads %s %s', (locale, text) => {
            expect(parseNumericDate(text, resolveNumericDateShape(locale, 'auto'))).toEqual(DATE);
        });

        it('returns a frozen date', () => {
            expect(Object.isFrozen(parseNumericDate('04/03/2026', shape()))).toBe(true);
        });

        it.each([
            ['the other order', '03/04/2026', { year: 2026, month: 4, day: 3 }],
            ['a leap day', '29/02/2024', { year: 2024, month: 2, day: 29 }],
            ['a leap century', '29/02/2000', { year: 2000, month: 2, day: 29 }],
            ['the first year', '01/01/0001', { year: 1, month: 1, day: 1 }],
            ['year 99', '31/12/0099', { year: 99, month: 12, day: 31 }],
            ['the last year', '31/12/9999', { year: 9999, month: 12, day: 31 }],
        ])('reads %s', (_, text, expected) => {
            expect(parseNumericDate(text, shape())).toEqual(expected);
        });

        it.each([
            ['a two-digit year', '04/03/26'],
            ['a five-digit year', '04/03/02026'],
            ['a three-digit day', '004/03/2026'],
            ['year 0', '04/03/0000'],
            ['an impossible day', '31/04/2026'],
            ['a common-year leap day', '29/02/2026'],
            ['a common-century leap day', '29/02/1900'],
            ['month 13', '04/13/2026'],
            ['day 0', '00/03/2026'],
            ['another separator', '04-03-2026'],
            ['mixed separators', '04/03.2026'],
            ['leading text', 'x04/03/2026'],
            ['trailing text', '04/03/2026x'],
            ['a trailing newline', '04/03/2026\n'],
            ['surrounding spaces', ' 04/03/2026'],
            ['an empty string', ''],
            ['a missing field', '04/2026'],
            ['digits from another script', '٠٤/٠٣/٢٠٢٦'],
            ['a sign', '+4/03/2026'],
        ])('rejects %s', (_, text) => {
            expect(parseNumericDate(text, shape())).toBeNull();
        });

        it('requires a locale suffix', () => {
            expect(parseNumericDate('4.03.2026', resolveNumericDateShape('bg', 'auto'))).toBeNull();
        });

        it('treats literal text as text, not as a pattern', () => {
            const dotted = shape({ literals: ['', '.', '.', ''] });

            expect(parseNumericDate('04x03x2026', dotted)).toBeNull();
            expect(parseNumericDate('04.03.2026', dotted)).toEqual(DATE);
        });

        it.each([
            'en-US',
            'en-GB',
            'de',
            'bg',
            'ko',
            'hu',
            'ja',
            'zh-TW',
            'ar-EG',
            'fa',
            'ne',
            'sv',
            'fr-CA',
            'lv',
            'zh-u-nu-hanidec',
            'en-u-nu-mathbold',
        ])('round-trips %s across years 1 to 9999', locale => {
            const shapes = [
                resolveNumericDateShape(locale, 'auto'),
                resolveNumericDateShape(locale, { order: 'ymd', separator: '.' }),
            ];
            const dates = [
                { year: 1, month: 1, day: 1 },
                { year: 99, month: 9, day: 9 },
                { year: 2024, month: 2, day: 29 },
                { year: 9999, month: 12, day: 31 },
            ];

            for (const resolved of shapes) {
                for (const date of dates) {
                    expect(parseNumericDate(formatNumericDate(date, resolved), resolved)).toEqual(date);
                }
            }
        });
    });

    describe('shape validation', () => {
        it.each([
            ['an unknown order', shape({ order: 'dd' as NumericDateShape['order'] })],
            ['three literals', shape({ literals: ['', '/', '/'] as unknown as NumericDateShape['literals'] })],
            ['a non-string literal', shape({ literals: ['', '/', '/', 1] as unknown as NumericDateShape['literals'] })],
            ['a day width of 3', shape({ dayDigits: 3 as 2 })],
            ['a month width of 0', shape({ monthDigits: 0 as 2 })],
            ['nine digits', shape({ digits: ASCII.slice(1) })],
            ['eleven digits', shape({ digits: [...Array.from('٠١٢٣٤٥٦٧٨٩'), '٠'] })],
            ['a missing digit', shape({ digits: sparse(ASCII, 0) })],
            ['a non-string digit', shape({ digits: [0, ...ASCII.slice(1)] as unknown as string[] })],
            [
                'a missing literal',
                shape({ literals: sparse(['', '/', '/', ''], 3) as unknown as NumericDateShape['literals'] }),
            ],
            ['an empty separator', shape({ literals: ['', '/', '', ''] })],
            ['a separator of bidirectional marks only', shape({ literals: ['', '\u200F', '/', ''] })],
            ['an ASCII digit in a literal', shape({ literals: ['', '/', '/', ' 1'] })],
            ['a locale digit in a literal', shape({ digits: Array.from('٠١٢٣٤٥٦٧٨٩'), literals: ['٣', '/', '/', ''] })],
            ['repeated digits', shape({ digits: ['0', ...ASCII.slice(0, 9)] })],
            ['a two-symbol digit', shape({ digits: ['00', ...ASCII.slice(1)] })],
            ['a misplaced ASCII digit', shape({ digits: ['1', '0', ...ASCII.slice(2)] })],
        ])('rejects %s', (_, malformed) => {
            const error = new I18nError('Malformed numeric date shape');

            expect(() => formatNumericDate(DATE, malformed)).toThrow(error);
            expect(() => parseNumericDate('04/03/2026', malformed)).toThrow(error);
        });

        it.each(['mdy', 'dmy', 'ymd', 'ydm', 'myd', 'dym'] as const)('writes and reads the %s order', order => {
            const ordered = shape({ order, literals: ['<', '|', '|', '>'] });
            const text = formatNumericDate(DATE, ordered);

            expect(text).toMatch(/^<\d+\|\d+\|\d+>$/);
            expect(text.split(/[<|>]/).filter(Boolean)).toEqual(
                Array.from(order, letter => ({ y: '2026', m: '03', d: '04' })[letter]),
            );
            expect(parseNumericDate(text, ordered)).toEqual(DATE);
        });

        it('accepts a hand-built shape with non-ASCII digits', () => {
            const arabic = shape({ digits: Array.from('٠١٢٣٤٥٦٧٨٩') });

            expect(formatNumericDate(DATE, arabic)).toBe('٠٤/٠٣/٢٠٢٦');
            expect(parseNumericDate('04/03/2026', arabic)).toEqual(DATE);
        });
    });
});
