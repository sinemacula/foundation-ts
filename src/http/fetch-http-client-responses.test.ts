/**
 * Tests for how FetchHttpClient parses responses and maps failures to errors.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it, vi } from 'vitest';

import { FetchHttpClient } from './fetch-http-client';
import {
    ApiErrorCode,
    HttpError,
    HttpValidationError,
    MaintenanceError,
    QueryTooExpensiveError,
    ResponseParseError,
} from './http-error';

/** A user body parsed from JSON. */
interface UserBody {
    /** The user identifier. */
    readonly id: number;

    /** The user name. */
    readonly name: string;
}

/** The fetch call signature, so mock.calls carries a typed tuple. */
type FetchArgs = [input: Request | string | URL, init?: RequestInit];

/** A constructor of the error type a rejection is expected to have. */
type ErrorType<E extends Error> = new (...args: never[]) => E;

/**
 * Build a JSON response.
 *
 * @param extra - additional response headers
 */
function jsonResponse(body: unknown, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...extra },
    });
}

/**
 * Build a plain-text response.
 *
 * @param extra - additional response headers
 */
function textResponse(body: string, status = 200, extra: Record<string, string> = {}): Response {
    return new Response(body, {
        status,
        headers: { 'content-type': 'text/plain', ...extra },
    });
}

/**
 * Build a response without a body.
 */
function emptyResponse(status = 204): Response {
    return new Response(null, { status });
}

/**
 * Build an HTML error response.
 */
function nonJsonErrorResponse(status: number): Response {
    return new Response('<html>error</html>', {
        status,
        headers: { 'content-type': 'text/html' },
    });
}

/**
 * Wrap a fetch implementation in a typed stub.
 */
function makeFetch(
    impl: (...args: FetchArgs) => Promise<Response>,
): ReturnType<typeof vi.fn<(...args: FetchArgs) => Promise<Response>>> {
    return vi.fn<(...args: FetchArgs) => Promise<Response>>(impl);
}

/**
 * Build a client against the stub with optional extra options.
 */
function makeClient(
    fetchFn: typeof fetch,
    extra: Partial<ConstructorParameters<typeof FetchHttpClient>[0]> = {},
): FetchHttpClient {
    return new FetchHttpClient({ baseUrl: 'https://api.example.com', fetchFn, ...extra });
}

/**
 * Await a request expected to reject with a given error type.
 */
async function rejectionOf<E extends Error>(promise: Promise<unknown>, type: ErrorType<E>): Promise<E> {
    const error = await promise.catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(type);

    return error as E;
}

/**
 * Request a path from a server sending one response, and return the rejection.
 */
function rejectionFor<E extends Error>(response: Response, type: ErrorType<E>): Promise<E> {
    return rejectionOf(makeClient(makeFetch(async () => response)).get('/fail'), type);
}

/**
 * Build a response whose headers expose only `forEach`, as a whatwg-fetch
 * polyfill's do, delivering each entry in the given order.
 */
function forEachOnlyResponse(entries: ReadonlyArray<readonly [string, string]>, body: string, status = 200): Response {
    const headers = {
        forEach: (callback: (value: string, name: string) => void) => {
            for (const [name, value] of entries) {
                callback(value, name);
            }
        },
    };

    return { ok: status < 300, status, headers, text: async () => body } as unknown as Response;
}

describe('FetchHttpClient - success response parsing', () => {
    it('returns undefined for an empty body', async () => {
        const fetchFn = makeFetch(async () => emptyResponse(204));
        const client = makeClient(fetchFn);

        const result = await client.delete('/items/1');

        expect(result).toBeUndefined();
    });

    it('parses a JSON response body', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({ id: 1, name: 'Alice' }));
        const client = makeClient(fetchFn);

        const result = await client.get<UserBody>('/users/1');

        expect(result).toStrictEqual({ id: 1, name: 'Alice' });
    });

    it('returns the raw string for a text/plain response', async () => {
        const fetchFn = makeFetch(async () => textResponse('hello world'));
        const client = makeClient(fetchFn);

        const result = await client.get<string>('/ping');

        expect(result).toBe('hello world');
    });

    it('returns the raw string when the content-type header is absent', async () => {
        // An untyped Blob body leaves the response without a content-type.
        const fetchFn = makeFetch(async () => new Response(new Blob(['raw body'], { type: '' }), { status: 200 }));
        const client = makeClient(fetchFn);

        const result = await client.get<string>('/ping');

        expect(result).toBe('raw body');
    });
});

