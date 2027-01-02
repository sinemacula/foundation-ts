/**
 * Tests for the normalisation of response headers.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it } from 'vitest';

import { toResponseHeaders } from './response-headers';

describe('toResponseHeaders', () => {
    it('keys each header by its lower-case name', () => {
        const headers = toResponseHeaders([
            ['ETag', 'W/"1"'],
            ['Content-Type', 'application/json'],
        ]);

        expect(Object.entries(headers)).toStrictEqual([
            ['etag', 'W/"1"'],
            ['content-type', 'application/json'],
        ]);
    });

    it('joins a repeated name in arrival order, whatever the case of each', () => {
        const headers = toResponseHeaders([
            ['X-Trace', 'a'],
            ['x-other', '1'],
            ['x-trace', 'b'],
            ['X-TRACE', 'c'],
        ]);

        expect(Object.entries(headers)).toStrictEqual([
            ['x-trace', 'a, b, c'],
            ['x-other', '1'],
        ]);
    });

    it('keeps an empty value, and joins a value repeated after one', () => {
        const headers = toResponseHeaders([
            ['x-empty', ''],
            ['x-joined', ''],
            ['x-joined', 'b'],
        ]);

        expect(Object.entries(headers)).toStrictEqual([
            ['x-empty', ''],
            ['x-joined', ', b'],
        ]);
    });

    it.each(['Set-Cookie', 'set-cookie', 'Set-Cookie2', 'set-cookie2'])('omits %s', name => {
        const headers = toResponseHeaders([
            [name, 'session=secret'],
            ['etag', '"1"'],
            [name, 'other=secret'],
        ]);

        expect(Object.entries(headers)).toStrictEqual([['etag', '"1"']]);
    });

    it('returns a frozen record without a prototype', () => {
        const headers = toResponseHeaders([['etag', '"1"']]);

        expect(Object.isFrozen(headers)).toBe(true);
        expect(Object.getPrototypeOf(headers)).toBeNull();
    });

    it('never reads an absent constructor or __proto__ header from Object.prototype', () => {
        const headers = toResponseHeaders([]);

        expect(['constructor', '__proto__', 'toString'].filter(name => name in headers)).toStrictEqual([]);
    });

    it('holds constructor and __proto__ headers as own values', () => {
        const headers = toResponseHeaders([
            ['Constructor', 'a'],
            ['__proto__', 'b'],
            ['__PROTO__', 'c'],
        ]);

        expect(Object.entries(headers)).toStrictEqual([
            ['constructor', 'a'],
            ['__proto__', 'b, c'],
        ]);
        expect(Object.getPrototypeOf(headers)).toBeNull();
    });

    it('reads any iterable of entries', () => {
        const headers = toResponseHeaders(new Map([['Retry-After', '120']]));

        expect(headers).toEqual({ 'retry-after': '120' });
    });
});
