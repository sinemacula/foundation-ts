/**
 * Resource request path construction.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { QueryError } from './query-error';

/** The id segments that would address the collection or a parent path. */
const INVALID_SEGMENTS: readonly string[] = ['', '.', '..'];

/**
 * Join a collection path and a raw id into a request path.
 *
 * Trailing path slashes and leading id slashes are trimmed, then each
 * `/`-separated id segment is percent-encoded; interior id slashes remain
 * separators.
 *
 * @param path - trusted path text without a query or fragment, otherwise used
 * unchanged
 * @param id - the raw id, not percent-encoded
 * @throws {@link QueryError} when the trimmed id has an empty, `.` or `..`
 * segment
 */
export function resourcePath(path: string, id: string): string {
    const segments = id.replace(/^\/+/u, '').split('/');

    if (segments.some(segment => INVALID_SEGMENTS.includes(segment))) {
        throw new QueryError(`The resource id "${id}" is not a valid path.`);
    }

    // Avoid quadratic backtracking when trimming trailing slash runs.
    let end = path.length;

    while (path[end - 1] === '/') {
        end -= 1;
    }

    return `${path.slice(0, end)}/${segments.map(encodeURIComponent).join('/')}`;
}