describe('FetchHttpClient - error response mapping', () => {
    it('uses the payload message when present', async () => {
        const error = await rejectionFor(jsonResponse({ message: 'custom error' }, 400), HttpError);

        expect(error.message).toBe('custom error');
    });

    it.each([
        ['has no message', { code: 'E001' }],
        ['is not a record', 'not a record'],
    ])('uses a generic status message when the payload %s', async (_case, body) => {
        const error = await rejectionFor(jsonResponse(body, 400), HttpError);

        expect(error.message).toBe('Request failed with status 400.');
    });

    it('sets the payload to null when the error body is not JSON', async () => {
        const error = await rejectionFor(nonJsonErrorResponse(500), HttpError);

        expect(error.payload).toBeNull();
    });

    it('throws HttpValidationError for 422 with a valid errors record', async () => {
        const error = await rejectionFor(
            jsonResponse({ message: 'invalid', errors: { email: ['required'] } }, 422),
            HttpValidationError,
        );

        expect(error.errors).toStrictEqual({ email: ['required'] });
        expect(error.message).toBe('invalid');
        expect(error.code).toBeNull();
    });

    it('uses a generic status message for a 422 errors record without a message', async () => {
        const error = await rejectionFor(jsonResponse({ errors: { email: ['required'] } }, 422), HttpValidationError);

        expect(error.message).toBe('Request failed with status 422.');
    });

    it('filters non-string entries from validation error arrays', async () => {
        const error = await rejectionFor(
            jsonResponse({ errors: { field: ['valid', 42, null, 'also valid'] } }, 422),
            HttpValidationError,
        );

        expect(error.errors).toStrictEqual({ field: ['valid', 'also valid'] });
    });

    it('skips field values that are not arrays in a 422 errors record', async () => {
        const error = await rejectionFor(
            jsonResponse({ errors: { field: 'not an array', other: ['valid'] } }, 422),
            HttpValidationError,
        );

        expect(error.errors).toStrictEqual({ other: ['valid'] });
    });

    it.each([
        ['a 422 without an errors record', jsonResponse({ message: 'unprocessable' }, 422)],
        ['a non-422 response with an errors key', jsonResponse({ errors: { field: ['bad'] } }, 400)],
        ['a 422 whose errors value is not a record', jsonResponse({ errors: ['flat array'] }, 422)],
    ])('throws a plain HttpError for %s', async (_case, response) => {
        const error = await rejectionFor(response, HttpError);

        expect(error).not.toBeInstanceOf(HttpValidationError);
    });
});

/**
 * Build an API error envelope response.
 *
 * @param error - the envelope's `error` object, without its status
 */
function envelopeResponse(status: number, error: Record<string, unknown>): Response {
    return jsonResponse({ error: { status, ...error } }, status);
}

/** A complete query-cost meta object. */
const COST_META = { parameter: 'filters', pointer: 'filters.$or', reason: 'nodes', limit: 100, actual: 140 };

/** The query-cost meta fields. */
const COST_FIELDS = ['parameter', 'pointer', 'reason', 'limit', 'actual'] as const;

/** A value of the wrong type for each query-cost meta field. */
const MISTYPED_COST_VALUES: Readonly<Record<(typeof COST_FIELDS)[number], unknown>> = {
    parameter: 1,
    pointer: null,
    reason: false,
    limit: '100',
    actual: '140',
};

/**
 * Build the complete query-cost meta without one of its fields.
 */
function costMetaWithout(field: (typeof COST_FIELDS)[number]): Record<string, unknown> {
    return Object.fromEntries(Object.entries(COST_META).filter(([key]) => key !== field));
}

