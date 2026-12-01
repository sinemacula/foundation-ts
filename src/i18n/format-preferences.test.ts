/**
 * Unit tests for format-preferences.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it } from 'vitest';

import {
    DEFAULT_FORMAT_PREFERENCES,
    FORMAT_PREFERENCES_STORAGE_KEY,
    isHourCyclePreference,
    isNumericDatePreference,
} from './format-preferences';

describe('format-preferences', () => {
    it('stores under formatPreferences', () => {
        expect(FORMAT_PREFERENCES_STORAGE_KEY).toBe('formatPreferences');
    });

    it('defaults both preferences to auto, frozen', () => {
        expect(DEFAULT_FORMAT_PREFERENCES).toEqual({ hourCycle: 'auto', numericDate: 'auto' });
        expect(Object.isFrozen(DEFAULT_FORMAT_PREFERENCES)).toBe(true);
    });

    describe('isHourCyclePreference', () => {
        it.each(['auto', 'h12', 'h23'])('accepts %s', value => {
            expect(isHourCyclePreference(value)).toBe(true);
        });

        it.each(['h11', 'h24', 'AUTO', '', null, undefined, 12])('rejects %s', value => {
            expect(isHourCyclePreference(value)).toBe(false);
        });
    });

    describe('isNumericDatePreference', () => {
        it('accepts auto', () => {
            expect(isNumericDatePreference('auto')).toBe(true);
        });

        it.each([
            ['mdy', '/'],
            ['dmy', '.'],
            ['ymd', '-'],
        ])('accepts %s with %s', (order, separator) => {
            expect(isNumericDatePreference({ order, separator })).toBe(true);
        });

        it('accepts the keys in any order', () => {
            expect(isNumericDatePreference({ separator: '/', order: 'dmy' })).toBe(true);
        });

        it.each([
            ['an unknown order', { order: 'ydm', separator: '/' }],
            ['an unknown separator', { order: 'dmy', separator: ' ' }],
            ['a missing separator', { order: 'dmy' }],
            ['a missing order', { separator: '/' }],
            ['an extra key', { order: 'dmy', separator: '/', pad: true }],
            ['an inherited order', Object.assign(Object.create({ order: 'dmy' }) as object, { separator: '/', x: 1 })],
            ['an array', ['dmy', '/']],
            ['another string', 'dmy'],
            ['null', null],
        ])('rejects %s', (_, value) => {
            expect(isNumericDatePreference(value)).toBe(false);
        });
    });
});
