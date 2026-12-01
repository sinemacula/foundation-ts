/**
 * Numeric Gregorian date codec over a locale-resolved shape.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { isNumericDatePreference, type NumericDatePreference } from './format-preferences';
import { I18nError } from './i18n-error';
import { deepFreeze } from '../support/deep-freeze';

const PROBE = { year: 2026, month: 3, day: 4 };

const ORDERS: readonly unknown[] = ['mdy', 'dmy', 'ymd', 'ydm', 'myd', 'dym'];

const FIELDS: readonly string[] = ['year', 'month', 'day'];

const FIELD_LETTERS = { y: 'year', m: 'month', d: 'day' } as const;

const THIRTY_DAY_MONTHS: readonly number[] = [4, 6, 9, 11];

const ASCII_DIGITS = '0123456789';

const INVISIBLE_MARKS = /[‎‏؜]/g;

const SPACE_SEPARATORS = /\p{Zs}/gu;

const REGEX_SYNTAX = /[.*+?^${}()|[\]\\]/g;

/**
 * Every order of the day, month and year a shape can hold, including ones a
 * locale renders but no preference selects.
 */
export type NumericDateFieldOrder = 'mdy' | 'dmy' | 'ymd' | 'ydm' | 'myd' | 'dym';

/**
 * A Gregorian calendar date with no time or zone.
 */
export interface CalendarDate {
    /** The year, from 1 to 9999. */
    readonly year: number;

    /** The month, from 1 to 12. */
    readonly month: number;

    /** The day of the month. */
    readonly day: number;
}

/**
 * How a numeric date is written: the fields in order around four literals, the
 * minimum day and month widths, and the decimal digits.
 */
export interface NumericDateShape {
    /** The field order. */
    readonly order: NumericDateFieldOrder;

    /** The text before the first field, after the first, after the second and after the last. */
    readonly literals: readonly [string, string, string, string];

    /** The minimum width a formatted day is padded to. */
    readonly dayDigits: 1 | 2;

    /** The minimum width a formatted month is padded to. */
    readonly monthDigits: 1 | 2;

    /** The locale's decimal digits, indexed by value. */
    readonly digits: readonly string[];
}

/**
 * Resolve how a locale writes numeric Gregorian dates under a preference. An
 * explicit format pads the day and month and keeps the locale's digits. `auto`
 * takes the order, literals, widths and digits from what the runtime renders,
 * so it follows the runtime's locale data.
 *
 * @throws {I18nError} when the locale is invalid, the preference unsupported or
 * the locale's dates are not numeric Gregorian ones
 */
export function resolveNumericDateShape(locale: string, pref: NumericDatePreference): NumericDateShape {
    if (!isNumericDatePreference(pref)) {
        throw new I18nError('Unsupported numeric date preference');
    }

    const formatter = createFormatter(locale);
    const digits = localeDigits(locale, formatter.resolvedOptions().numberingSystem);

    if (pref !== 'auto') {
        const { order, separator } = pref;
        const shape: NumericDateShape = {
            order,
            literals: ['', separator, separator, ''],
            dayDigits: 2,
            monthDigits: 2,
            digits,
        };

        return deepFreeze(shape);
    }

    return deepFreeze(autoShape(locale, formatter, digits));
}

/**
 * Write a date in a shape, padding the year to four digits.
 *
 * @throws {I18nError} when the date is not a Gregorian date from year 1 to
 * 9999 or the shape is malformed
 */
export function formatNumericDate(date: CalendarDate, shape: NumericDateShape): string {
    assertShape(shape);

    if (!isCalendarDate(date.year, date.month, date.day)) {
        throw new I18nError('Not a Gregorian date from year 1 to 9999');
    }

    const widths = { year: 4, month: shape.monthDigits, day: shape.dayDigits };
    const [first, second, third] = fields(shape.order);
    const [before, afterFirst, afterSecond, after] = shape.literals;

    /**
     * Write one field in the shape's digits, padded to its width.
     */
    const write = (field: keyof CalendarDate): string => {
        return Array.from(String(date[field]).padStart(widths[field], '0'), digit => shape.digits[Number(digit)]).join(
            '',
        );
    };

    return before + write(first) + afterFirst + write(second) + afterSecond + write(third) + after;
}