/** Query-cost meta values that cannot be read as a cap, by description. */
const UNREADABLE_COST_META: readonly (readonly [string, unknown])[] = [
    ['absent', undefined],
    ['not a record', ['filters']],
    ...COST_FIELDS.map(field => [`missing the ${field}`, costMetaWithout(field)] as const),
    ...COST_FIELDS.map(
        field => [`mistyped on the ${field}`, { ...COST_META, [field]: MISTYPED_COST_VALUES[field] }] as const,
    ),
];

describe('FetchHttpClient - API error envelope', () => {
    it('uses the detail as the message and exposes the code and title', async () => {
        const error = await rejectionFor(
            envelopeResponse(404, { code: 10103, title: 'Not Found', detail: 'The order does not exist.' }),
            HttpError,
        );

        expect(error.message).toBe('The order does not exist.');
        expect(error.status).toBe(404);
        expect(error.code).toBe(ApiErrorCode.NotFound);
        expect(error.title).toBe('Not Found');
        expect(error.payload).toStrictEqual({
            error: { status: 404, code: 10103, title: 'Not Found', detail: 'The order does not exist.' },
        });
    });

    it('falls back to the title when the detail is absent or empty', async () => {
        const absent = await rejectionFor(envelopeResponse(403, { code: 10102, title: 'Forbidden' }), HttpError);
        const empty = await rejectionFor(
            envelopeResponse(403, { code: 10102, title: 'Forbidden', detail: '' }),
            HttpError,
        );

        expect(absent.message).toBe('Forbidden');
        expect(empty.message).toBe('Forbidden');
    });

    it('falls back to the status message and a null title when neither text field is usable', async () => {
        const error = await rejectionFor(envelopeResponse(500, { code: 10001, title: '', detail: 42 }), HttpError);

        expect(error.message).toBe('Request failed with status 500.');
        expect(error.title).toBeNull();
        expect(error.code).toBe(ApiErrorCode.UnhandledError);
    });

    it('builds an HttpValidationError from the meta field map on an invalid-input code', async () => {
        const error = await rejectionFor(
            envelopeResponse(422, {
                code: 10106,
                title: 'Invalid Input',
                meta: {
                    'order.created_at': ['The order column is not sortable.'],
                    'filters.name.$eq': ['Not a condition.', 7],
                    search: ['Too short.'],
                    ignored: 'not a list',
                },
            }),
            HttpValidationError,
        );

        expect(error.errors).toStrictEqual({
            'order.created_at': ['The order column is not sortable.'],
            'filters.name.$eq': ['Not a condition.'],
            search: ['Too short.'],
        });
        expect(error.message).toBe('Invalid Input');
        expect(error.code).toBe(ApiErrorCode.InvalidInput);
        expect(error.title).toBe('Invalid Input');
    });

    it('builds an HttpValidationError with no field errors when the invalid-input meta is absent', async () => {
        const error = await rejectionFor(
            envelopeResponse(422, { code: 10106, title: 'Invalid Input' }),
            HttpValidationError,
        );

        expect(error.errors).toStrictEqual({});
    });

    it('only reads query-cost meta on the query-too-expensive code', async () => {
        const error = await rejectionFor(
            envelopeResponse(422, { code: 10100, title: 'Bad Request', meta: COST_META }),
            HttpError,
        );

        expect(error).not.toBeInstanceOf(QueryTooExpensiveError);
    });

    it('does not build a validation error for a 422 whose code is not invalid input', async () => {
        const error = await rejectionFor(
            envelopeResponse(422, { code: 10100, title: 'Bad Request', meta: { field: ['bad'] } }),
            HttpError,
        );

        expect(error).not.toBeInstanceOf(HttpValidationError);
    });

    it('builds a QueryTooExpensiveError carrying the cap that was exceeded', async () => {
        const error = await rejectionFor(
            envelopeResponse(422, { code: 10201, title: 'Query Too Expensive', meta: COST_META }),
            QueryTooExpensiveError,
        );

        expect(error).not.toBeInstanceOf(HttpValidationError);
        expect(error.meta).toStrictEqual(COST_META);
        expect(error.code).toBe(ApiErrorCode.QueryTooExpensive);
        expect(error.title).toBe('Query Too Expensive');
    });

    it.each(UNREADABLE_COST_META)(
        'falls back to a plain HttpError when the query-cost meta is %s',
        async (_case, meta) => {
            const error = await rejectionFor(
                envelopeResponse(422, { code: 10201, title: 'Query Too Expensive', meta }),
                HttpError,
            );

            expect(error).not.toBeInstanceOf(QueryTooExpensiveError);
            expect(error.code).toBe(ApiErrorCode.QueryTooExpensive);
        },
    );

    it('builds a MaintenanceError for the maintenance code but not for a plain 503', async () => {
        const maintenance = await rejectionFor(
            envelopeResponse(503, { code: 10200, title: 'Maintenance' }),
            MaintenanceError,
        );
        const unavailable = await rejectionFor(
            envelopeResponse(503, { code: 10112, title: 'Service Unavailable' }),
            HttpError,
        );

        expect(maintenance.code).toBe(ApiErrorCode.MaintenanceMode);
        expect(maintenance.message).toBe('Maintenance');
        expect(unavailable).not.toBeInstanceOf(MaintenanceError);
    });

    it.each([
        ['an error that is not a record', { error: 'boom', message: 'plain message' }],
        ['an error without a numeric code', { error: { code: '10103' }, message: 'plain message' }],
    ])('reads the plain shape when the body carries %s', async (_case, body) => {
        const error = await rejectionFor(jsonResponse(body, 404), HttpError);

        expect(error.message).toBe('plain message');
        expect(error.code).toBeNull();
        expect(error.title).toBeNull();
    });
});

