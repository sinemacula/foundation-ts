/**
 * Tests for FetchHttpClient honouring Retry-After in its opt-in retry policy.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { getEventListeners } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FetchHttpClient } from './fetch-http-client';
import type { FetchHttpClientOptions, FetchHttpClientRetryOptions } from './fetch-http-client';
import type { RequestInterceptor, ResponseErrorHandler, UnauthorizedHandler } from './http-client';
import { ApiErrorCode, CancelledError, HttpError, MaintenanceError, NetworkError } from './http-error';

/** The fetch call signature, so mock.calls carries a typed tuple. */
type FetchArgs = [input: Request | string | URL, init?: RequestInit];

/** A typed fetch stub. */
type FetchStub = ReturnType<typeof vi.fn<(...args: FetchArgs) => Promise<Response>>>;

/** A constructor of the error type a rejection is expected to have. */
type ErrorType<E extends Error> = new (...args: never[]) => E;

/** One scripted response: a status and its headers. */
type Scripted = readonly [status: number, headers?: Readonly<Record<string, string>>];

/** Seven seconds before the example date the HTTP-date cases name. */
const NOW = Date.parse('1994-11-06T08:49:30Z');

/** The body a recovered retry resolves with. */
const RECOVERED = { recovered: true };

/**
 * Build a fetch stub answering each call with the next scripted response, a 200
 * carrying JSON and any other status an empty body.
 */
function scripted(...responses: readonly Scripted[]): FetchStub {
    const fetchFn = vi.fn<(...args: FetchArgs) => Promise<Response>>();

    for (const [status, headers = {}] of responses) {
        fetchFn.mockImplementationOnce(async () =>
            status === 200
                ? new Response(JSON.stringify(RECOVERED), {
                      status,
                      headers: { 'content-type': 'application/json', ...headers },
                  })
                : new Response('', { status, headers }),
        );
    }

    return fetchFn;
}

/**
 * Build a fetch stub answering its first call with the given response and the
 * next with JSON.
 */
function recoveringAfter(first: (init?: RequestInit) => Response): FetchStub {
    return vi
        .fn<(...args: FetchArgs) => Promise<Response>>()
        .mockImplementationOnce(async (_input, init) => first(init))
        .mockImplementationOnce(async () => Response.json(RECOVERED));
}

/**
 * Build a response whose body stream the given start function drives.
 */
function streamed(
    status: number,
    headers: Readonly<Record<string, string>>,
    start: (controller: ReadableStreamDefaultController<Uint8Array>) => void,
): Response {
    return new Response(new ReadableStream<Uint8Array>({ start }), { status, headers });
}

/**
 * Build a response whose body fails at once, as on a connection reset.
 */
function resetBody(status: number, headers: Readonly<Record<string, string>> = {}): Response {
    return streamed(status, headers, controller => {
        controller.error(new TypeError('terminated'));
    });
}

/**
 * Build a retrying client against the stub, its backoff a spy waiting 10 ms.
 */