/**
 * Read a date written in a shape. Bidirectional marks are ignored and any space
 * separator reads as a space; otherwise the text must follow the shape exactly,
 * with one or two-digit days and months, a four-digit year, and the locale's or
 * ASCII digits.
 *
 * @returns the date, or null when the text does not follow the shape or names
 * no real date
 * @throws {I18nError} when the shape is malformed
 */
export function parseNumericDate(text: string, shape: NumericDateShape): CalendarDate | null {
    assertShape(shape);

    const order = fields(shape.order);
    const [first, second, third] = order.map(field => (field === 'year' ? '([0-9]{4})' : '([0-9]{1,2})'));
    const [before, afterFirst, afterSecond, after] = shape.literals.map(literal => escapePattern(normalise(literal)));
    const match = new RegExp(`^${before}${first}${afterFirst}${second}${afterSecond}${third}${after}$`).exec(
        Array.from(normalise(text), symbol => asciiDigit(symbol, shape.digits)).join(''),
    );

    if (match === null) {
        return null;
    }

    const { year, month, day } = Object.fromEntries(
        order.map((field, index) => [field, Number(match[index + 1])]),
    ) as Record<keyof CalendarDate, number>;

    return isCalendarDate(year, month, day) ? Object.freeze({ year, month, day }) : null;
}

/**
 * Build the Gregorian numeric date formatter for a locale.
 */
function createFormatter(locale: string): Intl.DateTimeFormat {
    try {
        return new Intl.DateTimeFormat(locale, {
            calendar: 'gregory',
            timeZone: 'UTC',
            year: 'numeric',
            month: 'numeric',
            day: 'numeric',
        });
    } catch (error) {
        throw new I18nError(`Locale "${locale}" is not supported by this runtime`, { cause: error });
    }
}

/**
 * The ten decimal digits of a numbering system, each one code point.
 */
function localeDigits(locale: string, numberingSystem: string): string[] {
    const formatter = new Intl.NumberFormat(locale, { numberingSystem });
    const digits = Array.from({ length: 10 }, (_, value) => formatter.format(value));

    if (!isDigitSet(digits)) {
        throw new I18nError(`Locale "${locale}" has no decimal digits`);
    }

    return digits;
}

/**
 * Derive the shape a locale renders its probe date in.
 */
function autoShape(locale: string, formatter: Intl.DateTimeFormat, digits: string[]): NumericDateShape {
    const unsupported = new I18nError(`Locale "${locale}" has no numeric Gregorian date shape`);
    const literals: [string, string, string, string] = ['', '', '', ''];
    const widths = { year: 0, month: 0, day: 0 };
    let order = '';

    for (const part of formatter.formatToParts(Date.UTC(PROBE.year, PROBE.month - 1, PROBE.day))) {
        if (part.type === 'literal') {
            literals[order.length] += part.value;

            continue;
        }

        const field = part.type;
        const value = Array.from(part.value, symbol => asciiDigit(symbol, digits)).join('');

        if (!isField(field) || value !== String(PROBE[field]).padStart(value.length, '0')) {
            throw unsupported;
        }

        widths[field] = value.length;
        order += field.charAt(0);
    }

    if (!ORDERS.includes(order) || !isLiteralSet(literals, digits)) {
        throw unsupported;
    }

    if (widths.year !== 4 || widths.month > 2 || widths.day > 2) {
        throw unsupported;
    }

    return {
        order: order as NumericDateFieldOrder,
        literals,
        dayDigits: widths.day as 1 | 2,
        monthDigits: widths.month as 1 | 2,
        digits,
    };
}

/**
 * Reject a shape that was not resolved here and cannot be written or read.
 */