describe('FetchHttpClient - response-error handler', () => {
    it('notifies the handler with the HttpError and the resolved request on a non-ok response', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({ message: 'boom' }, 500));
        const onResponseError = vi.fn();
        const client = makeClient(fetchFn, { onResponseError });

        await expect(client.get('/fail')).rejects.toBeInstanceOf(HttpError);

        expect(onResponseError).toHaveBeenCalledTimes(1);
        const [error, request] = onResponseError.mock.calls[0] ?? [];
        expect(error).toBeInstanceOf(HttpError);
        expect(request).toStrictEqual({
            method: 'GET',
            url: 'https://api.example.com/fail',
            headers: { accept: 'application/json' },
            body: undefined,
        });
    });

    it('does not notify the handler when the request opts out', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({}, 500));
        const onResponseError = vi.fn();
        const client = makeClient(fetchFn, { onResponseError });

        await expect(client.get('/fail', { notifyOnError: false })).rejects.toBeInstanceOf(HttpError);

        expect(onResponseError).not.toHaveBeenCalled();
    });

    it('rejects with the HttpError when no handler is configured', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({ message: 'boom' }, 500));
        const client = makeClient(fetchFn);

        await expect(client.get('/fail')).rejects.toBeInstanceOf(HttpError);
    });

    it('does not mask the original error when the handler throws', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({ message: 'boom' }, 500));
        const onResponseError = vi.fn(() => {
            throw new Error('handler exploded');
        });
        const client = makeClient(fetchFn, { onResponseError });

        const error = await rejectionOf(client.get('/fail'), HttpError);

        expect(error.message).toBe('boom');
    });

    it('does not notify the handler when an interceptor throws', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({}));
        const onResponseError = vi.fn();
        const interceptor = vi.fn(() => {
            throw new Error('interceptor exploded');
        });
        const client = makeClient(fetchFn, { onResponseError, requestInterceptors: [interceptor] });

        await expect(client.get('/items')).rejects.toThrow('interceptor exploded');

        expect(onResponseError).not.toHaveBeenCalled();
        expect(fetchFn).not.toHaveBeenCalled();
    });
});