function makeClient(
    fetchFn: typeof fetch,
    retry: FetchHttpClientRetryOptions = {},
    extra: Partial<FetchHttpClientOptions> = {},
): FetchHttpClient {
    return new FetchHttpClient({
        baseUrl: 'https://api.example.com',
        fetchFn,
        retry: { attempts: 2, backoff: { delayFor: () => 10 }, ...retry },
        ...extra,
    });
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
 * Let promise callbacks run, without advancing time, until a timer is
 * scheduled.
 */
async function untilTimerScheduled(): Promise<void> {
    for (let turn = 0; turn < 100 && vi.getTimerCount() === 0; turn += 1) {
        await Promise.resolve();
    }

    expect(vi.getTimerCount()).toBe(1);
}

describe('FetchHttpClient - Retry-After', () => {
    beforeEach(() => {
        vi.useFakeTimers({ now: NOW });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    describe('the wait', () => {
        it('waits exactly the delay-seconds a 429 asks for, in place of the backoff', async () => {
            const fetchFn = scripted([429, { 'retry-after': '2' }], [200]);
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { backoff: { delayFor } });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(1_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);
            expect(fetchFn).toHaveBeenCalledTimes(2);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor).not.toHaveBeenCalled();
        });

        it.each([
            ['an IMF-fixdate', 'Sun, 06 Nov 1994 08:49:37 GMT'],
            ['an RFC 850 date', 'Sunday, 06-Nov-94 08:49:37 GMT'],
            ['an asctime date', 'Sun Nov  6 08:49:37 1994'],
        ])('waits until %s measured on the injected clock', async (_form, date) => {
            const fetchFn = scripted([429, { 'retry-after': date }], [200]);
            const client = makeClient(fetchFn, { now: () => NOW - 3_000 });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(9_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
        });

        it('measures an HTTP-date on the system time at each decision by default', async () => {
            const fetchFn = scripted(
                [429, { 'retry-after': 'Sun, 06 Nov 1994 08:49:37 GMT' }],
                [429, { 'retry-after': 'Sun, 06 Nov 1994 08:49:39 GMT' }],
                [200],
            );
            const client = makeClient(fetchFn);

            vi.advanceTimersByTime(2_000);

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(4_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);
            expect(fetchFn).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(1_999);
            expect(fetchFn).toHaveBeenCalledTimes(2);

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(fetchFn).toHaveBeenCalledTimes(3);
        });

        it('measures an HTTP-date on a system clock faked after construction', async () => {
            vi.useRealTimers();

            const fetchFn = scripted([429, { 'retry-after': 'Sun, 06 Nov 1994 08:49:37 GMT' }], [200]);
            const client = makeClient(fetchFn);

            vi.useFakeTimers({ now: NOW });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(6_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
        });

        it.each([502, 503, 504])('waits the Retry-After of a %s in place of the backoff', async status => {
            const fetchFn = scripted([status, { 'retry-after': '3' }], [200]);
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { backoff: { delayFor } });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(2_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor).not.toHaveBeenCalled();
        });

        it.each([
            [502, 'soon'],
            [503, ''],
            [504, '1.5'],
        ])('waits the backoff for a %s whose Retry-After is %j', async (status, value) => {
            const fetchFn = scripted([status, { 'retry-after': value }], [200]);
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { backoff: { delayFor } });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(9);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor).toHaveBeenCalledExactlyOnceWith(0);
        });

        it.each([
            ['a zero delay', '0'],
            ['a past date', 'Sun, 06 Nov 1994 08:49:00 GMT'],
        ])('retries %s on a zero timer', async (_case, value) => {
            const fetchFn = scripted([429, { 'retry-after': value }], [200]);
            const client = makeClient(fetchFn);

            const pending = client.get('/items');

            await untilTimerScheduled();
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(0);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(fetchFn).toHaveBeenCalledTimes(2);
        });

        it('waits a Retry-After as long as a timer can hold without shortening it', async () => {
            const fetchFn = scripted([503, { 'retry-after': '2147483' }], [200]);
            const client = makeClient(fetchFn, { maxRetryAfter: 2_147_483_647 });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(2_147_482_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
        });
    });

    describe('what is not retried', () => {
        it.each([
            ['no Retry-After', {}],
            ['a malformed Retry-After', { 'retry-after': 'soon' }],
            ['an empty Retry-After', { 'retry-after': '' }],
        ])('fails a 429 with %s at once, reported once', async (_case, headers) => {
            const fetchFn = scripted([429, headers], [200]);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, {}, { onResponseError });

            const error = await rejectionOf(client.get('/items'), HttpError);

            expect(error.status).toBe(429);
            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({ method: 'GET' }));
            expect(vi.getTimerCount()).toBe(0);
        });

        it.each([
            [429, '2'],
            [503, '2'],
            [429, 'Sun, 06 Nov 1994 08:49:37 GMT'],
            [503, '9'.repeat(400)],
        ])('fails a %s at once when its Retry-After of %s exceeds the bound', async (status, value) => {
            const fetchFn = scripted([status, { 'retry-after': value }], [200]);
            const delayFor = vi.fn(() => 10);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, { backoff: { delayFor }, maxRetryAfter: 1_999 }, { onResponseError });

            const error = await rejectionOf(client.get('/items'), HttpError);

            expect(error.status).toBe(status);
            expect(error.headers['retry-after']).toBe(value);
            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).toHaveBeenCalledExactlyOnceWith(error, expect.anything());
            expect(delayFor).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
        });

        it('retries a Retry-After exactly at the bound', async () => {
            const fetchFn = scripted([429, { 'retry-after': '2' }], [200]);
            const client = makeClient(fetchFn, { maxRetryAfter: 2_000 });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(2_000);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
        });

        it.each([
            ['retries', '30', 2],
            ['fails', '31', 1],
        ])('%s a Retry-After of %s seconds under the default bound', async (_verb, value, fetches) => {
            const fetchFn = scripted([429, { 'retry-after': value }], [200]);
            const client = makeClient(fetchFn);

            const settled = client.get('/items').catch((error: unknown) => error);

            await vi.advanceTimersByTimeAsync(30_000);
            await settled;

            expect(fetchFn).toHaveBeenCalledTimes(fetches);
        });

        it.each([
            ['retries', '0', 2],
            ['fails', '1', 1],
        ])('%s a Retry-After of %s under a zero bound', async (_verb, value, fetches) => {
            const fetchFn = scripted([429, { 'retry-after': value }], [200]);
            const client = makeClient(fetchFn, { maxRetryAfter: 0 });

            const settled = client.get('/items').catch((error: unknown) => error);

            await vi.advanceTimersByTimeAsync(1_000);
            await settled;

            expect(fetchFn).toHaveBeenCalledTimes(fetches);
        });

        it('does not retry a maintenance 503 with a short Retry-After', async () => {
            const body = { error: { status: 503, code: ApiErrorCode.MaintenanceMode, title: 'Maintenance' } };
            const fetchFn = vi.fn<(...args: FetchArgs) => Promise<Response>>(async () =>
                Response.json(body, { status: 503, headers: { 'retry-after': '1' } }),
            );
            const client = makeClient(fetchFn);

            const error = await rejectionOf(client.get('/items'), MaintenanceError);

            expect(error.headers['retry-after']).toBe('1');
            expect(fetchFn).toHaveBeenCalledOnce();
        });

        it.each([
            ['POST', (client: FetchHttpClient) => client.post('/items', {})],
            ['PUT', (client: FetchHttpClient) => client.put('/items', {})],
            ['PATCH', (client: FetchHttpClient) => client.patch('/items', {})],
            ['DELETE', (client: FetchHttpClient) => client.delete('/items')],
            ['send of a POST', (client: FetchHttpClient) => client.send('POST', '/items', { body: {} })],
        ] as const)('does not retry a %s refused with a 429 and a Retry-After', async (_verb, invoke) => {
            const fetchFn = scripted([429, { 'retry-after': '0' }], [200]);

            await expect(invoke(makeClient(fetchFn))).rejects.toBeInstanceOf(HttpError);

            expect(fetchFn).toHaveBeenCalledOnce();
        });

        it('does not read the clock for a status it never retries', async () => {
            const fetchFn = scripted([500, { 'retry-after': '1' }]);
            const now = vi.fn(() => NOW);

            await expect(makeClient(fetchFn, { now }).get('/items')).rejects.toBeInstanceOf(HttpError);

            expect(now).not.toHaveBeenCalled();
        });

        it.each([Number.NaN, -1])('makes a single attempt when attempts is %s', async attempts => {
            const fetchFn = scripted([429, { 'retry-after': '0' }], [503], [200]);

            await expect(makeClient(fetchFn, { attempts }).get('/items')).rejects.toBeInstanceOf(HttpError);

            expect(fetchFn).toHaveBeenCalledOnce();
        });

        it.each([
            ['a clock reading NaN', () => Number.NaN],
            [
                'a throwing clock',
                () => {
                    throw new TypeError('clock unavailable');
                },
            ],
        ])('retries a 503 without a Retry-After on the backoff, whatever %s', async (_case, now) => {
            const fetchFn = scripted([503], [200]);
            const client = makeClient(fetchFn, { now });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(10);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
        });

        it.each([
            ['a clock reading NaN', () => Number.NaN, RangeError],
            [
                'a throwing clock',
                () => {
                    throw new TypeError('clock unavailable');
                },
                TypeError,
            ],
        ])('rejects unreported with %s', async (_case, now, type) => {
            const fetchFn = scripted([429, { 'retry-after': '1' }], [200]);
            const onResponseError = vi.fn<ResponseErrorHandler>();

            await rejectionOf(makeClient(fetchFn, { now }, { onResponseError }).get('/items'), type);

            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).not.toHaveBeenCalled();
        });
    });

    describe('a body that fails after the status and headers arrive', () => {
        it('waits the Retry-After of a 503 whose body is reset, in place of the backoff', async () => {
            const fetchFn = recoveringAfter(() => resetBody(503, { 'retry-after': '3' }));
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { backoff: { delayFor } });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(2_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor).not.toHaveBeenCalled();
        });

        it('waits the Retry-After of a 429 whose body outlasts the timeout', async () => {
            const fetchFn = recoveringAfter(init =>
                streamed(429, { 'retry-after': '2' }, controller => {
                    init?.signal?.addEventListener('abort', () => {
                        controller.error(init.signal?.reason);
                    });
                }),
            );
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { backoff: { delayFor } }, { timeout: 1_000 });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(2_999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor).not.toHaveBeenCalled();
        });

        it('fails at once with the transport error, reported once, when the Retry-After exceeds the bound', async () => {
            const fetchFn = recoveringAfter(() => resetBody(503, { 'retry-after': '31' }));
            const delayFor = vi.fn(() => 10);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, { backoff: { delayFor } }, { onResponseError });

            const error = await rejectionOf(client.get('/items'), NetworkError);

            expect(error.message).toBe('GET https://api.example.com/items failed while reading the response body.');
            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({ method: 'GET' }));
            expect(delayFor).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
        });

        it.each([
            ['a 429 without a Retry-After', 429, {}],
            ['a 429 with a malformed Retry-After', 429, { 'retry-after': 'soon' }],
            ['a 500 with a Retry-After', 500, { 'retry-after': '3' }],
            ['a 200 with a Retry-After', 200, { 'retry-after': '3' }],
        ])('waits the backoff after the body of %s is reset', async (_case, status, headers) => {
            const fetchFn = recoveringAfter(() => resetBody(status, headers));
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { backoff: { delayFor } });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(9);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor).toHaveBeenCalledExactlyOnceWith(0);
        });
    });

    describe('cancellation', () => {
        it('rejects at once, unreported, when the caller aborts during the wait', async () => {
            const caller = new AbortController();
            const fetchFn = scripted([429, { 'retry-after': '5' }], [200]);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, {}, { onResponseError });

            const pending = rejectionOf(client.get('/items', { signal: caller.signal }), CancelledError);

            await vi.advanceTimersByTimeAsync(1_000);
            caller.abort();

            expect((await pending).message).toBe('GET https://api.example.com/items was cancelled before its retry.');
            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
            expect(getEventListeners(caller.signal, 'abort')).toStrictEqual([]);
        });

        it('rejects when the caller aborts before a zero wait fires', async () => {
            const caller = new AbortController();
            const fetchFn = scripted([429, { 'retry-after': '0' }], [200]);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, {}, { onResponseError });

            const pending = rejectionOf(client.get('/items', { signal: caller.signal }), CancelledError);

            await untilTimerScheduled();
            caller.abort();

            await pending;
            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
        });

        it('rejects without waiting when the caller aborts as the wait is decided', async () => {
            const caller = new AbortController();
            const fetchFn = scripted([429, { 'retry-after': 'Sun, 06 Nov 1994 08:49:37 GMT' }], [200]);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(
                fetchFn,
                {
                    now: () => {
                        caller.abort();

                        return NOW;
                    },
                },
                { onResponseError },
            );

            await rejectionOf(client.get('/items', { signal: caller.signal }), CancelledError);

            expect(fetchFn).toHaveBeenCalledOnce();
            expect(onResponseError).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
        });

        it('leaves nothing attached after a completed wait, so a later abort changes nothing', async () => {
            const caller = new AbortController();
            const fetchFn = scripted([429, { 'retry-after': '1' }], [200]);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, {}, { onResponseError });

            const pending = client.get('/items', { signal: caller.signal });

            await vi.advanceTimersByTimeAsync(1_000);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(getEventListeners(caller.signal, 'abort')).toStrictEqual([]);

            caller.abort();

            expect(onResponseError).not.toHaveBeenCalled();
            expect(vi.getTimerCount()).toBe(0);
        });
    });

    describe('the budget and the final failure', () => {
        it('recovers from two 429s within two retries', async () => {
            const fetchFn = scripted([429, { 'retry-after': '1' }], [429, { 'retry-after': '1' }], [200]);
            const client = makeClient(fetchFn);

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(2_000);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(fetchFn).toHaveBeenCalledTimes(3);
        });

        it('reports the final 429 once with its headers, reading neither the clock nor the backoff for it', async () => {
            const fetchFn = scripted([429, { 'retry-after': '1' }], [429, { 'retry-after': '2', 'x-attempt': '2' }]);
            const now = vi.fn(() => NOW);
            const delayFor = vi.fn(() => 10);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, { attempts: 1, backoff: { delayFor }, now }, { onResponseError });

            const pending = rejectionOf(client.get('/items'), HttpError);

            await vi.advanceTimersByTimeAsync(1_000);

            const error = await pending;

            expect([error.headers['retry-after'], error.headers['x-attempt']]).toStrictEqual(['2', '2']);
            expect(onResponseError).toHaveBeenCalledExactlyOnceWith(error, expect.objectContaining({ method: 'GET' }));
            expect(now).toHaveBeenCalledOnce();
            expect(delayFor).not.toHaveBeenCalled();
        });

        it('reports nothing for a request opting out of notification', async () => {
            const fetchFn = scripted([429, { 'retry-after': '1' }], [429, { 'retry-after': '1' }]);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, { attempts: 1 }, { onResponseError });

            const pending = rejectionOf(client.get('/items', { notifyOnError: false }), HttpError);

            await vi.advanceTimersByTimeAsync(1_000);
            await pending;

            expect(fetchFn).toHaveBeenCalledTimes(2);
            expect(onResponseError).not.toHaveBeenCalled();
        });

        it('advances the backoff index across a Retry-After wait', async () => {
            const fetchFn = scripted([503], [429, { 'retry-after': '1' }], [503], [200]);
            const delayFor = vi.fn(() => 10);
            const client = makeClient(fetchFn, { attempts: 3, backoff: { delayFor } });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(1_020);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(delayFor.mock.calls).toStrictEqual([[0], [2]]);
        });

        it('waits the Retry-After of a 503 an interceptor throws', async () => {
            const fetchFn = scripted([200]);
            const interceptor = vi
                .fn<RequestInterceptor>()
                .mockImplementationOnce(() => {
                    throw new HttpError(503, 'Unavailable.', null, { headers: { 'retry-after': '2' } });
                })
                .mockImplementation(request => request);
            const client = makeClient(fetchFn, {}, { requestInterceptors: [interceptor] });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(1_999);
            expect(interceptor).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(fetchFn).toHaveBeenCalledOnce();
        });
    });

    describe('with the 401 refresh', () => {
        /**
         * Build a retrying client whose unauthorized handler always refreshes.
         */
        function refreshingClient(fetchFn: typeof fetch) {
            const onUnauthorized = vi.fn<UnauthorizedHandler>().mockResolvedValue(true);
            const onResponseError = vi.fn<ResponseErrorHandler>();
            const client = makeClient(fetchFn, {}, { onUnauthorized, onResponseError });

            return { client, onUnauthorized, onResponseError };
        }

        it('rejects 401, 429, 401 with the 401 after one refresh', async () => {
            const fetchFn = scripted([401], [429, { 'retry-after': '1' }], [401]);
            const { client, onUnauthorized, onResponseError } = refreshingClient(fetchFn);

            const pending = rejectionOf(client.get('/items'), HttpError);

            await vi.advanceTimersByTimeAsync(1_000);

            const error = await pending;

            expect(error.status).toBe(401);
            expect(fetchFn).toHaveBeenCalledTimes(3);
            expect(onUnauthorized).toHaveBeenCalledOnce();
            expect(onResponseError).toHaveBeenCalledExactlyOnceWith(error, expect.anything());
        });

        it('recovers 429, 401, 200 through one refresh', async () => {
            const fetchFn = scripted([429, { 'retry-after': '1' }], [401], [200]);
            const { client, onUnauthorized, onResponseError } = refreshingClient(fetchFn);

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(1_000);

            await expect(pending).resolves.toStrictEqual(RECOVERED);
            expect(onUnauthorized).toHaveBeenCalledOnce();
            expect(onResponseError).not.toHaveBeenCalled();
        });
    });

    describe('the transport observer', () => {
        it('observes each exchange of a Retry-After retry as reachable', async () => {
            const onTransport = vi.fn();
            const client = makeClient(scripted([429, { 'retry-after': '1' }], [200]), {}, { onTransport });

            const pending = client.get('/items');

            await vi.advanceTimersByTimeAsync(1_000);
            await pending;

            expect(onTransport.mock.calls.map(([reachable]) => reachable)).toStrictEqual([true, true]);
        });

        it('observes a body failure after a Retry-After retry as reachable, then unreachable', async () => {
            const fetchFn = scripted([429, { 'retry-after': '1' }]).mockResolvedValueOnce(
                resetBody(200, { 'content-type': 'application/json' }),
            );
            const onTransport = vi.fn();
            const client = makeClient(fetchFn, { attempts: 1 }, { onTransport });

            const pending = rejectionOf(client.get('/items'), NetworkError);

            await vi.advanceTimersByTimeAsync(1_000);
            await pending;

            expect(onTransport.mock.calls.map(([reachable]) => reachable)).toStrictEqual([true, true, false]);
        });
    });

    describe('send and downloadResponse', () => {
        it.each([
            ['send a GET', (client: FetchHttpClient) => client.send('GET', '/items')],
            ['downloadResponse', (client: FetchHttpClient) => client.downloadResponse('/files/1')],
        ] as const)('follows the Retry-After of a %s', async (_case, invoke) => {
            const fetchFn = scripted([429, { 'retry-after': '1' }], [200, { 'x-attempt': '2' }]);

            const pending = invoke(makeClient(fetchFn));

            await vi.advanceTimersByTimeAsync(999);
            expect(fetchFn).toHaveBeenCalledOnce();

            await vi.advanceTimersByTimeAsync(1);

            const response = await pending;

            expect(response.status).toBe(200);
            expect(response.headers['x-attempt']).toBe('2');
        });
    });
});

describe('FetchHttpClient - Retry-After bound validation', () => {
    it.each([
        ['NaN', Number.NaN],
        ['negative', -1],
        ['above the timer maximum', 2_147_483_648],
        ['Infinity', Number.POSITIVE_INFINITY],
    ])('rejects a maxRetryAfter that is %s', (_case, maxRetryAfter) => {
        /**
         * Construct a client with the out-of-range bound.
         */
        const construct = (): FetchHttpClient => makeClient(scripted(), { maxRetryAfter });

        expect(construct).toThrow(RangeError);
        expect(construct).toThrow(
            `The retry maxRetryAfter must be a number from 0 to 2147483647 ms, got ${String(maxRetryAfter)}.`,
        );
    });

    it.each([0, 2_147_483_647])('accepts a maxRetryAfter of %s', maxRetryAfter => {
        expect(makeClient(scripted(), { maxRetryAfter })).toBeInstanceOf(FetchHttpClient);
    });
});
