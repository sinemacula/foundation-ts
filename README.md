<h1 align="center">Foundation</h1>

<div align="center">

[![Latest Stable Version](https://img.shields.io/npm/v/@sinemacula/foundation.svg)](https://www.npmjs.com/package/@sinemacula/foundation)
[![Node Version](https://img.shields.io/node/v/@sinemacula/foundation.svg)](https://www.npmjs.com/package/@sinemacula/foundation)
[![Build Status](https://github.com/sinemacula/foundation-ts/actions/workflows/tests.yml/badge.svg?branch=master)](https://github.com/sinemacula/foundation-ts/actions/workflows/tests.yml)
[![Quality Gates](https://github.com/sinemacula/foundation-ts/actions/workflows/quality-gates.yml/badge.svg?branch=master)](https://github.com/sinemacula/foundation-ts/actions/workflows/quality-gates.yml)
[![Maintainability](https://qlty.sh/gh/sinemacula/projects/foundation-ts/maintainability.svg)](https://qlty.sh/gh/sinemacula/projects/foundation-ts)
[![Code Coverage](https://qlty.sh/gh/sinemacula/projects/foundation-ts/coverage.svg)](https://qlty.sh/gh/sinemacula/projects/foundation-ts)
[![Total Downloads](https://img.shields.io/npm/dt/@sinemacula/foundation.svg)](https://www.npmjs.com/package/@sinemacula/foundation)
[![License](https://img.shields.io/github/license/sinemacula/foundation-ts.svg)](LICENSE)

</div>

`@sinemacula/foundation` is the platform-agnostic core of the Sine Macula application kernels: configuration, HTTP,
sessions, queries, realtime, storage and the rest of the shared client logic, as small port-driven TypeScript units
with no framework, DOM or Node-only dependencies.

## How It Works

Applications do not consume this package directly. Each platform kernel (web, mobile) boots the foundation core, binds
its generic contracts to the platform's router and UI, and layers its own services on top. Everything
platform-specific arrives through a port.

| Area                 | What it provides                                                                                                   | Port / contract           |
|----------------------|--------------------------------------------------------------------------------------------------------------------|---------------------------|
| `src/analytics/`     | Records product events through a swappable tracker (console + no-op adapters), plus route page tracking            | `AnalyticsTracker`        |
| `src/app/`           | The boot core: `bootFoundationCore` runs the agnostic phases, plus the service registry and base wiring            | `bootFoundationCore`      |
| `src/authorization/` | Evaluates flat permission grants with the server's `*` glob grammar                                                | `PermissionSet` (no port) |
| `src/config/`        | Reads typed configuration from environment sources, fetches the runtime document and freezes the repository        | `EnvironmentSource`       |
| `src/connectivity/`  | The connectivity-observation contract each platform adapts                                                         | `ConnectivityMonitor`     |
| `src/feature-flags/` | Resolves feature flags through a swappable provider (static adapter included)                                      | `FeatureFlags`            |
| `src/http/`          | HTTP client: a fetch adapter behind a port, a typed error hierarchy, and bearer-token attach + refresh-and-retry   | `HttpClient`              |
| `src/i18n/`          | Locale, time-zone and format preferences plus a numeric date codec, free of any rendering library                  | `LocaleService`           |
| `src/logging/`       | A minimal logging port with console and no-op adapters                                                             | `Logger`                  |
| `src/notifications/` | The toast and confirm-dialog ports each platform's notification services implement                                 | `Toaster` / `Confirmer`   |
| `src/query/`         | Resource queries: the `ApiQuery` builder, a typed filter DSL, envelope mapping and `ResourceClient`                | `ResourceClient`          |
| `src/realtime/`      | Live connections behind a port: a WebSocket adapter plus the exponential-backoff reconnect platform adapters share | `RealtimeConnection`      |
| `src/reporting/`     | Error reporting through a swappable reporter and a breadcrumb trail                                                | `ErrorReporter`           |
| `src/router/`        | The navigation middleware contract and pipeline, generic over each platform's route and location types             | `RouteMiddleware`         |
| `src/session/`       | The session core: lifecycle, refresh outcomes, async persistence and a default auth gateway (body or cookie)       | `SessionApi`              |
| `src/storage/`       | A synchronous key-value storage port with in-memory and key-namespacing adapters                                   | `KeyValueStorage`         |
| `src/support/`       | Shared primitives: service holders, deep freeze and record guards                                                  | -                         |
| `src/theme/`         | Colour-scheme state: preference resolution and the OS-source and applier ports                                     | `ColorSchemeService`      |

## Installation

```bash
npm install @sinemacula/foundation
```

The `exports` map resolves to the compiled `dist/` and the `prepare` script builds it, so a git dependency
(`github:sinemacula/foundation-ts#<ref>`) installs the same output as the registry tarball.

There is no barrel: import each module by its subpath. The `exports` map is the public surface; anything unlisted is
internal.

```ts
import { Environment } from '@sinemacula/foundation/config/environment';
import { MemoryStorage } from '@sinemacula/foundation/storage/memory-storage';
```

## Usage

### Bootstrapping

A kernel boots the core through `@sinemacula/foundation/app/boot-foundation-core`, supplying its storage,
notification and fetch seams. The core runs the runtime environment, configuration, storage, feature flags,
notifications, observability and HTTP client phases in that order, and calls the kernel's module registration before
building the client so modules can contribute interceptors.

```ts
const core = await bootFoundationCore({ ...options, runtime: { url: '/runtime-env.json' } }, { fetchFn });
```

`runtime` is optional; omit it where configuration ships with the build, as on mobile. When set, the document must
load within `timeout` (default 5000 ms). A 404 counts as empty, an invalid `timeout` rejects with a `RangeError`, and
any other failure rejects with a `RuntimeEnvironmentError`. The installed services are then available through
`@sinemacula/foundation/app/services`.

### HTTP responses

The `HttpClient` verbs resolve only the decoded body. `send(method, path, { body, ...options })` and
`downloadResponse(path, options)` resolve `{ status, headers, body }` through the same interceptors, refresh, timeout,
cancellation, retry and error notification. `send` can give a DELETE a body, which `delete` cannot, and rejects a GET
given any body but `undefined` with a `TypeError` before any interceptor runs. `send<Blob>` does not decode a Blob;
`download` and `downloadResponse` do.

Headers are a frozen record keyed by lower-case name, so look them up as `headers['etag']`. A name repeated in the
response has its values joined with a comma and a space, and `set-cookie` and `set-cookie2` are omitted. `HttpError` and
`ResponseParseError` carry the same record, as in `error.headers['retry-after']`. A 304 is not a success: it rejects as
an `HttpError`, so pass `notifyOnError: false` on a conditional GET to keep it from the response-error handler.

Browsers expose a cross-origin response's headers beyond the CORS-safelisted ones only when the API lists them in
`Access-Control-Expose-Headers`, by name for a credentialed request, where `*` does not apply. A request header such as
`If-Match` must also be allowed by the preflight.

When the API's contract calls for returning an entity tag, send it exactly as received, quotes and any `W/` prefix
included; never strip or rebuild it. For an API that takes its tags back in `If-Match`:

```ts
const read = await api().send('GET', 'widgets/1');
const widget = unwrapItem(read.body, toWidget);
const tag = read.headers['etag'];

if (tag === undefined) {
    throw new Error('The widget was served without an entity tag.');
}

const written = await api().send('PATCH', 'widgets/1', { body: { name: 'Renamed' }, headers: { 'if-match': tag } });
const nextTag = written.headers['etag'];
```

### HTTP retries

Transient and status retries are off unless a policy is given: `http.retry` at boot, or `retry` on `FetchHttpClient`. A
`client` factory receives the policy as `tools.retry` and applies it itself. The 401 refresh retry is separate.

```ts
const core = await bootFoundationCore(
    { ...options, http: { retry: { attempts: 2, maxRetryAfter: 10_000 } } },
    { fetchFn },
);
```

The policy retries only GETs, `send('GET')` and `downloadResponse` included, and never a write: repeating one safely
needs an idempotency key, which is the caller's decision. For a GET:

- a 429, 502, 503 or 504 whose `Retry-After` parses, as delay-seconds or any of the three HTTP-date forms, waits exactly
  that long, or fails at once when that exceeds `maxRetryAfter` (30 seconds by default), even when its body then fails;
- any other `NetworkError`, `TimeoutError` included, waits the backoff, equal-jittered `ExponentialBackoff` by default;
- a 502, 503 or 504 `HttpError` without a usable `Retry-After` waits the backoff, and a 429 without one is not retried;
- a `MaintenanceError` or `CancelledError` never is.

Each wait spends one of the `attempts` (2 by default). The response-error handler is called once, for the final failure,
when the final attempt resolved its request and `notifyOnError` is not false; a cancellation, such as an abort during a
wait, which rejects at once with a `CancelledError`, and a throw from the clock or the backoff are not reported.
Interceptors re-run on each attempt. The timeout covers each attempt, not the waits, and `maxRetryAfter` bounds each
`Retry-After` wait, not a backoff or the whole request. HTTP-dates are measured on the client clock, `retry.now`, which
defaults to `Date.now`. There is no per-request opt-out: a GET that must not be retried this way goes through a client
without a policy.

`Retry-After` dates are matched strictly (case-sensitive names, single spaces, `GMT`), and a malformed value counts as
absent. In a browser, a cross-origin `Retry-After` is visible only when the API lists it in
`Access-Control-Expose-Headers`; without it a 429 is not retried and a 502, 503 or 504 waits the backoff.

For what the policy does not retry, such as a write refused with a 429 or a `MaintenanceError`,
`@sinemacula/foundation/http/retry-after` reads the same header as milliseconds, or `null` when absent or malformed.
Bound the result before waiting on it:

```ts
const wait = parseRetryAfter(error.headers['retry-after']);
```

Let one layer retry, since stacked retries multiply. TanStack Query retries a failed query three times by default, so
with two client retries one failing GET makes up to twelve requests: set its `retry: false`. Unlike TanStack Query, the
client does not pause retries while offline.

### Request language

`createAcceptLanguageInterceptor` (`http/accept-language-interceptor`) sends the application's locale as
`Accept-Language`, so an API that translates its messages can answer in the language on screen rather than the browser's
or the platform's. Kernels opt in by adding it to the preset interceptors; it reads the provider each time a request
goes out, so a locale change applies to the next request.

```ts
const acceptLanguage = createAcceptLanguageInterceptor({ getLocale: () => activeLocale() });

const core = await bootFoundationCore(
    { ...options, http: { ...options.http, interceptors: [...(options.http?.interceptors ?? []), acceptLanguage] } },
    { fetchFn },
);
```

A request that already carries `Accept-Language`, from its own headers or the client's defaults, keeps it. While the
provider returns `null` or anything but a single basic language range other than `*`, the header is left to the
platform. The value is a preference: it goes out as returned, without a fallback list, and the server chooses the
language. `Accept-Language` is a CORS-safelisted request header while its value is at most 128 bytes of
`0-9 A-Z a-z space * , - . ; =`, so on its own it adds no preflight. Cacheable responses selected by it should carry
`Vary: Accept-Language`.

### Querying

`ApiQuery` speaks the `sinemacula/laravel-api-toolkit` query grammar. It is immutable: every call returns a new
query.

```ts
const query = ApiQuery.create()
    .where('status', 'active')
    .orWhere([q => q.where('role', 'admin').where('verified', true), q => q.where('role', 'owner')])
    .whereHas('posts', q => q.where('published', true))
    .search('ada')
    .orderBy('name')
    .limit(25)
    .fieldsFor('user', ['id', 'name', 'aggregates'])
    .aggregatesFor('user', ['posts_count']);
// filters={"status":"active","$or":[{"role":"admin","verified":true},{"role":"owner"}],
//          "$has":{"posts":{"published":true}}}&search=ada&order=name&limit=25
//          &fields[user]=id,name,aggregates&aggregates[user]=posts_count
```

- Filter calls AND together and never replace or widen an earlier condition: a different value for a field, a
  colliding operator or a second `orWhere` group is ANDed beside the first under `$and`. Rebuild from a base query
  to change a condition.
- `andWhere` / `orWhere` take one builder per document; keys inside a document AND together. An empty group or
  document throws a `QueryError`.
- Repeated `whereRelation` calls on one relation merge into one document, as do repeated `whereHas` calls, so the
  same related row must match all of them. `whereHasNot` conditions never merge.
- Free-text search is the `search` parameter (`search(term)`), never a filter operator.
- Aggregates render under the record's `aggregates` field only when `aggregates` is in `fields[type]` or the
  resource's default fields.
- `withTrashed()` / `onlyTrashed()` set `trashed=with` / `trashed=only`.
- Changing the filters, search, soft-delete visibility or order drops any cursor token but keeps cursor pagination;
  `limit` and `page` keep it. Random order under cursor pagination throws.
- `fieldsFor(type, [])` requests only the fixed fields and `aggregatesFor(type, [])` suppresses the default
  aggregates.
- `$`-prefixed field or relation names, non-finite numbers, blank field or aggregate names, and a page or limit that
  is not a positive integer throw a `QueryError`.
- `resourcePath(path, id)` (`query/resource-path`) joins a collection path and a raw id with one slash, trimming
  trailing path slashes and leading id slashes, and percent-encodes each `/`-separated id segment. After trimming, an
  empty, `.` or `..` segment, or a lone surrogate, throws a `QueryError`. The path must be trusted path text without a
  query or fragment and is otherwise used unchanged. `ResourceClient` builds its item paths with it, so an invalid id
  rejects before a request is sent.
- `ResourceClient.list` returns the mapped `items`, `meta`
  (`{ mode: 'length-aware', total, totalCapped, count, hasMore }`, `{ mode: 'cursor', hasMore }`, or `null`), the
  pagination `links`, and `nextCursor` / `prevCursor` read from them.
- `totalCapped` is true when more items match than `total` reports: offset pages stop at the toolkit's offset cap, so
  show `total` as a lower bound, such as `10,000+`, and page the whole set with `useCursorPagination()` and
  `cursor(nextCursor)`. An omitted `total_capped` reads as false for older servers; a non-boolean one makes `meta` null.

Compose `resourcePath` for requests `ResourceClient` does not make, such as nested resources and actions. Slashes
inside an id still separate segments, so an id can address a nested route.

```ts
import { resourcePath } from '@sinemacula/foundation/query/resource-path';

const post = resourcePath('posts', postId);

await api().get(resourcePath(`${post}/comments`, commentId));
await api().post(`${post}/publish`);
```

The toolkit enforces cost caps server-side and answers a request over one with a 422. The defaults are: `limit` 100,
3 order keys, 5 aggregates, an offset of 500000 rows, 500 `$in` items, 100 filter nodes, a filter depth of 3, and
8192 bytes of encoded filters.

### Realtime

`WebSocketConnection` (`realtime/web-socket-connection`) reconnects after any close or socket error it did not initiate,
with an equal-jittered `ExponentialBackoff` by default so clients dropped together do not return together. The backoff
resets only once a socket has stayed open for `STABLE_CONNECTION_MS` (5 s), so a server that accepts and closes at once
still sees growing delays. `disconnect()` stops reconnecting until the next `connect()`.

`beforeReconnect` receives an `AbortSignal` that aborts on `disconnect()`, and skips the attempt when it resolves
`false` or rejects. Map a classified refresh explicitly and act on its outcome only while the signal is live:

```ts
const connection = new WebSocketConnection({
    url: () => `wss://example.test/realtime?token=${readAccessToken()}`,
    beforeReconnect: async signal => {
        const outcome = await coordinator.refresh();

        if (signal.aborted) {
            return false;
        }

        switch (outcome.kind) {
            case 'refreshed':
                return true;
            case 'retryable':
            case 'superseded':
                return false;
            case 'failed':
                reporter.captureError(outcome.error);

                if (!signal.aborted) {
                    connection.disconnect();
                }

                return false;
            case 'rejected':
            case 'interactionRequired':
                connection.disconnect();

                return false;
        }
    },
    onError: error => reporter.captureError(error),
});

connection.on('order.updated', message => applyOrderUpdate(JSON.parse(message.data)));
connection.connect();
```

`on('message')` receives every text frame; a `{ event, data }` envelope also reaches that event's subscribers, with a
non-string `data` re-serialised as JSON. Binary frames are dropped and reported to `onError`, and `send()` throws
unless the socket is open. Each `on` / `onStateChange` call is its own registration, a delivery reaches the handlers
registered when it started, and state changes made from a handler are delivered in order after the current one.
`onError` receives failures the connection contains (a throwing subscriber, `url()` builder or socket factory); the
same failure inside `connect()` throws a `RealtimeError` with the original as its `cause`. `realtime/subscribers`
exports the registries behind these rules for other transport adapters, and `support/subscriber-list` the list itself.

### Contained failures

`StaticFeatureFlags`, `ColorSchemeService`, `TimeZoneService`, `FormatPreferencesService` and `installPageTracking` take
an optional `onError` sink, as `WebSocketConnection` does: a synchronous throw from a change handler, listener, tracker
or breadcrumb trail goes to the sink and never stops the others or reaches the caller. Flag-change handlers and
preference listeners follow the realtime registration rules: each subscribe is its own registration, a change reaches
the handlers registered when it was made, and a change made from a handler is delivered after the current one. Page
tracking records only completed navigations, by path: query strings and hashes never reach the tracker or the trail.

### Time zones

`TimeZoneService` holds the device's time-zone preference: `system`, stored as intent, or an IANA zone the user picked,
persisted raw under `timeZone`. `resolved()` is the zone to format with. A stored zone the runtime cannot use renders in
the system zone, reaches `onError` and stays stored for a runtime that can; a failing system source falls back to UTC.
`setPreference()` throws an `I18nError` for an unknown zone or a numeric offset such as `+01:00`, which has no daylight
saving rules. Browsers have no zone-change event, so the platform source signals moments the zone may have moved (focus,
visibility) and `refresh()` re-reads it on demand. Listeners hear preference and resolved-zone changes, not the current
state, so apply `resolved()` when wiring.

An account's zone stays with the app, as the locale does: the account zone, then the device preference, then the system
zone. Apply it over `resolved()`, never through `setPreference()`, which would overwrite the device's choice.

### Format preferences

`FormatPreferencesService` holds the clock (`auto`, `h12` or `h23`) and the numeric date format (`auto`, or an explicit
`{ order, separator }`) as one JSON snapshot under `formatPreferences`. `update()` takes a partial patch, throws an
`I18nError` for an unknown key or value, and notifies listeners when the snapshot changed. `auto` is stored as `auto`,
never as what it resolved to. A stored value this version does not know reads as `auto` and, like any unknown key,
survives updates to the other preference. Apps choose which combinations to offer and how to label them; labels are
never stored. Apply an explicit clock as the Intl `hourCycle` option with `hour12` removed, since `hour12` wins.

`resolveNumericDateShape(locale, pref)` turns a preference into a shape: the field order, the text around the fields,
the minimum day and month widths, and the locale's digits. Under `auto` it reads all of these from what the runtime
renders, so results follow the runtime's locale data. `formatNumericDate()` and `parseNumericDate()` work on a Gregorian
`{ year, month, day }` with no time zone, from year 1 to 9999: reduce a timestamp to its date in the zone you choose
first. Parsing follows the shape exactly once bidirectional marks are dropped and space separators read as spaces. It
takes one or two-digit days and months, a four-digit year, and locale or ASCII digits, and returns `null` for anything
else, including impossible dates. It never guesses another order or pivots a two-digit year.

```ts
const shape = resolveNumericDateShape(locale, formatPreferences().preferences().numericDate);

formatNumericDate({ year: 2026, month: 3, day: 4 }, shape); // en-US "3/4/2026", en-GB "04/03/2026"
parseNumericDate(input, shape); // { year, month, day } or null
```

### Adapter contracts

Each port a platform adapts ships a Vitest contract suite to run against its adapters, under the area's `test-support`:
`describeFeatureFlagsContract`, `describeRealtimeContract`, `describeSessionPersistenceContract`,
`describeSessionRecordStoreContract`, `describeSessionLockContract`, `describeKeyValueStorageContract` and
`describeConnectivityMonitorContract`. An adapter
proves its behaviour by running the suite from its own tests:

```ts
import { describeFeatureFlagsContract } from '@sinemacula/foundation/feature-flags/test-support/feature-flags-contract';

describeFeatureFlagsContract({
    create(initial) {
        const flags = new RemoteFeatureFlags(initial);

        return { flags, change: next => flags.update(next) };
    },
});
```

`session/test-support/fake-auth-server` serves the session endpoints from memory, with rotation, its grace window,
replay revocation, cookie sign-out, a browser that blocks the cookie and `stepUp` access tokens, for integration tests
of a session wiring.

### Offline detection

`ConfirmedConnectivityMonitor` wraps a platform `ConnectivityMonitor` and publishes a change only once a
`ReachabilityProbe` confirms it: two or more consecutive results disagreeing with the published state, spanning
`offlineAfter` to go offline or `onlineAfter` to come back (5 seconds each by default). One agreeing result discards the
run, so an intermittent connection keeps its current state instead of flapping. It probes every `probeInterval` (1.5
seconds) while confirming, every `heartbeatInterval` (30 seconds) while online so a silent loss is still found, and on a
backoff capped at 30 seconds while offline. A probe that rejects, resolves anything but `true` or outlives
`probeTimeout` (5 seconds) is unreachable. Platform events and `hint(reachable)` only bring the next probe forward:
pass `http.onTransport: reachable => monitor.hint(reachable)` to `bootFoundationCore` so a failing request triggers a
check. The initial state is the platform's, unconfirmed. Stop the monitor while the application is in the background;
results further apart than a probe cycle never count towards one window.

### Pending sign-in details

A gateway that knows more about a pending sign-in than `credential` and `requires`, such as the second factors the
account has, describes it in an interface extending `PendingAuthentication` and names that as the third type parameter
of `SessionApi`. `loginWithCredentials`, `refreshSession` and `switchSession` infer it from the context, so an
`interactionRequired` outcome reads it without a cast; the core returns the gateway's pending object unchanged and never
persists it. A context annotated, or a call given type arguments, that stops before the pending type falls back to the
base shape. The default gateway reads only `pending_credential` and `requires`.

```ts
interface ChallengePending extends PendingAuthentication {
    readonly factors: readonly string[];
}

const api: SessionApi<SessionUser, PasswordCredentials, ChallengePending> = createAccountApi(http);
const outcome = await loginWithCredentials(state, { ...context, api }, credentials);

if (outcome.kind === 'interactionRequired') {
    showSecondFactor(outcome.pending.factors);
}
```

### Completed sign-in details

A gateway whose API returns more than tokens with a completed sign-in, such as recovery codes shown only once, returns
it as the `authenticated` result's `details`, never inside `tokens`, and names its type as the fourth type parameter of
`SessionApi`. `loginWithCredentials` hands it to that call's `onDetails` once, synchronously, as soon as the gateway
answers and before the session is installed, so it arrives even when the sign-in then fails or is superseded; receiving
it does not mean the sign-in succeeded. The core puts it in no state, persisted session, outcome or error of its own,
and drops it when no `onDetails` is given. A synchronous throw from `onDetails` fails the sign-in, discarding the issued
session, and propagates unchanged, so keep the details out of what it throws. A returned promise is neither awaited nor
handled. A context or call that stops before the details type reads them as `unknown`. The default gateway returns none;
an API that sends them implements `SessionApi`.

```ts
interface RecoveryDetails {
    readonly recoveryCodes: readonly string[];
}

const api: SessionApi<SessionUser, PasswordCredentials, PendingAuthentication, RecoveryDetails> =
    createAccountApi(http);

await loginWithCredentials(state, { ...context, api }, credentials, {
    onDetails: details => holdRecoveryCodes(details.recoveryCodes),
});
```

### Refused refresh cookies

With the cookie transport, a browser that blocks the API's refresh cookie signs in, then sends its first refresh without
the cookie. The refresh is still `rejected` and clears the session. A gateway that knows the request carried no refresh
cookie gives the rejection `reason: 'missingCookie'`, which the refresh outcome keeps, so the application can check
`outcome.kind === 'rejected' && outcome.reason === 'missingCookie'` to explain the sign-out. The reason does not say the
cookie was blocked, since one that expired or was cleared is missing too. APIs pick their own code for this refusal: in
cookie transport, the default gateway gives a rejection this reason when the response is a 401 whose `error.code`
matches `missingRefreshCookieCode`. Without this option, its rejections carry no reason.

### Step-up authentication

An API that needs the person to confirm who they are again answers 401 with a Bearer or DPoP
`insufficient_user_authentication` challenge (RFC 9470). The client never offers that 401 to the unauthorized handler,
so it spends no refresh and sends no second request: the call rejects with the `HttpError`, which the default
response-error handler ignores like any 401. `readStepUpChallenge(error)` from
`@sinemacula/foundation/http/step-up-challenge` returns what the challenge asks for, `{ acrValues, maxAgeSeconds }`, or
null for any other failure. A cross-origin API must list `WWW-Authenticate` in `Access-Control-Expose-Headers`, or the
browser hides the challenge and the 401 is treated as an expired token.

Confirming the person is the application's job. Read `sessionIdentity(state)` before sending the request the API may
refuse, not after the refusal, which can arrive once another session is held; then pass it to `replaceAccessToken` with
the access token and expiry the confirmation issued. The held refresh token is always kept, so the confirmation must
leave the refresh credential unchanged. Send the confirmation through the client without an explicit `Authorization`
header, which a 401 retry keeps, so a token that expired while the person typed is still refreshed. The outcome is
`replaced`; `superseded` when the session was signed out or replaced meanwhile, and the token discarded; or `failed`
when the exchange lock failed or the token could not be persisted, in which case it may still be in state, unsaved,
until a hydration or refresh persists it or adopts a version another context persisted over it. The client does not
retry the refused request; send it again once the token is replaced.

```ts
async function pay(payment: Payment): Promise<void> {
    const session = sessionIdentity(state);

    try {
        await api().post('payments', payment);
    } catch (error) {
        const challenge = readStepUpChallenge(error);

        if (challenge === null) {
            throw error;
        }

        const { accessToken, expiresAtEpochMs } = await confirmIdentity(challenge);
        const outcome = await replaceAccessToken(state, context, { session, accessToken, expiresAtEpochMs });

        if (outcome.kind === 'superseded') {
            throw new Error('The session changed before the payment was confirmed.');
        }

        if (outcome.kind === 'failed') {
            throw outcome.error;
        }

        await api().post('payments', payment);
    }
}
```

`confirmIdentity` stands for the application's own confirmation, which sends its request after `session` is read and
resolves the access token it issued.

### Switching accounts

A person who belongs to several accounts or tenants moves the held session to another with
`switchSession(state, context, input)`. The gateway implements the optional `SessionApi.switch(input, refreshToken)`,
which presents the held refresh credential as a refresh does, and names the input's type as the fifth type parameter of
`SessionApi`; the context infers it, so the input is checked without a cast, and a context or call that stops before it
cannot switch. A gateway without `switch` compiles unchanged, and `switchSession` throws a `SessionError` for one before
anything is sent. The default gateway has none, since the route and input are the application's: spread it and add
`switch`, which, like the gateway's own session requests, passes `retryOnUnauthorized: false` and, in cookie transport,
sends credentials and the `X-Requested-With` header.

The gateway's answer must say whether the server switched. `retryable` and `failed` mean it provably did not: an error
the API itself answered (408 and 429 `retryable`, any other refusal `failed`) or a failure before the request was sent.
`destinationRefused` is the destination refused, `rejected` the refresh credential refused, and `interactionRequired` a
destination that needs a further step. Anything else, such as a proxy's 502 or 504, a timeout or a success response that
cannot be read, is `unconfirmed`, and so is anything the gateway throws.

Under the exchange lock the switch first catches up with the persisted session, so it presents the newest refresh token.
The destination's session is persisted, then installed under a new lineage: `sessionIdentity` changes, other contexts
adopt it as another session when they next read the store, dropping their user for `rehydrateSessionUser` to load again,
and refreshes, replacements and switches captured against the earlier session are superseded without a request. The user
is then loaded outside the lock. The outcome is:

- `switched`, holding the destination's session and its user;
- `switchedWithoutUser` when the user could not be loaded, keeping the switched session: load the user again with
  `rehydrateSessionUser` rather than switching again;
- `destinationRefused` or `retryable`, keeping the session;
- `interactionRequired`, clearing the session from state and persistence without a server sign-out and handing back the
  pending session, which `loginWithCredentials` completes through a gateway that accepts the pending credential;
- `rejected`, clearing the session, with the gateway's `reason` when known;
- `unconfirmed`, clearing the session too, since a refresh inside the server's grace window, or a cookie the lost answer
  set, could otherwise install the destination's tokens under the earlier user; sign in again. A switch that presented
  no refresh token, as in cookie transport, then attempts a server sign-out with the tokens it held, which deletes such
  a cookie; one that presented a refresh token sends none, since that token may be spent, and a sign-out the same
  context started meanwhile leaves it out;
- `failed`, keeping the session when nothing was sent or the server proved it did not switch, and resetting the state
  and signing the destination's session out on the server when it could not be persisted;
- `superseded` when the state held no session, or it was signed out or replaced meanwhile; a switched session that is
  discarded is signed out on the server, in place of a sign-out the same context started meanwhile.

When a pending, refused or unconfirmed session cannot be cleared from persistence, the switch discards it from state and
reports `failed`, but the stored session stays readable by other contexts, one of which may refresh it, unless the
sign-out an unconfirmed switch attempts in cookie transport has deleted the cookie. A sign-out another context starts
while a switch that presented a refresh token is in flight still presents that token, so when the answer is lost and
that context's bearer token has expired, the server can revoke the session for reuse outside its grace window.

```ts
interface Workspace {
    readonly workspace: string;
}

const api: SessionApi<SessionUser, PasswordCredentials, PendingAuthentication, unknown, Workspace> = {
    ...createDefaultSessionApi(http),
    switch: (input, refreshToken) => requestWorkspaceSwitch(http, input, refreshToken),
};
const outcome = await switchSession(state, { ...context, api }, { workspace: 'north' });

if (outcome.kind === 'interactionRequired') {
    showSecondFactor(outcome.pending);
}
```

`requestWorkspaceSwitch` stands for the application's own request, which classifies its answer as above.

### React Native

Every subpath resolves under Metro and Jest through the `default` export condition, and CI loads the whole public
surface under Metro, Hermes and React Native's Jest preset. The package ships ES modules, so add it to Jest's
`transformIgnorePatterns` allow-list. `KeyValueStorage` is synchronous, so back it with a synchronous store; an
asynchronous secure store implements `SessionPersistence` directly.

### Sharing a session across browser tabs

Every context sharing the session must see each write before it next reads, or one tab presents a refresh token another
has spent. Browser tabs sharing `localStorage` do not: a tab can be granted a lock before another tab's write reaches
it. Persist the session through `RecordSessionPersistence` over a `SessionRecordStore` that reads and swaps one record
atomically across tabs, such as one IndexedDB key in a readwrite transaction, and keep a shared `exchangeLock`.
`KeyValueSessionPersistence` suits a single context, or contexts sharing a store that is visible to each at once.

## Requirements

- Node.js 22+
- Vitest 3.1+, only for the contract suites under `*/test-support`

## Testing

```bash
npm test                    # unit suite
npm run test:coverage       # unit suite with 100% coverage enforced
npm run test:mutation       # Stryker mutation gate (break 95)
npm run typecheck           # type-check
npm run check               # static analysis and lint via qlty
npm run fmt                 # format via qlty
npm run smells              # duplication / complexity smells via qlty
npm run deadcode            # dead-code detection via knip
npm run check:pkg           # publint + attw on the packed tarball
npm run smoke:node          # import and type-check the packed tarball as Node16 and bundler consumers
npm run smoke:react-native  # type-check, bundle and run the packed tarball under Metro, Hermes and Jest
npm run api:check           # compare the public API with api/foundation.api.md
npm run bench               # benchmark the hot paths (not gated)
```

After a deliberate API change, run `npm run api:report` and commit the regenerated report. To compare performance, run
`npm run bench:baseline` on `master`, switch to your branch and run `npm run bench:compare`; the baseline stays local
in `build/bench/`, since timings only compare on the same machine.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for a list of notable changes.

## Contributing

Contributions are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) for guidelines on branching, commits, code
quality, and pull requests.

## Security

If you discover a security vulnerability, please report it responsibly. See [SECURITY.md](SECURITY.md) for the
disclosure policy and contact details.

## License

Licensed under the [Apache License, Version 2.0](https://www.apache.org/licenses/LICENSE-2.0).