describe('FetchHttpClient - download', () => {
    it('returns the response body as a Blob', async () => {
        const fetchFn = makeFetch(async () => new Response(new Blob(['file bytes']), { status: 200 }));
        const client = makeClient(fetchFn);

        const result = await client.download('/files/1');

        expect(result).toBeInstanceOf(Blob);
        expect(await result.text()).toBe('file bytes');
    });

    it('dispatches downloads as GET requests', async () => {
        const fetchFn = makeFetch(async () => new Response(new Blob(['file bytes']), { status: 200 }));
        const client = makeClient(fetchFn);

        await client.download('/files/1');

        expect(fetchFn.mock.calls.at(-1)?.[1]?.method).toBe('GET');
    });

    it('maps a non-ok response to a reported HttpError', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({ message: 'not found' }, 404));
        const onResponseError = vi.fn();
        const client = makeClient(fetchFn, { onResponseError });

        const error = await rejectionOf(client.download('/files/missing'), HttpError);

        expect(error.status).toBe(404);
        expect(onResponseError).toHaveBeenCalledWith(error, expect.objectContaining({ method: 'GET' }));
    });
});

describe('FetchHttpClient - send', () => {
    it('resolves the status, headers and parsed JSON body', async () => {
        const fetchFn = makeFetch(async () => jsonResponse({ id: 1, name: 'Alice' }, 201, { ETag: 'W/"1"' }));
        const client = makeClient(fetchFn);

        const response = await client.send<UserBody>('POST', '/users', { body: { name: 'Alice' } });

        expect(response.status).toBe(201);
        expect(response.body).toStrictEqual({ id: 1, name: 'Alice' });
        expect(response.headers).toEqual({ 'content-type': 'application/json', etag: 'W/"1"' });
    });

    it('resolves the raw text of a non-JSON body', async () => {
        const fetchFn = makeFetch(async () => textResponse('hello world', 200, { 'x-trace': 'abc' }));
        const client = makeClient(fetchFn);

        const response = await client.send<string>('GET', '/ping');

        expect(response.body).toBe('hello world');
        expect(response.headers['x-trace']).toBe('abc');
    });

    it('resolves an undefined body with the headers of an empty response', async () => {
        const fetchFn = makeFetch(async () => new Response(null, { status: 204, headers: { ETag: '"2"' } }));
        const client = makeClient(fetchFn);

        const response = await client.send('DELETE', '/widgets/1');

        expect(response).toStrictEqual({ status: 204, headers: response.headers, body: undefined });
        expect(response.headers).toEqual({ etag: '"2"' });
    });

    it('resolves the headers as a frozen record without a prototype', async () => {
        const client = makeClient(makeFetch(async () => jsonResponse({})));

        const { headers } = await client.send('GET', '/widgets');

        expect(Object.isFrozen(headers)).toBe(true);
        expect(Object.getPrototypeOf(headers)).toBeNull();
        expect('constructor' in headers).toBe(false);
    });

    it('omits set-cookie from the headers', async () => {
        const client = makeClient(
            makeFetch(async () => jsonResponse({}, 200, { 'set-cookie': 'session=secret', etag: '"1"' })),
        );

        const { headers } = await client.send('GET', '/widgets');

        expect(Object.keys(headers)).toStrictEqual(['content-type', 'etag']);
    });

    it('joins a header the runtime delivers more than once, and reads a headers object with only forEach', async () => {
        const response = forEachOnlyResponse(
            [
                ['Content-Type', 'application/json'],
                ['X-Trace', 'a'],
                ['x-trace', 'b'],
            ],
            '{"id":1}',
        );
        const client = makeClient(makeFetch(async () => response));

        const result = await client.send('GET', '/widgets/1');

        expect(result.body).toStrictEqual({ id: 1 });
        expect(result.headers).toEqual({ 'content-type': 'application/json', 'x-trace': 'a, b' });
    });

    it('decodes JSON by the snapshot content type, whatever case the runtime delivers', async () => {
        const response = forEachOnlyResponse([['Content-Type', 'application/problem+json']], '{"ok":true}');
        const client = makeClient(makeFetch(async () => response));

        await expect(client.get('/widgets')).resolves.toStrictEqual({ ok: true });
    });

    it('keeps a www-authenticate header with two challenges and a quoted comma verbatim', async () => {
        const challenge = 'Bearer realm="api, v2", error="invalid_token", Basic realm="legacy"';
        const fetchFn = makeFetch(
            async () => new Response('', { status: 401, headers: { 'WWW-Authenticate': challenge } }),
        );

        const error = await rejectionOf(makeClient(fetchFn).send('GET', '/secure'), HttpError);

        expect(error.headers['www-authenticate']).toBe(challenge);
    });

    it('snapshots the headers once, before the body is read', async () => {
        const entries: Array<[string, string]> = [['content-type', 'application/json']];
        const forEach = vi.fn((callback: (value: string, name: string) => void) => {
            for (const [name, value] of entries) {
                callback(value, name);
            }
        });
        const response = {
            ok: true,
            status: 200,
            headers: { forEach },
            text: () => {
                entries.splice(0, entries.length, ['content-type', 'text/plain'], ['etag', '"late"']);

                return Promise.resolve('{"id":1}');
            },
        } as unknown as Response;
        const client = makeClient(makeFetch(async () => response));

        const result = await client.send('GET', '/widgets/1');

        expect(forEach).toHaveBeenCalledOnce();
        expect(result.body).toStrictEqual({ id: 1 });
        expect(result.headers).toEqual({ 'content-type': 'application/json' });
    });

    it('lets a header read failure from a non-Fetch response propagate unclassified and unretried', async () => {
        const failure = new Error('headers unreadable');
        const response = {
            ok: true,
            status: 200,
            headers: {
                forEach: () => {
                    throw failure;
                },
            },
        } as unknown as Response;
        const fetchFn = makeFetch(async () => response);
        const onResponseError = vi.fn();
        const onTransport = vi.fn();
        const client = makeClient(fetchFn, { onResponseError, onTransport, retry: { attempts: 2 } });

        await expect(client.send('GET', '/widgets')).rejects.toBe(failure);

        expect(fetchFn).toHaveBeenCalledOnce();
        expect(onTransport).toHaveBeenCalledExactlyOnceWith(true, expect.objectContaining({ method: 'GET' }));
        expect(onResponseError).toHaveBeenCalledExactlyOnceWith(failure, expect.objectContaining({ method: 'GET' }));
    });

    it('notifies nothing for a header read failure when the request opts out', async () => {
        const response = {
            ok: true,
            status: 200,
            headers: {
                forEach: () => {
                    throw new Error('headers unreadable');
                },
            },
        } as unknown as Response;
        const onResponseError = vi.fn();
        const client = makeClient(
            makeFetch(async () => response),
            { onResponseError },
        );

        await expect(client.send('GET', '/widgets', { notifyOnError: false })).rejects.toThrow('headers unreadable');

        expect(onResponseError).not.toHaveBeenCalled();
    });
});

