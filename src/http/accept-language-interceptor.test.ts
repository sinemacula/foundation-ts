/**
 * Tests for the Accept-Language request interceptor.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it, vi } from 'vitest';

import { createAcceptLanguageInterceptor, type LocaleProvider } from './accept-language-interceptor';
import { FetchHttpClient } from './fetch-http-client';
import type { HttpRequest, RequestInterceptor } from './http-client';

/** The fetch call signature, so mock.calls carries a typed tuple. */
type FetchArgs = [input: Request | string | URL, init?: RequestInit];

/**
 * Build a header record from pairs, keeping non-camelCase names out of
 * object-literal keys where naming-convention lint rules would reject them.
 */
function wire(entries: ReadonlyArray<readonly [string, string]>): Record<string, string> {
    return Object.fromEntries(entries);
}

/**
 * Build a GET request with the given headers.
 */
function makeRequest(headers: Record<string, string> = {}): HttpRequest {
    return { method: 'GET', url: 'https://example.com/', headers, body: undefined };
}

/**
 * Run an interceptor over a bare request and return the Accept-Language header
 * it sends.
 */
async function languageSentBy(interceptor: RequestInterceptor): Promise<string | undefined> {
    return (await interceptor(makeRequest())).headers['accept-language'];
}

/**
 * Build a provider answering with the given value, whatever its type.
 */
function providing(locale: unknown): LocaleProvider {
    return { getLocale: () => locale } as unknown as LocaleProvider;
}

/**
 * Build a provider that fails the test if it is consulted.
 */
function unreachable(): LocaleProvider {
    return {
        getLocale: () => {
            throw new Error('the provider must not be consulted');
        },
    };
}

/**
 * Build a fetch stub answering every request with an empty 204.
 */
function makeFetch(): ReturnType<typeof vi.fn<(...args: FetchArgs) => Promise<Response>>> {
    return vi.fn<(...args: FetchArgs) => Promise<Response>>(async () => new Response(null, { status: 204 }));
}

/**
 * Return the Accept-Language header sent on every call to a fetch stub.
 */
function sentLanguages(fetchFn: ReturnType<typeof makeFetch>): (string | undefined)[] {
    return fetchFn.mock.calls.map(([, init]) => ((init?.headers ?? {}) as Record<string, string>)['accept-language']);
}

