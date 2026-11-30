/**
 * Unit tests for time-zone.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it } from 'vitest';

import { I18nError } from './i18n-error';
import { resolveTimeZone, TIME_ZONE_STORAGE_KEY } from './time-zone';

/**
 * Capture the error a zone resolution throws.
 */
function rejection(zone: string): unknown {
    try {
        resolveTimeZone(zone);
    } catch (error) {
        return error;
    }

    throw new Error(`expected "${zone}" to be rejected`);
}

describe('time-zone', () => {
    describe('TIME_ZONE_STORAGE_KEY', () => {
        it('is timeZone', () => {
            expect(TIME_ZONE_STORAGE_KEY).toBe('timeZone');
        });
    });

    describe('resolveTimeZone', () => {
        it.each(['Europe/London', 'UTC', 'Etc/GMT+1', 'Asia/Tokyo'])('accepts %s', zone => {
            expect(resolveTimeZone(zone)).toBe(zone);
        });

        it('normalises the case of a zone id', () => {
            expect(resolveTimeZone('europe/LONDON')).toBe('Europe/London');
        });

        it('accepts an alias the supported-values list omits', () => {
            expect(Intl.supportedValuesOf('timeZone')).not.toContain('US/Pacific');
            expect(resolveTimeZone('US/Pacific')).toMatch(/^(?:US\/Pacific|America\/Los_Angeles)$/);
        });

        it.each(['', '+01:00', '-05:00', '\u221201:00', '+0100'])('rejects %j as not an IANA zone', zone => {
            const error = rejection(zone);

            expect(error).toBeInstanceOf(I18nError);
            expect(error).toHaveProperty('message', `"${zone}" is not an IANA time zone`);
            expect(error).not.toHaveProperty('cause');
        });

        it.each(['Mars/Olympus_Mons', ' Europe/London', 'GMT+1'])('rejects %j as unsupported', zone => {
            const error = rejection(zone);

            expect(error).toBeInstanceOf(I18nError);
            expect(error).toHaveProperty('message', `Time zone "${zone}" is not supported by this runtime`);
            expect(error).toHaveProperty('cause', expect.any(RangeError));
        });
    });
});