describe('FetchHttpClient - error response headers', () => {
    it('rejects a 304 as an HttpError with its headers, unreported when the request opts out', async () => {
        const onResponseError = vi.fn();
        const client = makeClient(
            makeFetch(async () => new Response(null, { status: 304, headers: { ETag: 'W/"1"' } })),
            { onResponseError },
        );

        const error = await rejectionOf(
            client.send('GET', '/widgets/1', { headers: { 'if-none-match': 'W/"1"' }, notifyOnError: false }),
            HttpError,
        );

        expect(error.status).toBe(304);
        expect(error.headers).toEqual({ etag: 'W/"1"' });
        expect(onResponseError).not.toHaveBeenCalled();
    });

    it('carries the headers on a plain HttpError', async () => {
        const error = await rejectionFor(
            jsonResponse({ message: 'slow down' }, 429, { 'Retry-After': '120' }),
            HttpError,
        );

        expect(error.status).toBe(429);
        expect(error.headers).toEqual({ 'content-type': 'application/json', 'retry-after': '120' });
        expect(Object.getPrototypeOf(error.headers)).toBeNull();
    });

    it('carries the headers on a plain HttpValidationError', async () => {
        const error = await rejectionFor(
            jsonResponse({ errors: { name: ['required'] } }, 422, { 'x-trace': 'abc' }),
            HttpValidationError,
        );

        expect(error.headers['x-trace']).toBe('abc');
    });

    it('carries the headers on an HttpError whose body is not JSON', async () => {
        const response = new Response('<html>error</html>', {
            status: 502,
            headers: { 'content-type': 'text/html', 'x-trace': 'abc' },
        });

        const error = await rejectionFor(response, HttpError);

        expect(error.headers).toEqual({ 'content-type': 'text/html', 'x-trace': 'abc' });
    });

    it.each([
        ['an HttpError', 409, { code: 10108, title: 'Conflict' }, HttpError],
        ['an HttpValidationError', 422, { code: 10106, title: 'Invalid Input' }, HttpValidationError],
        [
            'a QueryTooExpensiveError',
            422,
            { code: 10201, title: 'Too Expensive', meta: COST_META },
            QueryTooExpensiveError,
        ],
        ['a MaintenanceError', 503, { code: 10200, title: 'Maintenance' }, MaintenanceError],
    ] as const)('carries the headers on %s built from the envelope', async (_case, status, envelope, type) => {
        const response = jsonResponse({ error: { status, ...envelope } }, status, { 'Retry-After': '120' });

        const error = await rejectionFor(response, type);

        expect(error.code).toBe(envelope.code);
        expect(error.headers).toEqual({ 'content-type': 'application/json', 'retry-after': '120' });
    });

    it('carries the headers on a ResponseParseError', async () => {
        const response = new Response('<html>oops</html>', {
            status: 201,
            headers: { 'content-type': 'application/json', Location: '/widgets/1' },
        });

        const error = await rejectionOf(
            makeClient(makeFetch(async () => response)).send('POST', '/widgets', { body: {} }),
            ResponseParseError,
        );

        expect(error.status).toBe(201);
        expect(error.headers).toEqual({ 'content-type': 'application/json', location: '/widgets/1' });
    });
});