describe('createAcceptLanguageInterceptor', () => {
    it('adds an accept-language header carrying the locale', async () => {
        const interceptor = createAcceptLanguageInterceptor({ getLocale: () => 'en-GB' });
        const result = await interceptor(makeRequest());

        expect(result.headers).toEqual(wire([['accept-language', 'en-GB']]));
    });

    it('keeps unrelated headers and the rest of the request', async () => {
        const interceptor = createAcceptLanguageInterceptor({ getLocale: () => 'fr' });
        const request = { ...makeRequest(wire([['x-request-id', 'abc']])), body: { name: 'a' } };
        const result = await interceptor(request);

        expect(result).toEqual({
            ...request,
            headers: wire([
                ['x-request-id', 'abc'],
                ['accept-language', 'fr'],
            ]),
        });
    });

    it('does not mutate the original headers', () => {
        const interceptor = createAcceptLanguageInterceptor({ getLocale: () => 'fr' });
        const original: Record<string, string> = {};
        void interceptor(makeRequest(original));

        expect(original).not.toHaveProperty('accept-language');
    });

    it('reads the provider each time it runs', async () => {
        let locale: string | null = null;
        const interceptor = createAcceptLanguageInterceptor({ getLocale: () => locale });

        await expect(languageSentBy(interceptor)).resolves.toBeUndefined();
        locale = 'en';
        await expect(languageSentBy(interceptor)).resolves.toBe('en');
        locale = 'fr';
        await expect(languageSentBy(interceptor)).resolves.toBe('fr');
        locale = null;
        await expect(languageSentBy(interceptor)).resolves.toBeUndefined();
    });

    it.each(['a', 'a-b', 'EN-gb', 'zh-Hant-TW', 'es-419', 'de-CH-1996', 'en-US-u-ca-buddhist', 'abcdefgh-12345678'])(
        'sends %j exactly as returned',
        async locale => {
            const interceptor = createAcceptLanguageInterceptor({ getLocale: () => locale });

            await expect(languageSentBy(interceptor)).resolves.toBe(locale);
        },
    );

    it.each([
        [128, 'en'],
        [129, 'abc'],
    ])('sends a %i-byte range, leaving the CORS safelist limit to the caller', async (length, primary) => {
        const locale = `${primary}${'-abcdefgh'.repeat(14)}`;
        const interceptor = createAcceptLanguageInterceptor({ getLocale: () => locale });

        expect(locale).toHaveLength(length);
        await expect(languageSentBy(interceptor)).resolves.toBe(locale);
    });

    it.each([
        '',
        'en_US',
        'en-',
        '-en',
        'en--US',
        '*',
        'en US',
        ' en',
        'en,fr',
        'en;q=1',
        'abcdefghi',
        'en-abcdefghi',
        '1en',
        'en\n',
        'en\r',
        'en\r\nx-injected: 1',
        'en\u2028',
        'fr-\u00c7',
    ])('returns the request unchanged for the locale %j', locale => {
        const interceptor = createAcceptLanguageInterceptor({ getLocale: () => locale });
        const request = makeRequest();

        expect(interceptor(request)).toBe(request);
    });

    it.each([null, undefined, true, 42, ['en'], { toString: () => 'en' }])(
        'returns the request unchanged, without coercion, for the value %j',
        locale => {
            const interceptor = createAcceptLanguageInterceptor(providing(locale));
            const request = makeRequest();

            expect(interceptor(request)).toBe(request);
        },
    );

    it.each([
        ['Accept-Language', 'de'],
        ['accept-language', 'de'],
        ['ACCEPT-LANGUAGE', 'de'],
        ['accept-language', ''],
    ])('returns a request that already has an %s header of %j unchanged', (header, value) => {
        const interceptor = createAcceptLanguageInterceptor(unreachable());
        const request = makeRequest(wire([[header, value]]));

        expect(interceptor(request)).toBe(request);
    });

    it('propagates a provider failure unchanged', () => {
        const failure = new Error('locale unavailable');
        const interceptor = createAcceptLanguageInterceptor({
            getLocale: () => {
                throw failure;
            },
        });

        expect(() => interceptor(makeRequest())).toThrow(failure);
    });
});

describe('createAcceptLanguageInterceptor - through FetchHttpClient', () => {
    it('sends the locale current when each request goes out', async () => {
        let locale = 'en';
        const fetchFn = makeFetch();
        const client = new FetchHttpClient({
            baseUrl: 'https://api.example.com',
            fetchFn,
            requestInterceptors: [createAcceptLanguageInterceptor({ getLocale: () => locale })],
        });

        await client.get('/items');
        locale = 'fr';
        await client.get('/items');

        expect(sentLanguages(fetchFn)).toEqual(['en', 'fr']);
    });

    it('lets one request override the locale for that request only', async () => {
        const fetchFn = makeFetch();
        const client = new FetchHttpClient({
            baseUrl: 'https://api.example.com',
            fetchFn,
            requestInterceptors: [createAcceptLanguageInterceptor({ getLocale: () => 'en' })],
        });

        await client.get('/items', { headers: wire([['Accept-Language', 'fr']]) });
        await client.get('/items');

        expect(sentLanguages(fetchFn)).toEqual(['fr', 'en']);
    });

    it("keeps a language set in the client's default headers", async () => {
        const fetchFn = makeFetch();
        const client = new FetchHttpClient({
            baseUrl: 'https://api.example.com',
            fetchFn,
            defaultHeaders: wire([['Accept-Language', 'de']]),
            requestInterceptors: [createAcceptLanguageInterceptor(unreachable())],
        });

        await client.get('/items');

        expect(sentLanguages(fetchFn)).toEqual(['de']);
    });
});
