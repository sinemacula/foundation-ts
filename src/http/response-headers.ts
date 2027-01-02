/**
 * Normalisation of response headers onto the record the HTTP layer exposes.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

/** Headers Fetch withholds from browser scripts, omitted everywhere so no error carries a session cookie. */
const OMITTED_HEADERS: ReadonlySet<string> = new Set(['set-cookie', 'set-cookie2']);

/**
 * Normalise response header entries into a frozen, null-prototype record keyed
 * by lower-case name. A name seen again, whatever its case, has its value
 * joined to the earlier one with a comma and a space; set-cookie and
 * set-cookie2 are omitted.
 */
export function toResponseHeaders(entries: Iterable<readonly [string, string]>): Readonly<Record<string, string>> {
    const headers: Record<string, string> = Object.create(null) as Record<string, string>;

    for (const [name, value] of entries) {
        const key = name.toLowerCase();
        const earlier = headers[key];

        if (!OMITTED_HEADERS.has(key)) {
            headers[key] = earlier === undefined ? value : `${earlier}, ${value}`;
        }
    }

    return Object.freeze(headers);
}
