/**
 * Unit tests for resourcePath.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { QueryError } from './query-error';
import { resourcePath } from './resource-path';

/** The id segments a valid id never holds. */
const INVALID_SEGMENTS = ['', '.', '..'];

/** The fast-check run settings shared by the properties. */
const RUNS = { seed: 20_270_102, numRuns: 2000 };

/** A segment a valid id may hold, dense in characters a URL parser reads. */
const segment = fc
    .oneof(fc.string({ unit: 'binary' }), fc.string({ unit: fc.constantFrom('.', '%', '\\', '?', '#') }))
    .filter(value => !value.includes('/') && !INVALID_SEGMENTS.includes(value));

/** Any id, dense in separators, dots and surrogate halves. */
const anyId = fc.oneof(
    fc.string({ unit: 'binary' }),
    fc.string({ unit: fc.constantFrom('/', '.', '%', 'a', '\uD800', '\uDBFF', '\uDC00', '\uDFFF') }),
);

/**
 * Assert that a URL parser reads a path built under `widgets` as exactly the
 * given id segments, with nothing added.
 */
function expectAddresses(path: string, segments: readonly string[]): void {
    const url = new URL(path, 'https://api.test/');

    expect(url.search).toBe('');
    expect(url.hash).toBe('');
    expect(url.pathname).toBe(`/${path}`);
    expect(url.pathname.split('/').slice(2).map(decodeURIComponent)).toStrictEqual(segments);
}

describe('resourcePath', () => {
    it.each([
        ['widgets', 'w1', 'widgets/w1'],
        ['widgets/', '/w1', 'widgets/w1'],
        ['v1/widgets//', '//w1', 'v1/widgets/w1'],
        ['/widgets', 'w1', '/widgets/w1'],
    ])('joins %j and %j with one slash', (path, id, expected) => {
        expect(resourcePath(path, id)).toBe(expected);
    });

    it('keeps interior id slashes as separators', () => {
        expect(resourcePath('widgets', 'w1/notes')).toBe('widgets/w1/notes');
    });

    it('composes nested resource and action paths', () => {
        const post = resourcePath('posts', 'p 1');

        expect(resourcePath(`${post}/comments`, 'c?1')).toBe('posts/p%201/comments/c%3F1');
        expect(`${post}/publish`).toBe('posts/p%201/publish');
    });

    it.each([
        ['a?b', 'widgets/a%3Fb'],
        ['a#b', 'widgets/a%23b'],
        ['50%', 'widgets/50%25'],
        ['w1/notes x', 'widgets/w1/notes%20x'],
        ['%2e%2e', 'widgets/%252e%252e'],
        ['a\\b', 'widgets/a%5Cb'],
        ['\uD83D\uDE00', 'widgets/%F0%9F%98%80'],
    ])('encodes each segment of the id %j', (id, expected) => {
        expect(resourcePath('widgets', id)).toBe(expected);
    });

    it.each(['', '/', '//', '.', '..', 'a/../b', 'w1/', 'a//b', '\uD800', 'w\uDC00'])('rejects the id %j', id => {
        expect(() => resourcePath('widgets', id)).toThrow(
            new QueryError(`The resource id "${id}" is not a valid path.`),
        );
    });

    it('accepts every id of valid segments and adds nothing a URL parser reads', () => {
        fc.assert(
            fc.property(fc.nat(2), fc.array(segment, { minLength: 1, maxLength: 4 }), (lead, segments) => {
                expectAddresses(resourcePath('widgets', `${'/'.repeat(lead)}${segments.join('/')}`), segments);
            }),
            RUNS,
        );
    });

    it('either rejects an id with a QueryError or addresses its trimmed segments', () => {
        fc.assert(
            fc.property(anyId, id => {
                let path: string;

                try {
                    path = resourcePath('widgets', id);
                } catch (error) {
                    expect(error).toStrictEqual(new QueryError(`The resource id "${id}" is not a valid path.`));

                    return;
                }

                expectAddresses(path, id.replace(/^\/+/u, '').split('/'));
            }),
            RUNS,
        );
    });
});