describe('FetchHttpClient - downloadResponse', () => {
    it('resolves the status, headers and Blob body', async () => {
        const fetchFn = makeFetch(
            async () =>
                new Response(new Blob(['file bytes']), {
                    status: 200,
                    headers: { 'Content-Disposition': 'attachment; filename="report.csv"' },
                }),
        );
        const client = makeClient(fetchFn);

        const response = await client.downloadResponse('/files/1');

        expect(response.status).toBe(200);
        expect(response.headers['content-disposition']).toBe('attachment; filename="report.csv"');
        expect(response.body).toBeInstanceOf(Blob);
        expect(await response.body.text()).toBe('file bytes');
        expect(fetchFn.mock.calls.at(-1)?.[1]?.method).toBe('GET');
    });

    it('resolves an empty Blob for an empty body', async () => {
        const client = makeClient(makeFetch(async () => new Response(null, { status: 200 })));

        const response = await client.downloadResponse('/files/empty');

        expect(response.body).toBeInstanceOf(Blob);
        expect(response.body.size).toBe(0);
    });

    it('resolves a Blob for a JSON body rather than decoding it', async () => {
        const client = makeClient(makeFetch(async () => jsonResponse({ id: 1 })));

        const response = await client.downloadResponse('/files/1');

        expect(await response.body.text()).toBe('{"id":1}');
    });

    it('rejects a non-ok response with an HttpError carrying its headers', async () => {
        const onResponseError = vi.fn();
        const client = makeClient(
            makeFetch(async () => jsonResponse({ message: 'not found' }, 404, { 'x-trace': 'abc' })),
            { onResponseError },
        );

        const error = await rejectionOf(client.downloadResponse('/files/missing'), HttpError);

        expect(error.status).toBe(404);
        expect(error.headers['x-trace']).toBe('abc');
        expect(onResponseError).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({ method: 'GET' }));
    });
});