function assertShape(shape: NumericDateShape): void {
    const widths = [shape.dayDigits, shape.monthDigits].every(width => width === 1 || width === 2);

    if (
        !ORDERS.includes(shape.order) ||
        !widths ||
        !isDigitSet(shape.digits) ||
        !isLiteralSet(shape.literals, shape.digits)
    ) {
        throw new I18nError('Malformed numeric date shape');
    }
}

/**
 * Determine whether ten entries are distinct single code points, any ASCII
 * digit among them standing for its own value.
 */
function isDigitSet(digits: readonly string[]): boolean {
    const entries: unknown[] = Array.from(digits);

    return entries.length === 10 && new Set(entries).size === 10 && entries.every(isDigit);
}

/**
 * Determine whether an entry is one code point that, when an ASCII digit,
 * stands for its own value.
 */
function isDigit(digit: unknown, value: number): boolean {
    if (typeof digit !== 'string' || Array.from(digit).length !== 1) {
        return false;
    }

    return !ASCII_DIGITS.includes(digit) || digit === String(value);
}

/**
 * Determine whether four literals keep the fields apart: digit-free text, the
 * two between fields not empty once normalised.
 */
function isLiteralSet(literals: readonly string[], digits: readonly string[]): boolean {
    const entries: unknown[] = Array.from(literals);

    return entries.length === 4 && entries.every((literal, index) => isLiteral(literal, digits, index % 3 !== 0));
}

/**
 * Determine whether an entry is digit-free text, and not empty once normalised
 * when it separates two fields.
 */
function isLiteral(literal: unknown, digits: readonly string[], separates: boolean): boolean {
    if (typeof literal !== 'string' || (separates && normalise(literal) === '')) {
        return false;
    }

    return Array.from(literal).every(symbol => !ASCII_DIGITS.includes(symbol) && !digits.includes(symbol));
}

/**
 * Determine whether a formatted part names a date field.
 */
function isField(type: string): type is keyof CalendarDate {
    return FIELDS.includes(type);
}

/**
 * The fields of an order, first to last.
 */
function fields(order: NumericDateFieldOrder): [keyof CalendarDate, keyof CalendarDate, keyof CalendarDate] {
    const [first, second, third] = Array.from(order) as [
        keyof typeof FIELD_LETTERS,
        keyof typeof FIELD_LETTERS,
        keyof typeof FIELD_LETTERS,
    ];

    return [FIELD_LETTERS[first], FIELD_LETTERS[second], FIELD_LETTERS[third]];
}

/**
 * Read a locale digit as its ASCII digit, leaving anything else as it is.
 */
function asciiDigit(symbol: string, digits: readonly string[]): string {
    const value = digits.indexOf(symbol);

    return value === -1 ? symbol : String(value);
}

/**
 * Drop bidirectional marks and read every space separator as a space.
 */
function normalise(text: string): string {
    return text.replace(INVISIBLE_MARKS, '').replace(SPACE_SEPARATORS, ' ');
}

/**
 * Escape text for literal use in a regular expression.
 */
function escapePattern(text: string): string {
    return text.replace(REGEX_SYNTAX, '\\$&');
}

/**
 * Determine whether the parts name a Gregorian date from year 1 to 9999.
 */
function isCalendarDate(year: number, month: number, day: number): boolean {
    if (![year, month, day].every(Number.isInteger) || !isWithin(year, 1, 9999) || !isWithin(month, 1, 12)) {
        return false;
    }

    return isWithin(day, 1, daysInMonth(year, month));
}

/**
 * The number of days in a Gregorian month.
 */
function daysInMonth(year: number, month: number): number {
    if (month === 2) {
        return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
    }

    return THIRTY_DAY_MONTHS.includes(month) ? 30 : 31;
}

/**
 * Determine whether a number lies within an inclusive range.
 */
function isWithin(value: number, min: number, max: number): boolean {
    return value >= min && value <= max;
}
