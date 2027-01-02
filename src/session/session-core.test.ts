/**
 * Unit tests for the session core transitions.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, expectTypeOf, it } from 'vitest';

import { HttpError, NetworkError } from '../http/http-error';
import { InProcessSessionLock } from './in-process-session-lock';
import type { PasswordCredentials, SessionApi, SessionDevice } from './session-api';
import type { AccessTokenReplacement, LoginOptions, SessionCoreContext } from './session-core';
import {
    clearSession,
    createInitialSessionState,
    hydrateSession,
    loginWithCredentials,
    logoutSession,
    refreshSession,
    rehydrateSessionUser,
    replaceAccessToken,
    sessionIdentity,
} from './session-core';
import { SessionError } from './session-error';
import type { SessionLock } from './session-lock';
import type {
    LoginOutcome,
    LoginResult,
    PendingAuthentication,
    RefreshOutcome,
    RefreshResult,
} from './session-outcomes';
import type {
    PersistedSession,
    SessionClearResult,
    SessionPersistence,
    SessionSaveResult,
    SessionSnapshot,
    SessionVersion,
} from './session-persistence';
import type { SessionState } from './session-state';
import type { SessionTokens } from './session-tokens';
import type { SessionUser } from './session-user';

/** A queued gateway outcome: a value, a failure, or a pending promise. */
type Queued<T> = T | Error | Promise<T>;

/**
 * Consume the next queued outcome.
 */
function take<T>(queue: Array<Queued<T>>): Promise<T> {
    const outcome = queue.shift();

    if (outcome === undefined) {
        return Promise.reject(new Error('No queued outcome.'));
    }

    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
}

/** A promise with its settle functions exposed. */
interface Deferred<T> {
    /** The promise. */
    readonly promise: Promise<T>;

    /** Resolve the promise. */
    readonly resolve: (value: T) => void;

    /** Reject the promise. */
    readonly reject: (error: unknown) => void;
}

/**
 * Create a promise settled from outside.
 */
function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
        resolve = onResolve;
        reject = onReject;
    });

    return { promise, resolve, reject };
}

/** The arguments of one login call. */
interface LoginCall<C> {
    /** The credentials. */
    readonly credentials: C;

    /** The device fingerprint. */
    readonly device: SessionDevice;

    /** The refresh token presented. */
    readonly refreshToken: string | null;
}

/** Credentials signing in with a one-time code. */
interface CodeCredentials {
    /** The phone number. */
    readonly phone: string;

    /** The one-time code. */
    readonly code: string;
}

/** A user with a role. */
interface AdminUser extends SessionUser {
    /** The user's role. */
    readonly role: string;
}

/** A pending sign-in that names the second factors on offer. */
interface ChallengePending extends PendingAuthentication {
    /** The second factors the account can complete the sign-in with. */
    readonly factors: readonly string[];
}

/** What a sign-in that set up a second factor returns with its tokens. */
interface RecoveryDetails {
    /** The recovery codes, shown only once. */
    readonly recoveryCodes: readonly string[];
}

/**
 * An in-memory {@link SessionApi} fake that records every call and replays
 * queued outcomes in order.
 */
class FakeSessionApi<C = PasswordCredentials, P extends PendingAuthentication = PendingAuthentication, D = unknown>
    implements SessionApi<SessionUser, C, P, D>
{
    /** The calls made, by method name. */
    readonly calls: string[] = [];

    /** The arguments of every login call. */
    readonly loginCalls: Array<LoginCall<C>> = [];

    /** The refresh token presented by every refresh call. */
    readonly refreshCalls: Array<string | null> = [];

    /** The tokens presented by every logout call. */
    readonly logoutCalls: SessionTokens[] = [];

    /** The queued login outcomes. */
    readonly logins: Array<Queued<LoginResult<P, D>>> = [];

    /** The queued refresh outcomes. */
    readonly refreshes: Array<Queued<RefreshResult<P>>> = [];

    /** The queued user outcomes. */
    readonly users: Array<Queued<SessionUser>> = [];

    /** The queued logout outcomes. */
    readonly logouts: Array<Queued<undefined>> = [];

    /**
     * Record a login.
     */
    login(credentials: C, device: SessionDevice, refreshToken: string | null): Promise<LoginResult<P, D>> {
        this.calls.push('login');
        this.loginCalls.push({ credentials, device, refreshToken });

        return take(this.logins);
    }

    /**
     * Record a refresh.
     */
    refresh(refreshToken: string | null): Promise<RefreshResult<P>> {
        this.calls.push('refresh');
        this.refreshCalls.push(refreshToken);

        return take(this.refreshes);
    }

    /**
     * Record a logout, resolving when nothing is queued.
     */
    async logout(tokens: SessionTokens): Promise<void> {
        this.calls.push('logout');
        this.logoutCalls.push(tokens);

        if (this.logouts.length > 0) {
            await take(this.logouts);
        }
    }

    /**
     * Record a user fetch.
     */
    currentUser(): Promise<SessionUser> {
        this.calls.push('currentUser');

        return take(this.users);
    }
}

/**
 * An in-memory {@link SessionPersistence} fake recording each operation, with
 * injectable failures and gates. A gated write compares versions once its gate
 * opens, as a write waiting on a lock would.
 */
class FakePersistence implements SessionPersistence {
    /** The persisted snapshot. */
    snapshot: SessionSnapshot = { revision: 0, session: null };

    /** Every operation, in order, with the revision each write expected. */
    readonly operations: string[] = [];

    /** A failure the next load rejects with. */
    loadFailure: Error | null = null;

    /** A failure the next save rejects with. */
    saveFailure: Error | null = null;

    /** A failure the next clear rejects with. */
    clearFailure: Error | null = null;

    /** A gate the next load waits on. */
    loadGate: Promise<void> | null = null;

    /** A gate the next save waits on. */
    saveGate: Promise<void> | null = null;

    /** A gate the next clear waits on. */
    clearGate: Promise<void> | null = null;

    /** A gate the next load's answer waits on, once the snapshot is read. */
    loadAnswerGate: Promise<void> | null = null;

    /** A gate the next save's answer waits on, once the save is made or refused. */
    saveAnswerGate: Promise<void> | null = null;

    /** A gate the next clear's answer waits on, once the clear is made or refused. */
    clearAnswerGate: Promise<void> | null = null;

    /**
     * Read the snapshot.
     */
    async load(): Promise<SessionSnapshot> {
        this.operations.push('load');
        await this.#pass('loadGate');
        this.#fail('loadFailure');

        const snapshot = this.snapshot;

        await this.#pass('loadAnswerGate');

        return snapshot;
    }

    /**
     * Persist the session when the snapshot is at the expected version.
     */
    async saveIf(expected: SessionVersion, session: PersistedSession): Promise<SessionSaveResult> {
        this.operations.push(`save@${String(expected.revision)}:${session.tokens.accessToken}`);
        await this.#pass('saveGate');
        this.#fail('saveFailure');

        const result: SessionSaveResult = this.#isAt(expected)
            ? { status: 'saved', revision: this.write(session.tokens, session.lineage) }
            : { status: 'changed', current: this.snapshot };

        await this.#pass('saveAnswerGate');

        return result;
    }

    /**
     * Clear the snapshot when it is at the expected version.
     */
    async clearIf(expected: SessionVersion): Promise<SessionClearResult> {
        this.operations.push(`clear@${String(expected.revision)}`);
        await this.#pass('clearGate');
        this.#fail('clearFailure');

        const result: SessionClearResult = this.#isAt(expected)
            ? { status: 'cleared', revision: this.write(null) }
            : { status: 'changed', current: this.snapshot };

        await this.#pass('clearAnswerGate');

        return result;
    }

    /**
     * Write a snapshot at the next revision, as another context would.
     *
     * @param tokens - the tokens to write, or null to clear
     * @param lineage - the sign-in the tokens descend from
     */
    write(tokens: SessionTokens | null, lineage = OTHER): number {
        this.snapshot = {
            revision: this.snapshot.revision + 1,
            session: tokens === null ? null : { lineage, tokens },
        };

        return this.snapshot.revision;
    }

    /**
     * Check whether the snapshot is at the given version.
     */
    #isAt(expected: SessionVersion): boolean {
        return (
            this.snapshot.revision === expected.revision &&
            (this.snapshot.session?.lineage ?? null) === expected.lineage
        );
    }

    /**
     * Wait on the gate stored under the given field, once.
     */
    async #pass(
        field: 'loadGate' | 'saveGate' | 'clearGate' | 'loadAnswerGate' | 'saveAnswerGate' | 'clearAnswerGate',
    ): Promise<void> {
        const gate = this[field];

        this[field] = null;

        if (gate !== null) {
            await gate;
        }
    }

    /**
     * Throw, once, the failure stored under the given field.
     */
    #fail(field: 'loadFailure' | 'saveFailure' | 'clearFailure'): void {
        const failure = this[field];

        this[field] = null;

        if (failure !== null) {
            throw failure;
        }
    }
}

/**
 * A lock counting the tasks it runs.
 */
class CountingLock implements SessionLock {
    /** How many tasks have been run. */
    runs = 0;

    /** The lock the tasks run under. */
    readonly #inner = new InProcessSessionLock();

    /**
     * Count the task, then run it.
     */
    run<T>(task: () => Promise<T>): Promise<T> {
        this.runs += 1;

        return this.#inner.run(task);
    }
}

const HELD = 'held';
const OTHER = 'other';
const NEWER = 'newer';
const DEVICE: SessionDevice = { uuid: 'device-uuid', os: 'macOS' };
const CREDENTIALS: PasswordCredentials = { email: 'alice@example.com', password: 'secret' };
const ALICE: SessionUser = { id: 'u1', email: 'alice@example.com', name: 'Alice', permissions: [] };
const BOB: SessionUser = { id: 'u2', email: 'bob@example.com', name: 'Bob', permissions: [] };
const REJECTED = { kind: 'rejected', error: null } as const;
const MISSING_COOKIE = {
    kind: 'rejected',
    error: new HttpError(401, 'Unauthenticated.'),
    reason: 'missingCookie',
} as const;
const PENDING = { credential: 'pending', requires: ['mfa'] };
const CHALLENGE: ChallengePending = { credential: 'challenge', requires: ['mfa'], factors: ['totp', 'sms'] };
const RECOVERY: RecoveryDetails = { recoveryCodes: ['recovery-1', 'recovery-2'] };

/**
 * Build a token set.
 *
 * @param suffix - distinguishes the tokens of one pair from another
 */
function tokens(suffix: string, overrides: Partial<SessionTokens> = {}): SessionTokens {
    return { accessToken: `access-${suffix}`, refreshToken: `refresh-${suffix}`, expiresAtEpochMs: 1000, ...overrides };
}

/**
 * Build a persisted session.
 */
function persisted(suffix: string, lineage = HELD): PersistedSession {
    return { lineage, tokens: tokens(suffix) };
}

/** A test fixture: the state, the fakes, and the context over them. */
interface Fixture<C = PasswordCredentials> {
    /** The session state. */
    readonly state: SessionState;

    /** The gateway fake. */
    readonly api: FakeSessionApi<C>;

    /** The persistence fake. */
    readonly persistence: FakePersistence;

    /** The context over the fakes. */
    readonly context: SessionCoreContext<SessionUser, C>;
}

/**
 * Build a context whose sign-ins take the lineages `lineage-1`, `lineage-2` and
 * so on.
 */
function contextOver<C, P extends PendingAuthentication, D>(
    api: SessionApi<SessionUser, C, P, D>,
    persistence: SessionPersistence,
): SessionCoreContext<SessionUser, C, P, D> {
    let sequence = 0;

    return {
        api,
        persistence,
        device: () => DEVICE,
        createLineage: () => {
            sequence += 1;

            return `lineage-${String(sequence)}`;
        },
    };
}

/**
 * Build a signed-out fixture over an empty store.
 */
function fixture(): Fixture {
    const state = createInitialSessionState();
    const api = new FakeSessionApi();
    const persistence = new FakePersistence();

    return { state, api, persistence, context: contextOver(api, persistence) };
}

/**
 * Build a fixture hydrated from a store holding the given tokens, under the
 * held lineage at the given revision, with Alice loaded and the operation log
 * emptied.
 */
async function signedIn(signedIn: SessionTokens, revision = 1): Promise<Fixture> {
    const built = fixture();

    built.persistence.snapshot = { revision, session: { lineage: HELD, tokens: signedIn } };
    await hydrateSession(built.state, built.context);
    built.state.user = ALICE;
    built.persistence.operations.length = 0;

    return built;
}

/** A signed-in fixture with a second state over the same fakes. */
interface SharedFixture extends Fixture {
    /** The second state, as another context holding the same session. */
    readonly other: SessionState;
}

/**
 * Build a fixture signed in with the given tokens and a second state hydrated
 * from the same store, the two sharing one exchange lock as contexts do.
 */
async function twoSignedIn(signedInWith: SessionTokens): Promise<SharedFixture> {
    const built = await signedIn(signedInWith);
    const context = { ...built.context, exchangeLock: new InProcessSessionLock() };
    const other = createInitialSessionState();

    await hydrateSession(other, context);
    built.persistence.operations.length = 0;

    return { ...built, context, other };
}

/**
 * A device fingerprint that cannot be read.
 */
function unreadableDevice(): SessionDevice {
    throw new Error('no device');
}

/**
 * Read the token fields of the state.
 */
function tokensOf(state: SessionState): Record<string, unknown> {
    return {
        accessToken: state.accessToken,
        refreshToken: state.refreshToken,
        expiresAtEpochMs: state.expiresAtEpochMs,
    };
}

/**
 * Build a completed sign-in that returns details with its tokens.
 */
function completed(suffix: string, overrides: Partial<SessionTokens> = {}, details: unknown = RECOVERY): LoginResult {
    return { kind: 'authenticated', tokens: tokens(suffix, overrides), details };
}

/**
 * Build sign-in options whose `onDetails` records each delivery.
 */
function recording(received: unknown[]): LoginOptions {
    return {
        onDetails: details => {
            received.push(details);
        },
    };
}

/**
 * Build sign-in options whose `onDetails` throws the given failure.
 */
function throwing(failure: Error): LoginOptions {
    return {
        onDetails: () => {
            throw failure;
        },
    };
}

/**
 * Build sign-in options whose `onDetails` returns the given promise, as an
 * async callback does.
 */
function returning(promise: Promise<unknown>): LoginOptions {
    return { onDetails: (() => promise) as (details: unknown) => void };
}

/**
 * Build a replacement of the access token of the session the state holds now.
 */
function stepUp(state: SessionState, expiresAtEpochMs: number | null = 2000): AccessTokenReplacement {
    return { session: sessionIdentity(state), accessToken: 'stepped', expiresAtEpochMs };
}

/**
 * Build the persisted session a replacement writes under the held lineage.
 *
 * @param refreshToken - the refresh token written alongside the new access
 * token
 */
function steppedUp(refreshToken: string | null): PersistedSession {
    return { lineage: HELD, tokens: { accessToken: 'stepped', refreshToken, expiresAtEpochMs: 2000 } };
}

/**
 * Wrap a persistence so another context persists each queued write just before
 * the next conditional save lands.
 *
 * @param writes - the tokens written under the held lineage, or null for a
 * clear
 */
function racedBy(persistence: FakePersistence, writes: Array<SessionTokens | null>): SessionPersistence {
    return {
        load: () => persistence.load(),
        clearIf: expected => persistence.clearIf(expected),
        saveIf: (expected, session) => {
            const write = writes.shift();

            if (write !== undefined) {
                persistence.write(write, HELD);
            }

            return persistence.saveIf(expected, session);
        },
    };
}

/**
 * Wrap a persistence so another context stores each queued snapshot just before
 * the next conditional clear lands.
 */
function clearsRacedBy(persistence: FakePersistence, snapshots: SessionSnapshot[]): SessionPersistence {
    return {
        load: () => persistence.load(),
        saveIf: (expected, session) => persistence.saveIf(expected, session),
        clearIf: expected => {
            const snapshot = snapshots.shift();

            if (snapshot !== undefined) {
                persistence.snapshot = snapshot;
            }

            return persistence.clearIf(expected);
        },
    };
}

/**
 * Let every queued microtask run.
 */
async function flush(): Promise<void> {
    await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
    });
}

/**
 * Tell whether a promise settles once every queued microtask has run.
 */
function settles(promise: Promise<unknown>): Promise<boolean> {
    return Promise.race([
        promise.then(
            () => true,
            () => true,
        ),
        flush().then(() => false),
    ]);
}

describe('createInitialSessionState', () => {
    it('builds a signed-out state', () => {
        expect(createInitialSessionState()).toStrictEqual({
            accessToken: null,
            refreshToken: null,
            expiresAtEpochMs: null,
            user: null,
        });
    });
});

describe('hydrateSession', () => {
    it('reads the persisted session into state', async () => {
        const { state, persistence, context } = fixture();
        persistence.snapshot = { revision: 1, session: persisted('a') };

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('a'), user: null });
        expect(persistence.operations).toStrictEqual(['load']);
    });

    it('leaves a signed-out state alone when nothing is persisted', async () => {
        const { state, context } = fixture();

        await hydrateSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('keeps the state, user included, when the persisted version is its own', async () => {
        const { state, context } = await signedIn(tokens('a'));

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it('signs the state out when another context cleared the session', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        persistence.write(null);

        await hydrateSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('adopts a session another context signed in, dropping the user and identity', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const identity = sessionIdentity(state);
        persistence.write(tokens('b'));

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('b'), user: null });
        expect(sessionIdentity(state)).not.toBe(identity);
    });

    it('takes the tokens of a rotation another context persisted, keeping the user and identity', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const identity = sessionIdentity(state);
        persistence.write(tokens('b'), HELD);

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
        expect(sessionIdentity(state)).toBe(identity);
    });

    it('replaces the session when a store reset reuses its revision for another sign-in', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        persistence.snapshot = { revision: 1, session: persisted('b', OTHER) };

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('b'), user: null });
    });

    it('signs the state out, never adopting the older pair, when the store was reset beneath it', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'), 3);
        persistence.snapshot = { revision: 1, session: persisted('old', OTHER) };
        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);

        await hydrateSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());

        await loginWithCredentials(state, context, CREDENTIALS);

        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b']);
    });

    it('records another context signing out while signed out, without superseding a sign-in', async () => {
        const { state, api, persistence, context } = fixture();
        const response = deferred<LoginResult>();
        api.logins.push(response.promise);
        api.users.push(ALICE);
        persistence.write(null);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await hydrateSession(state, context);
        response.resolve({ kind: 'authenticated', tokens: tokens('a') });

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-a']);
    });

    it.each([
        ['another sign-in', null],
        ['a sign-out', 'cleared'],
    ] as const)('supersedes an in-flight refresh when another context persisted %s', async (_label, kind) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.write(kind === null ? tokens('b') : null);
        await hydrateSession(state, context);
        response.resolve({ kind: 'refreshed', tokens: tokens('c') });

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(state.accessToken).toBe(kind === null ? 'access-b' : null);
        expect(persistence.snapshot.revision).toBe(2);
    });

    it('supersedes an in-flight sign-in when another context signed in', async () => {
        const { state, api, persistence, context } = fixture();
        const response = deferred<LoginResult>();
        api.logins.push(response.promise);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        persistence.write(tokens('elsewhere'));
        await hydrateSession(state, context);
        response.resolve({ kind: 'authenticated', tokens: tokens('a') });

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(tokensOf(state)).toStrictEqual(tokens('elsewhere'));
        expect(api.calls).toStrictEqual(['login', 'logout']);
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
    });

    it.each([
        ['a refused sign-in', 'refused'],
        ['a pending sign-in', 'pending'],
        ['a device that cannot be read', 'device'],
        ['an empty lineage', 'lineage'],
    ] as const)('lets a hydration that %s overtook adopt the stored session', async (_label, failure) => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        persistence.write(tokens('other'));
        persistence.loadGate = gate.promise;
        api.logins.push(
            failure === 'pending' ? { kind: 'interactionRequired', pending: PENDING } : new HttpError(422, 'Invalid'),
        );

        const hydrate = hydrateSession(state, context);

        await flush();
        await loginWithCredentials(
            state,
            {
                ...context,
                device: failure === 'device' ? unreadableDevice : context.device,
                createLineage: failure === 'lineage' ? (): string => '' : context.createLineage,
            },
            CREDENTIALS,
        ).catch(() => undefined);
        gate.resolve(undefined);
        await hydrate;

        expect(tokensOf(state)).toStrictEqual(tokens('other'));

        await clearSession(state, context);

        expect(persistence.operations).toStrictEqual(['load', 'clear@1']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it.each([
        ['before', true],
        ['after', false],
    ])(
        'leaves a successful sign-in in place when an older hydration settles %s its response',
        async (_label, first) => {
            const { state, api, persistence, context } = fixture();
            const gate = deferred<undefined>();
            const response = deferred<LoginResult>();
            persistence.write(tokens('other'));
            persistence.loadGate = gate.promise;
            api.logins.push(response.promise);
            api.users.push(ALICE);

            const hydrate = hydrateSession(state, context);

            await flush();
            const login = loginWithCredentials(state, context, CREDENTIALS);

            await flush();

            if (first) {
                gate.resolve(undefined);
                await hydrate;
                response.resolve({ kind: 'authenticated', tokens: tokens('a') });
            } else {
                response.resolve({ kind: 'authenticated', tokens: tokens('a') });
                await flush();
                gate.resolve(undefined);
            }

            await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
            expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
            expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('a', 'lineage-1') });
        },
    );

    it.each([
        ['a newer sign-in', 'another sign-in', tokens('b'), tokens('c'), NEWER, { ...tokens('c'), user: null }],
        ['a rotation of it', 'another sign-in', tokens('b'), tokens('c'), OTHER, { ...tokens('c'), user: null }],
        ['a sign-out', 'another sign-in', tokens('b'), null, OTHER, createInitialSessionState()],
        ['a sign-in', 'a sign-out', null, tokens('c'), NEWER, { ...tokens('c'), user: null }],
    ])(
        'applies %s persisted after an earlier hydration read %s',
        async (_later, _earlier, read, written, lineage, expected) => {
            const { state, persistence, context } = await signedIn(tokens('a'));
            const answer = deferred<undefined>();
            persistence.write(read);
            persistence.loadAnswerGate = answer.promise;

            const earlier = hydrateSession(state, context);

            await flush();
            persistence.write(written, lineage);
            const later = hydrateSession(state, context);

            answer.resolve(undefined);
            await Promise.all([earlier, later]);

            expect(state).toStrictEqual(expected);
            expect(persistence.operations).toStrictEqual(['load', 'load']);
        },
    );

    it.each<[string, 'load' | 'save' | 'clear', (fixture: Fixture) => Promise<unknown>]>([
        [
            'a refresh adopts another as it reads the store',
            'load',
            ({ state, context }) => refreshSession(state, context),
        ],
        [
            'a refresh adopts another as it tries to persist its rotation',
            'save',
            ({ state, api, context }) => {
                api.refreshes.push({ kind: 'refreshed', tokens: tokens('r') });

                return refreshSession(state, context);
            },
        ],
        [
            'a refresh adopts another as it tries to clear its refused session',
            'clear',
            ({ state, api, context }) => {
                api.refreshes.push(REJECTED);

                return refreshSession(state, context);
            },
        ],
        [
            'an access-token replacement adopts another as it tries to persist its token',
            'save',
            ({ state, context }) => replaceAccessToken(state, context, stepUp(state)),
        ],
    ])('applies a newer sign-in persisted while %s', async (_label, operation, transition) => {
        const built = await signedIn(tokens('a'));
        const { state, persistence, context } = built;
        const reached = deferred<undefined>();
        const answer = deferred<undefined>();
        persistence[`${operation}Gate`] = reached.promise;
        persistence[`${operation}AnswerGate`] = answer.promise;

        const adopting = transition(built);

        await flush();
        persistence.write(tokens('b'));
        reached.resolve(undefined);
        await flush();
        persistence.write(tokens('c'), NEWER);
        const hydrate = hydrateSession(state, context);

        answer.resolve(undefined);

        await expect(adopting).resolves.toStrictEqual({ kind: 'superseded' });
        await hydrate;
        expect(state).toStrictEqual({ ...tokens('c'), user: null });
    });

    it.each([
        [
            'sign-in',
            ({ state, api, context }: Fixture): Promise<unknown> => {
                api.logins.push({ kind: 'authenticated', tokens: tokens('x') });
                api.users.push(BOB);

                return loginWithCredentials(state, context, CREDENTIALS);
            },
            ['load', 'save@1:access-x', 'save@3:access-x'],
            { ...tokens('x'), user: BOB },
            { revision: 4, session: persisted('x', 'lineage-1') },
        ],
        [
            'sign-out',
            ({ state, context }: Fixture): Promise<unknown> => logoutSession(state, context),
            ['load', 'clear@1', 'clear@3', 'load'],
            createInitialSessionState(),
            { revision: 4, session: null },
        ],
        [
            'clear',
            ({ state, context }: Fixture): Promise<unknown> => clearSession(state, context),
            ['load', 'clear@1', 'clear@3'],
            createInitialSessionState(),
            { revision: 4, session: null },
        ],
    ])(
        'skips a queued read when a %s in this state overtakes it',
        async (_label, transition, operations, expected, stored) => {
            const built = await signedIn(tokens('a'));
            const { state, persistence, context } = built;
            const answer = deferred<undefined>();
            persistence.write(tokens('b'));
            persistence.loadAnswerGate = answer.promise;

            const earlier = hydrateSession(state, context);

            await flush();
            persistence.write(tokens('c'), NEWER);
            const later = hydrateSession(state, context);
            const overtaking = transition(built);

            await flush();
            answer.resolve(undefined);
            await Promise.all([earlier, later, overtaking]);

            expect(state).toStrictEqual(expected);
            expect(persistence.operations).toStrictEqual(operations);
            expect(persistence.snapshot).toStrictEqual(stored);
        },
    );

    it('supersedes a sign-in started after the hydration ahead of it, once it replaces the session', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const answer = deferred<undefined>();
        const response = deferred<LoginResult>();
        api.logins.push(response.promise);
        persistence.write(tokens('b'));
        persistence.loadAnswerGate = answer.promise;

        const earlier = hydrateSession(state, context);

        await flush();
        const login = loginWithCredentials(state, context, CREDENTIALS);

        persistence.write(tokens('c'), NEWER);
        const later = hydrateSession(state, context);

        answer.resolve(undefined);
        await Promise.all([earlier, later]);
        response.resolve({ kind: 'authenticated', tokens: tokens('x') });

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual({ ...tokens('c'), user: null });
        expect(api.logoutCalls).toStrictEqual([tokens('x')]);
    });

    it('discards the snapshot when a transition overtook the read', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.loadGate = gate.promise;

        const hydrate = hydrateSession(state, context);

        await flush();
        const clear = clearSession(state, context);

        persistence.write(tokens('stale'));
        gate.resolve(undefined);
        await Promise.all([hydrate, clear]);

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'clear@1', 'clear@2']);
    });

    it('skips the read when a transition overtook it before it ran', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        const hydrate = hydrateSession(state, context);
        const clear = clearSession(state, context);

        gate.resolve(undefined);
        await Promise.all([refresh, hydrate, clear]);

        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'clear@2']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it('propagates a persistence failure', async () => {
        const { state, persistence, context } = fixture();
        persistence.loadFailure = new Error('unavailable');

        await expect(hydrateSession(state, context)).rejects.toThrow('unavailable');
    });

    it('persists a rotated pair that could not be persisted, instead of reading the spent one', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);

        await hydrateSession(state, context);

        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'save@1:access-b']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b') });
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });

        await hydrateSession(state, context);

        expect(persistence.operations.at(-1)).toBe('load');
    });

    it('propagates a failure to persist the rotated pair, keeping it', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.saveFailure = new Error('still full');

        await expect(hydrateSession(state, context)).rejects.toThrow('still full');
        expect(tokensOf(state)).toStrictEqual(tokens('b'));
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a') });
    });

    it.each([
        ['another sign-in', OTHER, null],
        ['a rotation of the held session', HELD, ALICE],
    ])('adopts %s over a rotated pair that could not be persisted', async (_label, lineage, user) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.write(tokens('c'), lineage);

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('c'), user });

        await hydrateSession(state, context);

        expect(persistence.operations.at(-1)).toBe('load');
    });

    it('persists a pair that could not be persisted under the exchange lock, at once while no exchange holds it', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new CountingLock();
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));

        await hydrateSession(state, { ...context, exchangeLock });

        expect(exchangeLock.runs).toBe(1);
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@1:stepped']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: steppedUp('refresh-a') });
    });

    it('takes no exchange lock while nothing is unsaved', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new CountingLock();

        await hydrateSession(state, { ...context, exchangeLock });

        expect(exchangeLock.runs).toBe(0);
        expect(persistence.operations).toStrictEqual(['load']);
    });

    it('keeps the access token of a grace answer another context received while it waited to persist a rotated pair', async () => {
        const { state, api, persistence, context, other } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const answer = tokens('x', { refreshToken: 'refresh-b' });
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        api.refreshes.push(response.promise);

        const refreshing = refreshSession(other, context);

        await flush();
        const hydrating = hydrateSession(state, context);

        await flush();
        response.resolve({ kind: 'refreshed', tokens: answer });

        await expect(refreshing).resolves.toStrictEqual({ kind: 'refreshed' });
        await hydrating;
        expect(tokensOf(other)).toStrictEqual(answer);
        expect(tokensOf(state)).toStrictEqual(answer);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: { lineage: HELD, tokens: answer } });
    });

    it('lets another context report the refusal it received while it waited to persist a rotated pair', async () => {
        const { state, api, persistence, context, other } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        api.refreshes.push(response.promise);

        const refreshing = refreshSession(other, context);

        await flush();
        const hydrating = hydrateSession(state, context);

        await flush();
        response.resolve(REJECTED);

        await expect(refreshing).resolves.toStrictEqual(REJECTED);
        await hydrating;
        expect(other).toStrictEqual(createInitialSessionState());
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('never writes when called before the state held a pair that could not be persisted', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.saveGate = gate.promise;
        persistence.saveFailure = new Error('quota');

        const replacing = replaceAccessToken(state, context, stepUp(state));

        await flush();
        const hydrate = hydrateSession(state, context);

        gate.resolve(undefined);
        await replacing;
        await hydrate;

        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'load']);
        expect(state).toStrictEqual({ ...steppedUp('refresh-a').tokens, user: ALICE });
    });

    it('propagates a rejected exchange lock while a pair is unsaved, keeping the pair', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('lock unavailable');
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));

        await expect(
            hydrateSession(state, { ...context, exchangeLock: { run: () => Promise.reject(failure) } }),
        ).rejects.toBe(failure);
        expect(persistence.operations).toStrictEqual(['save@1:stepped']);
        expect(tokensOf(state)).toStrictEqual(steppedUp('refresh-a').tokens);
    });

    it('is superseded without a write by a clear while it waits on the exchange lock', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new InProcessSessionLock();
        const locked = { ...context, exchangeLock };
        const gate = deferred<undefined>();
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, locked, stepUp(state));
        const holding = exchangeLock.run(() => gate.promise);

        const hydrate = hydrateSession(state, locked);

        await clearSession(state, locked);
        gate.resolve(undefined);
        await holding;
        await hydrate;

        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'clear@1']);
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('reads the store once an earlier hydration has persisted the unsaved pair', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));

        await Promise.all([hydrateSession(state, context), hydrateSession(state, context)]);

        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@1:stepped', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: steppedUp('refresh-a') });
    });
});

describe('loginWithCredentials', () => {
    it('signs in, persists the session under a new lineage, then loads the user', async () => {
        const { state, api, persistence, context } = fixture();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);

        await expect(loginWithCredentials(state, context, CREDENTIALS)).resolves.toStrictEqual({
            kind: 'authenticated',
        });

        expect(api.loginCalls).toStrictEqual([{ credentials: CREDENTIALS, device: DEVICE, refreshToken: null }]);
        expect(api.calls).toStrictEqual(['login', 'currentUser']);
        expect(persistence.operations).toStrictEqual(['save@0:access-a']);
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a', 'lineage-1') });
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it('presents the held refresh token and holds the new tokens while the user loads', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('old'));
        const user = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(user.promise);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();

        expect(api.loginCalls[0]?.refreshToken).toBe('refresh-old');
        expect(state).toStrictEqual({ ...tokens('a'), user: null });
        expect(persistence.snapshot.session).toStrictEqual(persisted('a', 'lineage-1'));

        user.resolve(BOB);
        await login;

        expect(state.user).toStrictEqual(BOB);
        expect(persistence.operations).toStrictEqual(['save@1:access-a']);
    });

    it('forwards typed credentials without casts', async () => {
        const api = new FakeSessionApi<CodeCredentials>();
        const persistence = new FakePersistence();
        const state = createInitialSessionState();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);

        await loginWithCredentials(state, contextOver(api, persistence), { phone: '+44', code: '123' });

        expect(api.loginCalls[0]?.credentials).toStrictEqual({ phone: '+44', code: '123' });
    });

    it('hands back a pending sign-in without persisting anything', async () => {
        const { state, api, persistence, context } = fixture();
        api.logins.push({ kind: 'interactionRequired', pending: PENDING });

        await expect(loginWithCredentials(state, context, CREDENTIALS)).resolves.toStrictEqual({
            kind: 'interactionRequired',
            pending: PENDING,
        });

        expect(api.calls).toStrictEqual(['login']);
        expect(persistence.operations).toStrictEqual([]);
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it("hands back a gateway's pending details unchanged, persisting nothing", async () => {
        const state = createInitialSessionState();
        const api = new FakeSessionApi<PasswordCredentials, ChallengePending>();
        const persistence = new FakePersistence();
        api.logins.push({ kind: 'interactionRequired', pending: CHALLENGE });

        const outcome = await loginWithCredentials(state, contextOver(api, persistence), CREDENTIALS);
        const pending = outcome.kind === 'interactionRequired' ? outcome.pending : null;

        expect(outcome).toStrictEqual({ kind: 'interactionRequired', pending: CHALLENGE });
        expect(pending).toBe(CHALLENGE);
        expect(pending?.factors).toStrictEqual(['totp', 'sms']);
        expect(persistence.operations).toStrictEqual([]);
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('propagates a failed sign-in, leaving the state alone', async () => {
        const { state, api, persistence, context } = fixture();
        api.logins.push(new HttpError(422, 'Invalid'));

        await expect(loginWithCredentials(state, context, CREDENTIALS)).rejects.toThrow('Invalid');

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual([]);
    });

    it.each([
        ['an empty lineage', ''],
        ['a lineage that is not a string', 42],
    ])('rejects %s before sending anything', async (_label, lineage) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));

        const error: unknown = await loginWithCredentials(
            state,
            { ...context, createLineage: () => lineage as string },
            CREDENTIALS,
        ).catch((caught: unknown) => caught);

        expect(error).toBeInstanceOf(SessionError);
        expect(error).toHaveProperty('message', 'The session lineage must be a non-empty string.');
        expect(api.calls).toStrictEqual([]);
        expect(persistence.operations).toStrictEqual([]);
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it('propagates a device that cannot be read before sending anything', async () => {
        const { state, api, context } = fixture();

        await expect(
            loginWithCredentials(state, { ...context, device: unreadableDevice }, CREDENTIALS),
        ).rejects.toThrow('no device');
        expect(api.calls).toStrictEqual([]);
    });

    it('writes over a session another context persisted meanwhile', async () => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);
        persistence.saveGate = gate.promise;

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(tokens('elsewhere'));
        gate.resolve(undefined);

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'save@1:access-a']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('a', 'lineage-1') });

        await hydrateSession(state, context);

        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it('rolls the session back when the user cannot be loaded', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('old'));
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(new NetworkError('offline'));

        await expect(loginWithCredentials(state, context, CREDENTIALS)).rejects.toThrow('offline');

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['save@1:access-a', 'clear@2']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it('rolls the session back and signs it out when it cannot be persisted', async () => {
        const { state, api, persistence, context } = fixture();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);
        persistence.saveFailure = new Error('quota');

        await expect(loginWithCredentials(state, context, CREDENTIALS)).rejects.toThrow('quota');

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@0']);
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
    });

    it.each([
        ['rejects', (): Promise<void> => Promise.reject(new Error('offline'))],
        [
            'throws',
            (): Promise<void> => {
                throw new Error('offline');
            },
        ],
    ])('rethrows the persistence failure when signing the unpersisted session out %s', async (_label, logout) => {
        const { state, api, persistence, context } = fixture();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.logout = logout;
        persistence.saveFailure = new Error('quota');

        await expect(loginWithCredentials(state, context, CREDENTIALS)).rejects.toThrow('quota');

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@0']);
    });

    it('rethrows the original failure when the rollback cannot clear persistence', async () => {
        const { state, api, persistence, context } = fixture();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(new Error('user failed'));
        persistence.clearFailure = new Error('clear failed');

        await expect(loginWithCredentials(state, context, CREDENTIALS)).rejects.toThrow('user failed');

        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('rolls back a session that cannot be persisted before a newer sign-in sends, leaving that sign-in to land', async () => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        const later = deferred<LoginResult>();
        const signedOut = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') }, later.promise);
        api.logouts.push(signedOut.promise);
        api.users.push(BOB);
        persistence.saveGate = gate.promise;
        persistence.saveFailure = new Error('quota');

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        gate.resolve(undefined);
        await flush();

        expect(api.calls).toStrictEqual(['login', 'logout']);

        signedOut.resolve(undefined);

        await expect(first).rejects.toThrow('quota');
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(api.loginCalls.map(call => call.refreshToken)).toStrictEqual([null, null]);

        later.resolve({ kind: 'authenticated', tokens: tokens('b') });

        await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@0', 'save@1:access-b']);
    });

    it('rolls back a session a newer sign-in overtook before it could be persisted', async () => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') }, { kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);
        persistence.saveGate = gate.promise;

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(null);
        const second = loginWithCredentials(state, context, CREDENTIALS);

        gate.resolve(undefined);

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(api.loginCalls.map(call => call.refreshToken)).toStrictEqual([null, null]);
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@0', 'clear@1', 'save@2:access-b']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: persisted('b', 'lineage-2') });
    });

    it('is superseded by a sign-out during the sign-in request', async () => {
        const { state, api, persistence, context } = fixture();
        const response = deferred<LoginResult>();
        api.logins.push(response.promise);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await logoutSession(state, context);
        response.resolve({ kind: 'authenticated', tokens: tokens('a') });

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['clear@0']);
    });

    it('sends nothing when a sign-out overtook it before it held the exchange lock', async () => {
        const { state, api, context } = fixture();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await clearSession(state, context);

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.calls).toStrictEqual([]);
    });

    it('is superseded by a sign-out while the user loads, which clears the persisted session', async () => {
        const { state, api, persistence, context } = fixture();
        const user = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(user.promise);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        await logoutSession(state, context);
        user.resolve(ALICE);

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@1', 'load']);
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
    });

    it('is superseded by a sign-out while the session persists, setting no user', async () => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);
        persistence.saveGate = gate.promise;

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await logout;

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@1', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
        expect(api.calls).toStrictEqual(['login', 'logout']);
    });

    it('skips the write when a sign-out overtook it before it ran', async () => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        persistence.loadGate = gate.promise;
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);

        const hydrate = hydrateSession(state, context);

        await flush();
        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await Promise.all([hydrate, logout]);

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['load', 'clear@0', 'load']);
    });

    it('leaves a newer sign-in alone when an overtaken sign-in fails', async () => {
        const { state, api, persistence, context } = fixture();
        const firstUser = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(firstUser.promise);

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);
        await loginWithCredentials(state, context, CREDENTIALS);
        firstUser.reject(new Error('first failed'));

        await expect(first).rejects.toThrow('first failed');
        expect(api.loginCalls[1]?.refreshToken).toBe('refresh-a');
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b', 'lineage-2') });
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'save@1:access-b']);
    });

    it('leaves a newer sign-in that has not landed alone when an overtaken sign-in fails', async () => {
        const { state, api, persistence, context } = fixture();
        const firstUser = deferred<SessionUser>();
        const later = deferred<LoginResult>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') }, later.promise);
        api.users.push(firstUser.promise, BOB);

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        firstUser.reject(new Error('first failed'));

        await expect(first).rejects.toThrow('first failed');
        expect(tokensOf(state)).toStrictEqual(tokens('a'));

        later.resolve({ kind: 'authenticated', tokens: tokens('b') });

        await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'save@1:access-b']);
    });

    it('lets the later of two overlapping sign-ins win when the earlier answers first', async () => {
        const { state, api, persistence, context } = fixture();
        const earlier = deferred<LoginResult>();
        const later = deferred<LoginResult>();
        api.logins.push(earlier.promise, later.promise);
        api.users.push(BOB);

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        earlier.resolve({ kind: 'authenticated', tokens: tokens('a') });

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });

        later.resolve({ kind: 'authenticated', tokens: tokens('b') });

        await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        expect(persistence.operations).toStrictEqual(['save@0:access-b']);
    });

    it('keeps the pair a refresh rotated while the user loads', async () => {
        const { state, api, persistence, context } = fixture();
        const user = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(user.promise);
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });

        user.resolve(ALICE);

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'load', 'save@1:access-b']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b', 'lineage-1') });
    });

    it('stops writing over another context once a sign-out overtakes it', async () => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        persistence.saveGate = gate.promise;

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(tokens('elsewhere'));
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await logout;

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['save@0:access-a', 'clear@0', 'clear@1', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('is superseded when its session is refused while the user loads', async () => {
        const { state, api, persistence, context } = fixture();
        const user = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(user.promise);
        api.refreshes.push(REJECTED);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();

        await expect(refreshSession(state, context)).resolves.toStrictEqual(REJECTED);

        user.resolve(ALICE);

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('is superseded by a later sign-in that starts while the user loads', async () => {
        const { state, api, context } = fixture();
        const user = deferred<SessionUser>();
        const later = deferred<LoginResult>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') }, later.promise);
        api.users.push(user.promise, BOB);

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        user.resolve(ALICE);

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state.user).toBeNull();

        later.resolve({ kind: 'authenticated', tokens: tokens('b') });

        await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
    });

    it('is superseded when another context replaced its session while the user loads', async () => {
        const { state, api, persistence, context } = fixture();
        const user = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(user.promise);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(tokens('elsewhere'));
        await hydrateSession(state, context);
        user.resolve(ALICE);

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual({ ...tokens('elsewhere'), user: null });
    });

    it('keeps the user it loads when another context rotated its session meanwhile', async () => {
        const { state, api, persistence, context } = fixture();
        const user = deferred<SessionUser>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(user.promise);

        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(tokens('b'), 'lineage-1');
        await hydrateSession(state, context);
        user.resolve(ALICE);

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
    });

    it("hands the gateway's details to onDetails once, unchanged, before the session is installed", async () => {
        const { state, api, persistence, context } = await signedIn(tokens('old'));
        const seen: unknown[] = [];
        api.logins.push(completed('a'));
        api.users.push(BOB);

        const outcome = await loginWithCredentials(state, context, CREDENTIALS, {
            onDetails: details => {
                seen.push(details, { ...state }, [...persistence.operations], [...api.calls]);
            },
        });

        expect(outcome).toStrictEqual({ kind: 'authenticated' });
        expect(seen).toHaveLength(4);
        expect(seen[0]).toBe(RECOVERY);
        expect(seen.slice(1)).toStrictEqual([{ ...tokens('old'), user: ALICE }, [], ['login']]);
        expect(state).toStrictEqual({ ...tokens('a'), user: BOB });
    });

    it('keeps the details out of the state, the store and the outcome', async () => {
        const { state, api, persistence, context } = fixture();
        api.logins.push(completed('a'));
        api.users.push(ALICE);

        const outcome = await loginWithCredentials(state, context, CREDENTIALS, recording([]));

        expect(outcome).toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a', 'lineage-1') });
        expect(JSON.stringify([outcome, state, persistence.snapshot])).not.toContain('recovery');
    });

    it("reads a typed gateway's details without a cast", async () => {
        const api = new FakeSessionApi<PasswordCredentials, PendingAuthentication, RecoveryDetails>();
        const codes: string[] = [];
        api.logins.push({ kind: 'authenticated', tokens: tokens('a'), details: RECOVERY });
        api.users.push(ALICE);

        await loginWithCredentials(createInitialSessionState(), contextOver(api, new FakePersistence()), CREDENTIALS, {
            onDetails: details => {
                codes.push(...details.recoveryCodes);
            },
        });

        expect(codes).toStrictEqual(['recovery-1', 'recovery-2']);
    });

    it.each([
        ['no options', undefined],
        ['options without onDetails', {}],
    ])('signs in from a detailed answer given %s as from one without details', async (_label, options) => {
        const { state, api, persistence, context } = fixture();
        api.logins.push(completed('a'));
        api.users.push(ALICE);

        await expect(loginWithCredentials(state, context, CREDENTIALS, options)).resolves.toStrictEqual({
            kind: 'authenticated',
        });

        expect(api.calls).toStrictEqual(['login', 'currentUser']);
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a', 'lineage-1') });
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it.each([null, false, 0, ''])('hands over details that are %j', async details => {
        const { state, api, context } = fixture();
        const received: unknown[] = [];
        api.logins.push(completed('a', {}, details));
        api.users.push(ALICE);

        await loginWithCredentials(state, context, CREDENTIALS, recording(received));

        expect(received).toStrictEqual([details]);
    });

    it.each([
        ['a pending answer', { kind: 'interactionRequired', pending: PENDING }],
        ['an answer without details', { kind: 'authenticated', tokens: tokens('a') }],
        ['an answer whose details are undefined', { kind: 'authenticated', tokens: tokens('a'), details: undefined }],
        ['a failed request', new HttpError(422, 'Invalid')],
    ] as const)('never calls onDetails for %s', async (_label, answer) => {
        const { state, api, context } = fixture();
        const received: unknown[] = [];
        api.logins.push(answer);
        api.users.push(ALICE);

        await loginWithCredentials(state, context, CREDENTIALS, recording(received)).catch(() => undefined);

        expect(api.calls[0]).toBe('login');
        expect(received).toStrictEqual([]);
    });

    it('never calls onDetails when overtaken before it sends', async () => {
        const { state, api, context } = fixture();
        const received: unknown[] = [];
        api.logins.push(completed('a'));

        const login = loginWithCredentials(state, context, CREDENTIALS, recording(received));

        await clearSession(state, context);

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.calls).toStrictEqual([]);
        expect(received).toStrictEqual([]);
    });

    it('still hands the details over when the session cannot be persisted', async () => {
        const { state, api, persistence, context } = fixture();
        const failure = new Error('quota');
        const received: unknown[] = [];
        api.logins.push(completed('a'));
        persistence.saveFailure = failure;

        const error: unknown = await loginWithCredentials(state, context, CREDENTIALS, recording(received)).catch(
            (caught: unknown) => caught,
        );

        expect(error).toBe(failure);
        expect(error).not.toHaveProperty('cause');
        expect(received).toStrictEqual([RECOVERY]);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
    });

    it('still hands the details over when the user cannot be loaded', async () => {
        const { state, api, persistence, context } = fixture();
        const failure = new NetworkError('offline');
        const received: unknown[] = [];
        api.logins.push(completed('a'));
        api.users.push(failure);

        await expect(loginWithCredentials(state, context, CREDENTIALS, recording(received))).rejects.toBe(failure);

        expect(received).toStrictEqual([RECOVERY]);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it.each([
        ['body', {}, { ...tokens('old'), user: ALICE }],
        ['cookie', { refreshToken: null }, createInitialSessionState()],
    ])(
        'still hands the details over when overtaken after the API answered, in %s transport',
        async (_label, overrides, after) => {
            const { state, api, context } = await signedIn(tokens('old', overrides));
            const response = deferred<LoginResult>();
            const received: unknown[] = [];
            api.logins.push(response.promise, new HttpError(422, 'Invalid'));

            const first = loginWithCredentials(state, context, CREDENTIALS, recording(received));

            await flush();
            const second = loginWithCredentials(state, context, CREDENTIALS);

            response.resolve(completed('a', overrides));

            await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
            await expect(second).rejects.toThrow('Invalid');
            expect(received).toStrictEqual([RECOVERY]);
            expect(api.logoutCalls).toStrictEqual([tokens('a', overrides)]);
            expect(state).toStrictEqual(after);
        },
    );

    it.each([
        ['persists', 'save'],
        ['loads its user', 'user'],
    ] as const)('still hands the details over when signed out while the session %s', async (_label, gated) => {
        const { state, api, persistence, context } = fixture();
        const gate = deferred<undefined>();
        const received: unknown[] = [];
        api.logins.push(completed('a'));
        api.users.push(gated === 'user' ? gate.promise.then(() => ALICE) : ALICE);
        persistence.saveGate = gated === 'save' ? gate.promise : null;

        const login = loginWithCredentials(state, context, CREDENTIALS, recording(received));

        await flush();
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await logout;

        await expect(login).resolves.toStrictEqual({ kind: 'superseded' });
        expect(received).toStrictEqual([RECOVERY]);
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('hands each of two overlapping sign-ins only its own details', async () => {
        const { state, api, context } = fixture();
        const earlier = deferred<LoginResult>();
        const later = { recoveryCodes: ['later-1'] };
        const first: unknown[] = [];
        const second: unknown[] = [];
        api.logins.push(earlier.promise, completed('b', {}, later));
        api.users.push(BOB);

        const overtaken = loginWithCredentials(state, context, CREDENTIALS, recording(first));

        await flush();
        const latest = loginWithCredentials(state, context, CREDENTIALS, recording(second));

        earlier.resolve(completed('a'));

        await expect(overtaken).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(latest).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(first).toStrictEqual([RECOVERY]);
        expect(second).toStrictEqual([later]);
    });

    it.each([
        ['body', {}, { ...tokens('old'), user: ALICE }, { revision: 1, session: persisted('old') }],
        ['cookie', { refreshToken: null }, createInitialSessionState(), { revision: 2, session: null }],
    ])(
        'fails the sign-in with what onDetails throws, discarding the issued session, in %s transport',
        async (_label, overrides, after, snapshot) => {
            const { state, api, persistence, context } = await signedIn(tokens('old', overrides));
            const failure = new Error('not shown');
            api.logins.push(completed('a', overrides));
            api.users.push(BOB);

            await expect(loginWithCredentials(state, context, CREDENTIALS, throwing(failure))).rejects.toBe(failure);

            expect(api.calls).toStrictEqual(['login', 'logout']);
            expect(api.logoutCalls).toStrictEqual([tokens('a', overrides)]);
            expect(persistence.operations).not.toContain('save@1:access-a');
            expect(state).toStrictEqual(after);
            expect(persistence.snapshot).toStrictEqual(snapshot);
        },
    );

    it.each([
        ['body', {}, ['refresh-old', 'refresh-old'], ['save@1:access-b']],
        ['cookie', { refreshToken: null }, [null, null], ['clear@1', 'save@2:access-b']],
    ])(
        'fails an overtaken sign-in with what onDetails throws, in %s transport',
        async (_label, overrides, presented, operations) => {
            const { state, api, persistence, context } = await signedIn(tokens('old', overrides));
            const response = deferred<LoginResult>();
            const failure = new Error('not shown');
            api.logins.push(response.promise, { kind: 'authenticated', tokens: tokens('b') });
            api.users.push(BOB);

            const first = loginWithCredentials(state, context, CREDENTIALS, throwing(failure));

            await flush();
            const second = loginWithCredentials(state, context, CREDENTIALS);

            response.resolve(completed('a', overrides));

            await expect(first).rejects.toBe(failure);
            await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
            expect(api.logoutCalls).toStrictEqual([tokens('a', overrides)]);
            expect(api.loginCalls.map(call => call.refreshToken)).toStrictEqual(presented);
            expect(persistence.operations).toStrictEqual(operations);
            expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        },
    );

    it.each([
        ['rejects', (): Promise<void> => Promise.reject(new Error('offline'))],
        [
            'throws',
            (): Promise<void> => {
                throw new Error('offline');
            },
        ],
    ])(
        'rethrows what onDetails throws when signing the issued session out %s and the store cannot be cleared',
        async (_label, logout) => {
            const { state, api, persistence, context } = await signedIn(tokens('old', { refreshToken: null }));
            const failure = new Error('not shown');
            api.logins.push(completed('a', { refreshToken: null }), { kind: 'authenticated', tokens: tokens('b') });
            api.users.push(BOB);
            api.logout = logout;
            persistence.clearFailure = new Error('unavailable');

            await expect(loginWithCredentials(state, context, CREDENTIALS, throwing(failure))).rejects.toBe(failure);
            expect(state).toStrictEqual(createInitialSessionState());
            expect(persistence.operations).toStrictEqual(['clear@1']);

            await expect(loginWithCredentials(state, context, CREDENTIALS)).resolves.toStrictEqual({
                kind: 'authenticated',
            });
            expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        },
    );

    it.each(
        [
            {
                overtaker: 'a clear',
                start: ({ state, context }: Fixture) => clearSession(state, context),
                logouts: [tokens('a')],
                after: createInitialSessionState(),
                session: null,
            },
            {
                overtaker: 'a sign-out',
                start: ({ state, context }: Fixture) => logoutSession(state, context),
                logouts: [tokens('a'), tokens('old')],
                after: createInitialSessionState(),
                session: null,
            },
            {
                overtaker: 'another sign-in',
                start: ({ state, context }: Fixture) => loginWithCredentials(state, context, CREDENTIALS),
                logouts: [tokens('a')],
                after: { ...tokens('b'), user: BOB },
                session: persisted('b', 'lineage-2'),
            },
        ].flatMap(row => [
            { ...row, ending: 'returns', throws: false },
            { ...row, ending: 'throws', throws: true },
        ]),
    )(
        'is overtaken by $overtaker its onDetails starts, when onDetails then $ending',
        async ({ start, logouts, after, session, throws }) => {
            const built = await signedIn(tokens('old'));
            const { state, api, persistence, context } = built;
            const failure = new Error('not shown');
            let started: Promise<unknown> = Promise.resolve();
            api.logins.push(completed('a'), { kind: 'authenticated', tokens: tokens('b') });
            api.users.push(BOB);

            const login = loginWithCredentials(state, context, CREDENTIALS, {
                onDetails: () => {
                    started = start(built);

                    if (throws) {
                        throw failure;
                    }
                },
            });

            const settled: unknown = await login.catch((caught: unknown) => ({ rethrown: caught === failure }));

            await started;

            expect(settled).toStrictEqual(throws ? { rethrown: true } : { kind: 'superseded' });
            expect(api.logoutCalls).toStrictEqual(logouts);
            expect(persistence.operations).not.toContain('save@1:access-a');
            expect(state).toStrictEqual(after);
            expect(persistence.snapshot).toStrictEqual({ revision: 2, session });
        },
    );

    it('does not wait for a promise onDetails returns', async () => {
        const { state, api, context } = fixture();
        api.logins.push(completed('a'));
        api.users.push(ALICE);

        await expect(
            loginWithCredentials(state, context, CREDENTIALS, returning(deferred<undefined>().promise)),
        ).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it('signs in when a promise onDetails returns rejects', async () => {
        const { state, api, context } = fixture();
        const failure = new Error('not shown');
        const rejected = Promise.reject(failure);
        const handled = expect(rejected).rejects.toBe(failure);
        api.logins.push(completed('a'));
        api.users.push(ALICE);

        await expect(loginWithCredentials(state, context, CREDENTIALS, returning(rejected))).resolves.toStrictEqual({
            kind: 'authenticated',
        });
        await handled;
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });
});

describe('refreshSession', () => {
    it('reads the store, presents the refresh token, persists the new pair, then applies it', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();

        expect(tokensOf(state)).toStrictEqual(tokens('a'));

        gate.resolve(undefined);

        await expect(refresh).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b') });
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
    });

    it('refreshes without a held refresh token, as with a cookie transport', async () => {
        const { state, api, context } = await signedIn(tokens('a', { refreshToken: null }));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b', { refreshToken: null }) });

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual([null]);
        expect(state.accessToken).toBe('access-b');
    });

    it('makes no request while the state holds no session', async () => {
        const { state, api, persistence, context } = fixture();

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.calls).toStrictEqual([]);
        expect(persistence.operations).toStrictEqual([]);
    });

    it('takes a rotation another context persisted instead of presenting the spent token', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const identity = sessionIdentity(state);
        persistence.write(tokens('b'), HELD);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.calls).toStrictEqual([]);
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
        expect(sessionIdentity(state)).toBe(identity);
    });

    it.each([
        ['another sign-in', tokens('b'), { ...tokens('b'), user: null }],
        ['a sign-out', null, { ...createInitialSessionState() }],
    ])('is superseded, without a request, by %s another context persisted', async (_label, written, expected) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        persistence.write(written);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.calls).toStrictEqual([]);
        expect(state).toStrictEqual(expected);
    });

    it('reports a failure to read the store without a request, keeping the tokens', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('unreadable');
        persistence.loadFailure = failure;

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'failed', error: failure });
        expect(api.calls).toStrictEqual([]);
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
    });

    it('is superseded without a request when a sign-out overtakes its read', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.loadGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        const clear = clearSession(state, context);

        gate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.calls).toStrictEqual([]);
        expect(persistence.operations).toStrictEqual(['load', 'clear@1']);
    });

    it('adopts nothing it read once a sign-out overtakes its read', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.loadGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        const clear = clearSession(state, context);

        persistence.write(tokens('b'));
        gate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.calls).toStrictEqual([]);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it.each([
        ['persist a rotation', { kind: 'refreshed', tokens: tokens('b') }],
        ['clear a refused session', REJECTED],
        ['clear a session refused for a missing cookie', MISSING_COOKIE],
    ] as const)('leaves the store alone when a clear overtakes it before it can %s', async (_label, result) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const gate = deferred<undefined>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.loadGate = gate.promise;
        const hydrate = hydrateSession(state, context);

        response.resolve(result);
        await flush();
        const clear = clearSession(state, context);

        gate.resolve(undefined);
        await Promise.all([hydrate, clear]);

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['load', 'load', 'clear@1']);
    });

    it('reports a rejected exchange lock as a failure, without a request', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        const failure = new Error('lock unavailable');

        await expect(
            refreshSession(state, { ...context, exchangeLock: { run: () => Promise.reject(failure) } }),
        ).resolves.toStrictEqual({ kind: 'failed', error: failure });
        expect(api.calls).toStrictEqual([]);
    });

    it('serialises refreshes, the later one taking the earlier rotation without a request', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });

        const results = await Promise.all([refreshSession(state, context), refreshSession(state, context)]);

        expect(results).toStrictEqual([{ kind: 'refreshed' }, { kind: 'refreshed' }]);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'load']);
    });

    it('serialises refreshes whose rotation keeps the access token, the later one taking it without a request', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b', { accessToken: 'access-a' }) });

        const results = await Promise.all([refreshSession(state, context), refreshSession(state, context)]);

        expect(results).toStrictEqual([{ kind: 'refreshed' }, { kind: 'refreshed' }]);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
    });

    it('keeps the new pair in memory and reports a failure when it cannot be persisted', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('quota');
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = failure;

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'failed', error: failure });
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a') });
    });

    it('persists the unsaved pair, then the next rotation over it', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('c') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-b']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: persisted('c') });

        await hydrateSession(state, context);

        expect(persistence.operations.at(-1)).toBe('load');
    });

    it('persists a pair a failed save left unsaved before asking the server again', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const error = new NetworkError('offline');
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        api.refreshes.push({ kind: 'retryable', error });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'retryable', error });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-b']);
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'save@1:access-b']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b') });

        await hydrateSession(state, context);

        expect(persistence.operations.at(-1)).toBe('load');
    });

    it('reports a pair that still cannot be persisted without asking the server', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('still full');
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.saveFailure = failure;

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'failed', error: failure });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
    });

    it('is superseded, without a request, by another sign-in found instead of persisting an unsaved pair', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.write(tokens('c'));

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(state).toStrictEqual({ ...tokens('c'), user: null });
    });

    it('takes a rotation found instead of persisting an unsaved pair, then rotates it', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') }, { kind: 'refreshed', tokens: tokens('d') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.write(tokens('c'), HELD);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-c']);
        expect(state).toStrictEqual({ ...tokens('d'), user: ALICE });
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: persisted('d') });
    });

    it('asks the server once a queued hydration has persisted the unsaved pair', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('c') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.saveGate = gate.promise;

        const hydrate = hydrateSession(state, context);
        const refresh = refreshSession(state, context);

        gate.resolve(undefined);
        await hydrate;

        await expect(refresh).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(persistence.operations).toStrictEqual([
            'load',
            'save@1:access-b',
            'save@1:access-b',
            'load',
            'save@2:access-c',
        ]);
    });

    it('is superseded without a request when a clear overtakes the persisting of an unsaved pair', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        const clear = clearSession(state, context);

        gate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'save@1:access-b', 'clear@2']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it('asks the server again when an earlier refresh persisted the unsaved pair it held, then failed', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const error = new NetworkError('offline');
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));
        api.refreshes.push({ kind: 'retryable', error }, { kind: 'refreshed', tokens: tokens('b') });

        const outcomes = await Promise.all([refreshSession(state, context), refreshSession(state, context)]);

        expect(outcomes).toStrictEqual([{ kind: 'retryable', error }, { kind: 'refreshed' }]);
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-a']);
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@1:stepped', 'load', 'save@2:access-b']);
        expect(tokensOf(state)).toStrictEqual(tokens('b'));
    });

    it('lets one rotation satisfy every refresh called while a pair was unsaved', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') }, { kind: 'refreshed', tokens: tokens('c') });

        const outcomes = await Promise.all([
            refreshSession(state, context),
            refreshSession(state, context),
            refreshSession(state, context),
        ]);

        expect(outcomes).toStrictEqual([{ kind: 'refreshed' }, { kind: 'refreshed' }, { kind: 'refreshed' }]);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(tokensOf(state)).toStrictEqual(tokens('b'));
    });

    it('lets a rotation after a hydration persisted the unsaved pair satisfy a second waiting refresh', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') }, { kind: 'refreshed', tokens: tokens('c') });

        const hydrate = hydrateSession(state, context);
        const outcomes = Promise.all([refreshSession(state, context), refreshSession(state, context)]);

        await hydrate;

        await expect(outcomes).resolves.toStrictEqual([{ kind: 'refreshed' }, { kind: 'refreshed' }]);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(tokensOf(state)).toStrictEqual(tokens('b'));
    });

    it('asks the server when a hydration queued ahead of it on a contended lock persisted the pair it held', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new InProcessSessionLock();
        const locked = { ...context, exchangeLock };
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') }, { kind: 'refreshed', tokens: tokens('c') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, locked);
        const holding = exchangeLock.run(() => gate.promise);

        const hydrate = hydrateSession(state, locked);
        const refresh = refreshSession(state, locked);

        gate.resolve(undefined);
        await holding;
        await hydrate;

        await expect(refresh).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-b']);
        expect(tokensOf(state)).toStrictEqual(tokens('c'));
        expect(persistence.operations).toStrictEqual([
            'load',
            'save@1:access-b',
            'save@1:access-b',
            'load',
            'save@2:access-c',
        ]);
    });

    it('takes without a request a rotation persisted after a hydration persisted the pair it held', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new InProcessSessionLock();
        const locked = { ...context, exchangeLock };
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, locked);
        const hydrate = hydrateSession(state, locked);
        const holding = exchangeLock.run(async () => {
            await gate.promise;
            persistence.write(tokens('c'), HELD);
        });

        const refresh = refreshSession(state, locked);

        await hydrate;
        gate.resolve(undefined);
        await holding;

        await expect(refresh).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(tokensOf(state)).toStrictEqual(tokens('c'));
    });

    it('takes without a request a rotation a hydration adopted over the unsaved pair it was called with', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));
        persistence.write(tokens('b'), HELD);

        const hydrate = hydrateSession(state, context);
        const refresh = refreshSession(state, context);

        await hydrate;

        await expect(refresh).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual([]);
        expect(tokensOf(state)).toStrictEqual(tokens('b'));
    });

    it('reads the store before asking when a hydration that read before another rotation dropped the pair it was to persist', async () => {
        const { state, api, persistence, context, other } = await twoSignedIn(tokens('a'));
        const gate = deferred<undefined>();
        const answer = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        await refreshSession(other, context);
        persistence.saveGate = gate.promise;
        persistence.saveFailure = new Error('quota');

        const replacing = replaceAccessToken(state, context, stepUp(state));

        await flush();
        persistence.loadAnswerGate = answer.promise;
        const hydrate = hydrateSession(state, context);

        gate.resolve(undefined);
        await replacing;
        await flush();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('c') });
        await refreshSession(other, context);
        const refresh = refreshSession(state, context);

        await flush();
        answer.resolve(undefined);
        await hydrate;

        await expect(refresh).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-b']);
        expect(tokensOf(state)).toStrictEqual(tokens('c'));
    });

    it('clears a refused session at the revision its retried save produced', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        api.refreshes.push(REJECTED);
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);

        await expect(refreshSession(state, context)).resolves.toStrictEqual(REJECTED);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'save@1:access-b', 'clear@2']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it.each([
        ['another sign-in', OTHER, { kind: 'superseded' }, null],
        ['a rotation of the held session', HELD, { kind: 'refreshed' }, ALICE],
    ])('adopts %s persisted while the rotation waited', async (_label, lineage, outcome, user) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        persistence.write(tokens('elsewhere'), lineage);
        gate.resolve(undefined);

        await expect(refresh).resolves.toStrictEqual(outcome);
        expect(state).toStrictEqual({ ...tokens('elsewhere'), user });
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('elsewhere', lineage) });
    });

    it('is superseded when another context signed out while the rotation waited', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        persistence.write(null);
        gate.resolve(undefined);

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it.each(['retryable', 'failed'] as const)('keeps the tokens on a %s failure', async kind => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const error = new HttpError(500, 'Server');
        api.refreshes.push({ kind, error });

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind, error });
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
        expect(persistence.operations).toStrictEqual(['load']);
    });

    it('classifies a failure the gateway throws, keeping the tokens when transient', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        const error = new NetworkError('offline');
        api.refreshes.push(error);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'retryable', error });
        expect(tokensOf(state)).toStrictEqual(tokens('a'));
    });

    it('classifies a thrown 401 as a rejection without a reason, clearing the session', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const error = new HttpError(401, 'Unauthorized');
        api.refreshes.push(error);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'rejected', error });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it.each([
        ['a rejection', REJECTED],
        ['a rejection for a missing cookie, keeping its reason', MISSING_COOKIE],
        ['a return to pending', { kind: 'interactionRequired', pending: PENDING }],
    ] as const)('clears the persisted session on %s', async (_label, result) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push(result);

        await expect(refreshSession(state, context)).resolves.toStrictEqual(result);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });

        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);
        await loginWithCredentials(state, context, CREDENTIALS);

        expect(persistence.operations).toStrictEqual(['load', 'clear@1', 'save@2:access-b']);
    });

    it("hands back a gateway's pending details on a return to pending, clearing the session", async () => {
        const state = createInitialSessionState();
        const api = new FakeSessionApi<PasswordCredentials, ChallengePending>();
        const persistence = new FakePersistence();
        const context = contextOver(api, persistence);
        persistence.snapshot = { revision: 1, session: persisted('a') };
        await hydrateSession(state, context);
        api.refreshes.push({ kind: 'interactionRequired', pending: CHALLENGE });

        const outcome = await refreshSession(state, context);
        const pending = outcome.kind === 'interactionRequired' ? outcome.pending : null;

        expect(outcome).toStrictEqual({ kind: 'interactionRequired', pending: CHALLENGE });
        expect(pending).toBe(CHALLENGE);
        expect(pending?.factors).toStrictEqual(['totp', 'sms']);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it.each([
        ['another sign-in', REJECTED, tokens('b'), OTHER, { kind: 'superseded' }, null],
        ['a rotation', REJECTED, tokens('b'), HELD, { kind: 'refreshed' }, ALICE],
        ['a sign-out', { kind: 'interactionRequired', pending: PENDING }, null, OTHER, { kind: 'superseded' }, null],
        ['another sign-in over a missing cookie', MISSING_COOKIE, tokens('b'), OTHER, { kind: 'superseded' }, null],
        ['a rotation over a missing cookie', MISSING_COOKIE, tokens('b'), HELD, { kind: 'refreshed' }, ALICE],
        ['a sign-out over a missing cookie', MISSING_COOKIE, null, OTHER, { kind: 'superseded' }, null],
    ] as const)(
        'adopts %s persisted during a refused request instead of clearing',
        async (_label, result, written, lineage, outcome, user) => {
            const { state, api, persistence, context } = await signedIn(tokens('a'));
            const response = deferred<RefreshResult>();
            api.refreshes.push(response.promise);

            const refresh = refreshSession(state, context);

            await flush();
            persistence.write(written, lineage);
            response.resolve(result);

            await expect(refresh).resolves.toStrictEqual(outcome);
            expect(state.accessToken).toBe(written?.accessToken ?? null);
            expect(state.user).toStrictEqual(user);
            expect(persistence.operations).toStrictEqual(['load', 'clear@1']);
            expect(persistence.snapshot.revision).toBe(2);
        },
    );

    it.each([
        ['a rejection', REJECTED],
        ['a rejection for a missing cookie', MISSING_COOKIE],
        ['a return to pending', { kind: 'interactionRequired', pending: PENDING }],
    ] as const)(
        'reports a failure when persistence cannot be cleared on %s, never re-adopting the refused pair',
        async (_label, result) => {
            const { state, api, persistence, context } = await signedIn(tokens('a'));
            const failure = new Error('unavailable');
            persistence.clearFailure = failure;
            api.refreshes.push(result);

            await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'failed', error: failure });
            expect(state).toStrictEqual(createInitialSessionState());

            await hydrateSession(state, context);

            expect(state).toStrictEqual(createInitialSessionState());
            expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a') });
        },
    );

    it.each([
        ['a transient failure', { kind: 'retryable', error: null }],
        ['a rejection for a missing cookie', MISSING_COOKIE],
    ] as const)(
        'is superseded by a sign-out during the request, which presents its own tokens, on %s',
        async (_label, result) => {
            const { state, api, persistence, context } = await signedIn(tokens('a'));
            const response = deferred<RefreshResult>();
            api.refreshes.push(response.promise);

            const refresh = refreshSession(state, context);

            await flush();
            const logout = logoutSession(state, context);

            response.resolve(result);
            await logout;

            await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
            expect(state).toStrictEqual(createInitialSessionState());
            expect(persistence.operations).toStrictEqual(['load', 'clear@1', 'load']);
            expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
            expect(api.logoutCalls).toStrictEqual([tokens('a')]);
        },
    );

    it('signs out the rotation a sign-out during the request discards, in place of the sign-out', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        const logout = logoutSession(state, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'clear@1']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
    });

    it('leaves a rotation whose refresh token travels in a cookie to the sign-out that discards it', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a', { refreshToken: null }));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        const logout = logoutSession(state, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('b', { refreshToken: null }) });
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['load', 'clear@1', 'load']);
        expect(api.logoutCalls).toStrictEqual([tokens('a', { refreshToken: null })]);
    });

    it('still settles superseded when signing out the rotation it discards fails, the sign-out sending nothing', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise);
        api.logouts.push(new NetworkError('offline'));

        const refresh = refreshSession(state, context);

        await flush();
        const logout = logoutSession(state, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['load', 'clear@1']);
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
    });

    it.each([
        ['succeeds', []],
        ['fails', [new NetworkError('offline')]],
    ])(
        'signs out the rotation it discards once another context signs out during the request, which still presents its own tokens, when that %s',
        async (_label, failures) => {
            const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
            const response = deferred<RefreshResult>();
            api.refreshes.push(response.promise);
            api.logouts.push(...failures);

            const refresh = refreshSession(other, context);

            await flush();
            const logout = logoutSession(state, context);

            await flush();
            response.resolve({ kind: 'refreshed', tokens: tokens('b') });
            await logout;

            await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
            expect(api.logoutCalls).toStrictEqual([tokens('b'), tokens('a')]);
            expect(other).toStrictEqual(createInitialSessionState());
            expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
        },
    );

    it('signs out both the rotation it discards and the session a store reset put in its place before a sign-out', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.snapshot = { revision: 1, session: persisted('b', OTHER) };
        await hydrateSession(state, context);
        const logout = logoutSession(state, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('c') });
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.logoutCalls).toStrictEqual([tokens('c'), tokens('b')]);
    });

    it('still serves a sign-out of its session once the state adopted and signed out another session', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        const first = logoutSession(state, context);

        await flush();
        persistence.snapshot = { revision: 2, session: persisted('b', OTHER) };
        await hydrateSession(state, context);
        const second = logoutSession(state, context);

        await flush();
        persistence.snapshot = { revision: 2, session: null };
        response.resolve({ kind: 'refreshed', tokens: tokens('c') });
        await Promise.all([first, second]);

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.logoutCalls).toStrictEqual([tokens('c')]);
    });

    it('serves a sign-out of its session that starts once it was superseded, even when its clear later learns newer tokens', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const gate = deferred<undefined>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        await clearSession(state, context);
        persistence.snapshot = { revision: 3, session: persisted('b') };
        await hydrateSession(state, context);
        persistence.loadGate = gate.promise;
        const hydrate = hydrateSession(state, context);

        await flush();
        response.resolve({ kind: 'refreshed', tokens: tokens('c') });
        await flush();
        const logout = logoutSession(state, context);

        persistence.write(tokens('d'), HELD);
        gate.resolve(undefined);
        await Promise.all([hydrate, logout]);

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.logoutCalls).toStrictEqual([tokens('c')]);
        expect(persistence.snapshot).toStrictEqual({ revision: 5, session: null });
    });

    it('is superseded by a sign-out while the new pair persists', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'clear@2']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
    });

    it('is superseded by a sign-out while a failed persist settles', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;
        persistence.saveFailure = new Error('quota');

        const refresh = refreshSession(state, context);

        await flush();
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);

        await hydrateSession(state, context);

        expect(persistence.operations.at(-1)).toBe('load');
    });

    it('is superseded by another context while the new pair persists', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = gate.promise;

        const refresh = refreshSession(state, context);

        await flush();
        const clear = clearSession(state, context);

        persistence.write(tokens('elsewhere'));
        gate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'clear@1', 'clear@2']);
    });

    it.each([
        ['clears', null],
        ['fails to clear', new Error('unavailable')],
    ])('is superseded by a sign-out while the refused session %s', async (_label, failure) => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.refreshes.push(REJECTED);
        persistence.clearGate = gate.promise;
        persistence.clearFailure = failure;

        const refresh = refreshSession(state, context);

        await flush();
        persistence.write(tokens('b'));
        const logout = logoutSession(state, context);

        gate.resolve(undefined);
        await logout;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'clear@1', 'clear@1', 'clear@2', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it.each([
        ['a clear', clearSession],
        ['a sign-out', logoutSession],
    ])(
        'keeps another context from presenting the spent token until %s that overtook its request lands',
        async (_label, end) => {
            const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
            const response = deferred<RefreshResult>();
            const gate = deferred<undefined>();
            api.refreshes.push(response.promise);

            const refresh = refreshSession(state, context);

            await flush();
            persistence.clearGate = gate.promise;
            const ending = end(state, context);
            const next = refreshSession(other, context);

            response.resolve({ kind: 'refreshed', tokens: tokens('b') });

            await expect(settles(refresh)).resolves.toBe(false);
            expect(api.refreshCalls).toStrictEqual(['refresh-a']);

            gate.resolve(undefined);
            await ending;

            await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
            await expect(next).resolves.toStrictEqual({ kind: 'superseded' });
            expect(api.refreshCalls).toStrictEqual(['refresh-a']);
            expect(api.logoutCalls).toStrictEqual([tokens('b')]);
            expect(other).toStrictEqual(createInitialSessionState());
            expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
        },
    );

    it('keeps another context from presenting the spent token until a clear that overtook the rotation before it was saved lands', async () => {
        const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const loadGate = deferred<undefined>();
        const clearGate = deferred<undefined>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.loadGate = loadGate.promise;
        const hydrate = hydrateSession(state, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });
        await flush();
        persistence.clearGate = clearGate.promise;
        const clear = clearSession(state, context);
        const next = refreshSession(other, context);

        loadGate.resolve(undefined);
        await hydrate;

        await expect(settles(refresh)).resolves.toBe(false);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);

        clearGate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(next).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(other).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'load', 'clear@1', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('keeps another context from presenting the spent token until a clear queued behind a failed save of the rotation lands', async () => {
        const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
        const saveGate = deferred<undefined>();
        const clearGate = deferred<undefined>();
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveGate = saveGate.promise;
        persistence.saveFailure = new Error('quota');

        const refresh = refreshSession(state, context);

        await flush();
        persistence.clearGate = clearGate.promise;
        const clear = clearSession(state, context);
        const next = refreshSession(other, context);

        saveGate.resolve(undefined);

        await expect(settles(refresh)).resolves.toBe(false);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);

        clearGate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(next).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(other).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'clear@1', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it.each([
        ['a return to pending', { kind: 'interactionRequired', pending: PENDING }],
        ['a refusal', REJECTED],
    ] as const)(
        'keeps another context from presenting the token until a clear that overtook discarding it on %s lands',
        async (_label, result) => {
            const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
            const response = deferred<RefreshResult>();
            const loadGate = deferred<undefined>();
            const clearGate = deferred<undefined>();
            api.refreshes.push(response.promise);

            const refresh = refreshSession(state, context);

            await flush();
            persistence.loadGate = loadGate.promise;
            const hydrate = hydrateSession(state, context);

            response.resolve(result);
            await flush();
            persistence.clearGate = clearGate.promise;
            const clear = clearSession(state, context);
            const next = refreshSession(other, context);

            loadGate.resolve(undefined);
            await hydrate;

            await expect(settles(refresh)).resolves.toBe(false);
            expect(api.refreshCalls).toStrictEqual(['refresh-a']);

            clearGate.resolve(undefined);
            await clear;

            await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
            await expect(next).resolves.toStrictEqual({ kind: 'superseded' });
            expect(api.refreshCalls).toStrictEqual(['refresh-a']);
            expect(other).toStrictEqual(createInitialSessionState());
            expect(persistence.operations).toStrictEqual(['load', 'load', 'clear@1', 'load']);
            expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
        },
    );

    it('keeps another context from presenting the token until a clear that overtook a failed discard on a return to pending lands', async () => {
        const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const discardGate = deferred<undefined>();
        const clearGate = deferred<undefined>();
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.clearGate = discardGate.promise;
        persistence.clearFailure = new Error('unavailable');
        response.resolve({ kind: 'interactionRequired', pending: PENDING });
        await flush();
        persistence.clearGate = clearGate.promise;
        const clear = clearSession(state, context);
        const next = refreshSession(other, context);

        discardGate.resolve(undefined);

        await expect(settles(refresh)).resolves.toBe(false);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);

        clearGate.resolve(undefined);
        await clear;

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(next).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(other).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual(['load', 'clear@1', 'clear@1', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('settles only once a clear that overtook its request has failed to persist, leaving the spent pair stored', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const gate = deferred<undefined>();
        const failure = new Error('unavailable');
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.clearGate = gate.promise;
        persistence.clearFailure = failure;
        const clear = clearSession(state, context).catch((error: unknown) => error);

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });

        await expect(settles(refresh)).resolves.toBe(false);

        gate.resolve(undefined);

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(clear).resolves.toBe(failure);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a') });
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
    });

    it('signs out the rotation a clear overtook once the clear settles, holding the exchange lock but not the store until the attempt does', async () => {
        const { state, other, api, persistence, context } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const gate = deferred<undefined>();
        const attempt = deferred<undefined>();
        api.refreshes.push(response.promise);
        api.logouts.push(attempt.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.clearGate = gate.promise;
        const clear = clearSession(state, context);
        const next = refreshSession(other, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });
        await flush();

        expect(api.logoutCalls).toStrictEqual([]);

        gate.resolve(undefined);
        await clear;
        await flush();

        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
        await expect(settles(hydrateSession(state, context))).resolves.toBe(true);
        await expect(settles(refresh)).resolves.toBe(false);
        await expect(settles(next)).resolves.toBe(false);

        attempt.resolve(undefined);

        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(next).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
    });

    it('runs every exchange under the context exchange lock', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        const exchangeLock = new CountingLock();
        const locked = { ...context, exchangeLock };
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        api.logins.push({ kind: 'authenticated', tokens: tokens('c') });
        api.users.push(BOB);

        await refreshSession(state, locked);
        await loginWithCredentials(state, locked, CREDENTIALS);
        await logoutSession(state, locked);

        expect(exchangeLock.runs).toBe(3);
        expect(api.calls).toStrictEqual(['refresh', 'login', 'currentUser', 'logout']);
    });
});

describe('replaceAccessToken', () => {
    it('persists the new access token and expiry with the held refresh token, keeping the user and identity', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new CountingLock();
        const identity = sessionIdentity(state);

        await expect(replaceAccessToken(state, { ...context, exchangeLock }, stepUp(state))).resolves.toStrictEqual({
            kind: 'replaced',
        });
        expect(state).toStrictEqual({ ...steppedUp('refresh-a').tokens, user: ALICE });
        expect(sessionIdentity(state)).toBe(identity);
        expect(persistence.operations).toStrictEqual(['save@1:stepped']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: steppedUp('refresh-a') });
        expect(exchangeLock.runs).toBe(1);
        expect(api.calls).toStrictEqual([]);
    });

    it('replaces the token of a session with no refresh token and no expiry', async () => {
        const { state, persistence, context } = await signedIn(tokens('a', { refreshToken: null }));

        await expect(replaceAccessToken(state, context, stepUp(state, null))).resolves.toStrictEqual({
            kind: 'replaced',
        });
        expect(state).toStrictEqual({
            accessToken: 'stepped',
            refreshToken: null,
            expiresAtEpochMs: null,
            user: ALICE,
        });
        expect(persistence.snapshot.session?.tokens).toStrictEqual(tokensOf(state));
    });

    it.each<[string, (fixture: Fixture) => Promise<AccessTokenReplacement>]>([
        ['no session named', async ({ state }) => ({ ...stepUp(state), session: null })],
        [
            'a session a sign-in replaced',
            async ({ state, api, context }) => {
                const replacement = stepUp(state);
                api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
                api.users.push(BOB);
                await loginWithCredentials(state, context, CREDENTIALS);

                return replacement;
            },
        ],
        [
            'a session signed out',
            async ({ state, context }) => {
                const replacement = stepUp(state);
                await logoutSession(state, context);

                return replacement;
            },
        ],
        [
            'a session replaced by adopting a sign-in from another context',
            async ({ state, persistence, context }) => {
                const replacement = stepUp(state);
                persistence.write(tokens('b'));
                await hydrateSession(state, context);

                return replacement;
            },
        ],
    ])('is superseded, without the lock or a write, for %s', async (_label, prepare) => {
        const built = await signedIn(tokens('a'));
        const replacement = await prepare(built);
        const held = { ...built.state };
        const exchangeLock = new CountingLock();
        built.persistence.operations.length = 0;

        await expect(
            replaceAccessToken(built.state, { ...built.context, exchangeLock }, replacement),
        ).resolves.toStrictEqual({ kind: 'superseded' });
        expect(built.state).toStrictEqual(held);
        expect(built.persistence.operations).toStrictEqual([]);
        expect(exchangeLock.runs).toBe(0);
    });

    it('is superseded while the state holds no session', async () => {
        const { state, persistence, context } = fixture();

        await expect(replaceAccessToken(state, context, stepUp(state))).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.operations).toStrictEqual([]);
    });

    it('is superseded without a write when a clear lands while it waits on the exchange lock', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const exchangeLock = new InProcessSessionLock();
        const locked = { ...context, exchangeLock };
        const gate = deferred<undefined>();
        const holding = exchangeLock.run(() => gate.promise);

        const replacing = replaceAccessToken(state, locked, stepUp(state));

        await flush();
        await clearSession(state, locked);
        gate.resolve(undefined);
        await holding;

        await expect(replacing).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['clear@1']);
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('is superseded without a write by a sign-in that lands while it waits on the exchange lock', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const login = deferred<LoginResult>();
        api.logins.push(login.promise);
        api.users.push(BOB);

        const signingIn = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const replacing = replaceAccessToken(state, context, stepUp(state));

        login.resolve({ kind: 'authenticated', tokens: tokens('b') });
        await signingIn;

        await expect(replacing).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['save@1:access-b']);
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
    });

    it('waits for a refresh in flight and keeps the refresh token it rotated', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        api.refreshes.push(response.promise, { kind: 'refreshed', tokens: tokens('c') });

        const refreshing = refreshSession(state, context);

        await flush();
        const replacing = replaceAccessToken(state, context, stepUp(state));

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });

        await expect(refreshing).resolves.toStrictEqual({ kind: 'refreshed' });
        await expect(replacing).resolves.toStrictEqual({ kind: 'replaced' });
        expect(state).toStrictEqual({ ...steppedUp('refresh-b').tokens, user: ALICE });
        expect(persistence.operations).toStrictEqual(['load', 'save@1:access-b', 'save@2:stepped']);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-b']);
    });

    it('lets a refresh queued behind it take the new token without a request', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.saveGate = gate.promise;

        const replacing = replaceAccessToken(state, context, stepUp(state));

        await flush();
        const refreshing = refreshSession(state, context);

        gate.resolve(undefined);

        await expect(replacing).resolves.toStrictEqual({ kind: 'replaced' });
        await expect(refreshing).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.calls).toStrictEqual([]);
        expect(state).toStrictEqual({ ...steppedUp('refresh-a').tokens, user: ALICE });
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'load']);
    });

    it('lets a later refresh ask the server with the refresh token it kept', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });

        await replaceAccessToken(state, context, stepUp(state));

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'load', 'save@2:access-b']);
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
    });

    it.each([
        ['another rotation', tokens('b')],
        [
            'a rotation carrying the same access token with another expiry',
            tokens('b', { accessToken: 'stepped', expiresAtEpochMs: 5000 }),
        ],
    ])(
        'writes again over %s of the session another context persisted, keeping its refresh token',
        async (_label, written) => {
            const { state, persistence, context } = await signedIn(tokens('a'));
            persistence.write(written, HELD);

            await expect(replaceAccessToken(state, context, stepUp(state))).resolves.toStrictEqual({
                kind: 'replaced',
            });
            expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@2:stepped']);
            expect(persistence.snapshot).toStrictEqual({ revision: 3, session: steppedUp('refresh-b') });
            expect(state).toStrictEqual({ ...steppedUp('refresh-b').tokens, user: ALICE });
        },
    );

    it('writes again while other contexts keep persisting rotations first', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const raced = { ...context, persistence: racedBy(persistence, [tokens('b'), tokens('c')]) };

        await expect(replaceAccessToken(state, raced, stepUp(state))).resolves.toStrictEqual({ kind: 'replaced' });
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@2:stepped', 'save@3:stepped']);
        expect(persistence.snapshot).toStrictEqual({ revision: 4, session: steppedUp('refresh-c') });
        expect(state).toStrictEqual({ ...steppedUp('refresh-c').tokens, user: ALICE });
    });

    it('is superseded by a clear found after adopting a rotation from another context', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const raced = { ...context, persistence: racedBy(persistence, [tokens('b'), null]) };

        await expect(replaceAccessToken(state, raced, stepUp(state))).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@2:stepped']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
        expect(state).toStrictEqual(createInitialSessionState());
    });

    it.each<[string, SessionSnapshot, SessionState]>([
        [
            'a sign-in in another context',
            { revision: 2, session: persisted('b', OTHER) },
            { ...tokens('b'), user: null },
        ],
        ['a clear in another context', { revision: 2, session: null }, createInitialSessionState()],
        ['a reset to a lower revision', { revision: 0, session: persisted('b') }, createInitialSessionState()],
        [
            'a reset to the same revision under another sign-in',
            { revision: 1, session: persisted('b', OTHER) },
            { ...tokens('b'), user: null },
        ],
    ])('is superseded by %s found on writing, never restoring the session', async (_label, snapshot, expected) => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        persistence.snapshot = snapshot;

        await expect(replaceAccessToken(state, context, stepUp(state))).resolves.toStrictEqual({ kind: 'superseded' });
        expect(persistence.operations).toStrictEqual(['save@1:stepped']);
        expect(persistence.snapshot).toStrictEqual(snapshot);
        expect(state).toStrictEqual(expected);
    });

    it.each([
        ['clear', clearSession, ['save@1:stepped', 'clear@2']],
        ['sign-out', logoutSession, ['save@1:stepped', 'clear@2', 'load']],
    ])(
        'is superseded by a %s while it persists, which clears the revision it wrote',
        async (_label, transition, operations) => {
            const { state, persistence, context } = await signedIn(tokens('a'));
            const gate = deferred<undefined>();
            persistence.saveGate = gate.promise;

            const replacing = replaceAccessToken(state, context, stepUp(state));

            await flush();
            const clearing = transition(state, context);

            gate.resolve(undefined);
            await clearing;

            await expect(replacing).resolves.toStrictEqual({ kind: 'superseded' });
            expect(persistence.operations).toStrictEqual(operations);
            expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
            expect(state).toStrictEqual(createInitialSessionState());
        },
    );

    it('persists a rotated pair left unsaved along with the new token', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);

        await expect(replaceAccessToken(state, context, stepUp(state))).resolves.toStrictEqual({ kind: 'replaced' });
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: steppedUp('refresh-b') });

        await hydrateSession(state, context);

        expect(persistence.operations.at(-1)).toBe('load');
    });

    it('keeps a token it cannot persist and reports the failure', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('quota');
        persistence.saveFailure = failure;

        await expect(replaceAccessToken(state, context, stepUp(state))).resolves.toStrictEqual({
            kind: 'failed',
            error: failure,
        });
        expect(state).toStrictEqual({ ...steppedUp('refresh-a').tokens, user: ALICE });
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a') });
        expect(api.calls).toStrictEqual([]);
    });

    it('lets the next refresh persist a token it could not, before asking the server', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@1:stepped', 'save@2:access-b']);
        expect(api.refreshCalls).toStrictEqual(['refresh-a']);
    });

    it('lets the next hydration persist a token it could not', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));

        await hydrateSession(state, context);

        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'save@1:stepped']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: steppedUp('refresh-a') });
        expect(state).toStrictEqual({ ...steppedUp('refresh-a').tokens, user: ALICE });
    });

    it('keeps the rotation of a refresh in another context when the next hydration persists a token it could not', async () => {
        const { state, api, persistence, context, other } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));
        api.refreshes.push(response.promise, { kind: 'refreshed', tokens: tokens('c') });

        const refreshing = refreshSession(other, context);

        await flush();
        const hydrate = hydrateSession(state, context);

        await expect(settles(hydrate)).resolves.toBe(false);
        response.resolve({ kind: 'refreshed', tokens: tokens('b') });

        await expect(refreshing).resolves.toStrictEqual({ kind: 'refreshed' });
        await hydrate;
        expect(tokensOf(other)).toStrictEqual(tokens('b'));
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b') });
        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'load', 'save@1:access-b', 'save@1:stepped']);

        await expect(refreshSession(other, context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(api.refreshCalls).toStrictEqual(['refresh-a', 'refresh-b']);
    });

    it('keeps the rotation of a refresh in another context that hydrates during its request when the next hydration persists a token it could not', async () => {
        const { state, api, persistence, context, other } = await twoSignedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        persistence.saveFailure = new Error('quota');
        await replaceAccessToken(state, context, stepUp(state));
        api.refreshes.push(response.promise);

        const refreshing = refreshSession(other, context);

        await flush();
        const hydrate = hydrateSession(state, context);

        await flush();
        await hydrateSession(other, context);
        response.resolve({ kind: 'refreshed', tokens: tokens('b') });

        await expect(refreshing).resolves.toStrictEqual({ kind: 'refreshed' });
        await hydrate;
        expect(tokensOf(other)).toStrictEqual(tokens('b'));
        expect(tokensOf(state)).toStrictEqual(tokens('b'));
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: persisted('b') });
    });

    it('is superseded by a clear while a failed persist settles, leaving nothing unsaved', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.saveGate = gate.promise;
        persistence.saveFailure = new Error('quota');

        const replacing = replaceAccessToken(state, context, stepUp(state));

        await flush();
        const clearing = clearSession(state, context);

        gate.resolve(undefined);
        await clearing;

        await expect(replacing).resolves.toStrictEqual({ kind: 'superseded' });
        expect(state).toStrictEqual(createInitialSessionState());

        await hydrateSession(state, context);

        expect(persistence.operations).toStrictEqual(['save@1:stepped', 'clear@1', 'load']);
    });

    it('reports a rejected exchange lock as a failure, changing nothing', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('lock unavailable');

        await expect(
            replaceAccessToken(
                state,
                { ...context, exchangeLock: { run: () => Promise.reject(failure) } },
                stepUp(state),
            ),
        ).resolves.toStrictEqual({ kind: 'failed', error: failure });
        expect(state).toStrictEqual({ ...tokens('a'), user: ALICE });
        expect(persistence.operations).toStrictEqual([]);
    });

    it('keeps the user a fetch in flight loads', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        const user = deferred<SessionUser>();
        state.user = null;
        api.users.push(user.promise);

        const rehydrating = rehydrateSessionUser(state, context);

        await replaceAccessToken(state, context, stepUp(state));
        user.resolve(ALICE);
        await rehydrating;

        expect(state).toStrictEqual({ ...steppedUp('refresh-a').tokens, user: ALICE });
    });
});

describe('logoutSession', () => {
    it('clears the session, then signs it out server-side with its captured tokens', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));

        const logout = logoutSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());

        await logout;

        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
        expect(persistence.operations).toStrictEqual(['clear@1', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('clears the state and the store at once while the server never answers', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.logouts.push(new Promise<undefined>(() => undefined));

        void logoutSession(state, context);
        await flush();

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);

        await clearSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
    });

    it('signs out tokens set on the state directly, with no persisted session behind them', async () => {
        const { state, api, persistence, context } = fixture();
        Object.assign(state, tokens('a'));

        await logoutSession(state, context);

        expect(persistence.operations).toStrictEqual(['clear@0', 'load']);
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
    });

    it('makes no request when the state holds no session', async () => {
        const { state, api, persistence, context } = fixture();

        await logoutSession(state, context);

        expect(api.calls).toStrictEqual([]);
        expect(persistence.operations).toStrictEqual(['clear@0']);
    });

    it('clears the session even when the server cannot be reached', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        api.logouts.push(new NetworkError('offline'));

        await logoutSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());
    });

    it('signs the session out with a rotation of it another context persisted before the clear', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        persistence.write(tokens('b'), HELD);

        await logoutSession(state, context);

        expect(persistence.operations).toStrictEqual(['clear@1', 'clear@2', 'load']);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: null });
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
    });

    it.each<[string, (persistence: FakePersistence) => void]>([
        [
            'signed another session in',
            persistence => {
                persistence.write(tokens('b'));
            },
        ],
        [
            'cleared it',
            persistence => {
                persistence.write(null);
            },
        ],
        [
            'restored an older snapshot of it',
            persistence => {
                persistence.snapshot = { revision: 0, session: persisted('b') };
            },
        ],
    ])(
        'clears the store, leaving its refresh token out of the request, once another context %s',
        async (_label, change) => {
            const { state, api, persistence, context } = await signedIn(tokens('a'));
            change(persistence);

            await logoutSession(state, context);

            expect(persistence.snapshot.session).toBeNull();
            expect(api.logoutCalls).toStrictEqual([tokens('a', { refreshToken: null })]);
        },
    );

    it('keeps the access token it learned, leaving the refresh token out, once the session then left the store', async () => {
        const built = await signedIn(tokens('a'));
        const persistence = clearsRacedBy(built.persistence, [
            { revision: 2, session: persisted('b') },
            { revision: 3, session: null },
        ]);

        await logoutSession(built.state, { ...built.context, persistence });

        expect(built.persistence.snapshot).toStrictEqual({ revision: 4, session: null });
        expect(built.api.logoutCalls).toStrictEqual([tokens('b', { refreshToken: null })]);
    });

    it('keeps the highest revision of the session it learned when a lower one follows', async () => {
        const built = await signedIn(tokens('a'));
        const persistence = clearsRacedBy(built.persistence, [
            { revision: 3, session: persisted('c') },
            { revision: 2, session: persisted('b') },
        ]);

        await logoutSession(built.state, { ...built.context, persistence });

        expect(built.api.logoutCalls).toStrictEqual([tokens('c', { refreshToken: null })]);
    });

    it.each<[string, SessionSnapshot[], SessionTokens]>([
        [
            'its session stored again after another sign-in',
            [
                { revision: 2, session: { lineage: OTHER, tokens: tokens('x', { refreshToken: null }) } },
                { revision: 2, session: { lineage: HELD, tokens: tokens('b', { refreshToken: null }) } },
            ],
            tokens('b', { refreshToken: null }),
        ],
        [
            'an older version of its session',
            [{ revision: 1, session: { lineage: HELD, tokens: tokens('x', { refreshToken: null }) } }],
            tokens('a', { refreshToken: null }),
        ],
    ])(
        'presents the tokens of %s only when stored above the revision it was called at, though its own rotation was saved since',
        async (_label, snapshots, presented) => {
            const built = await signedIn(tokens('a', { refreshToken: null }));
            const context = { ...built.context, persistence: clearsRacedBy(built.persistence, snapshots) };
            const gate = deferred<undefined>();
            built.api.refreshes.push({ kind: 'refreshed', tokens: tokens('b', { refreshToken: null }) });
            built.persistence.saveGate = gate.promise;

            const refresh = refreshSession(built.state, context);

            await flush();
            const logout = logoutSession(built.state, context);

            gate.resolve(undefined);
            await Promise.all([refresh, logout]);

            expect(built.persistence.snapshot.session).toBeNull();
            expect(built.api.logoutCalls).toStrictEqual([presented]);
        },
    );

    it('presents a rotation it could not persist when nothing was written since', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        persistence.saveFailure = new Error('quota');

        await expect(refreshSession(state, context)).resolves.toHaveProperty('kind', 'failed');
        await logoutSession(state, context);

        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
    });

    it.each<[string, (fixture: SharedFixture) => Promise<unknown>, SessionTokens]>([
        [
            'a rotation',
            ({ state, api, context }) => {
                api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });

                return refreshSession(state, context);
            },
            tokens('b', { refreshToken: null }),
        ],
        [
            'an access token',
            ({ state, context }) => replaceAccessToken(state, context, stepUp(state)),
            steppedUp(null).tokens,
        ],
    ])(
        'leaves the refresh token out once another context replaced the access token over %s it could not persist',
        async (_label, hold, presented) => {
            const built = await twoSignedIn(tokens('a'));
            const { state, other, api, persistence, context } = built;
            persistence.saveFailure = new Error('quota');

            await expect(hold(built)).resolves.toHaveProperty('kind', 'failed');
            await expect(
                replaceAccessToken(other, context, { ...stepUp(other), accessToken: 'elsewhere' }),
            ).resolves.toStrictEqual({ kind: 'replaced' });
            await logoutSession(state, context);

            expect(persistence.snapshot.session).toBeNull();
            expect(api.logoutCalls).toStrictEqual([presented]);
        },
    );

    it('rejects with the clear failure, sending nothing, once a refresh it overtook signed the rotation out', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<RefreshResult>();
        const failure = new Error('unavailable');
        api.refreshes.push(response.promise);

        const refresh = refreshSession(state, context);

        await flush();
        persistence.clearFailure = failure;
        const logout = logoutSession(state, context);

        response.resolve({ kind: 'refreshed', tokens: tokens('b') });

        await expect(logout).rejects.toBe(failure);
        await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
        expect(api.logoutCalls).toStrictEqual([tokens('b')]);
        expect(persistence.snapshot).toStrictEqual({ revision: 1, session: persisted('a') });
    });

    it('skips the request once another context has written since the clear', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.loadGate = gate.promise;

        const logout = logoutSession(state, context);

        await flush();
        persistence.write(tokens('b'));
        gate.resolve(undefined);
        await logout;

        expect(api.calls).toStrictEqual([]);
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: persisted('b', OTHER) });
    });

    it('skips the request when the store cannot be read, failing closed', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        persistence.clearGate = gate.promise;

        const logout = logoutSession(state, context);

        persistence.loadFailure = new Error('unreadable');
        gate.resolve(undefined);

        await expect(logout).resolves.toBeUndefined();
        expect(api.calls).toStrictEqual([]);
    });

    it('signs the session out server-side, then rethrows, when the store cannot be cleared', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('unavailable');
        persistence.clearFailure = failure;

        await expect(logoutSession(state, context)).rejects.toBe(failure);
        expect(state).toStrictEqual(createInitialSessionState());
        expect(api.logoutCalls).toStrictEqual([tokens('a')]);
    });

    it('skips the request, then rethrows, when the store moved on and cannot be cleared', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const failure = new Error('unavailable');
        persistence.write(tokens('b'));
        persistence.clearFailure = failure;

        await expect(logoutSession(state, context)).rejects.toBe(failure);
        expect(api.calls).toStrictEqual([]);
    });

    it('skips the request when a sign-in landed in this state before the clear was written', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);
        persistence.clearGate = gate.promise;

        const logout = logoutSession(state, context);
        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(tokens('elsewhere'));
        gate.resolve(undefined);
        await logout;

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(api.calls).toStrictEqual(['login', 'currentUser']);
        expect(persistence.operations).toStrictEqual(['clear@1', 'save@1:access-b', 'save@2:access-b']);
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
    });

    it('lets a sign-in started during the server call land once it settles', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<undefined>();
        api.logouts.push(response.promise);
        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);

        const logout = logoutSession(state, context);

        await flush();
        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();

        expect(api.calls).toStrictEqual(['logout']);

        response.resolve(undefined);
        await logout;

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(api.loginCalls[0]?.refreshToken).toBeNull();
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
        expect(persistence.snapshot).toStrictEqual({ revision: 3, session: persisted('b', 'lineage-1') });
    });

    it('leaves the state signed out when a sign-in started during the server call ends pending', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const response = deferred<undefined>();
        api.logouts.push(response.promise);
        api.logins.push({ kind: 'interactionRequired', pending: PENDING });

        const logout = logoutSession(state, context);
        const login = loginWithCredentials(state, context, CREDENTIALS);

        response.resolve(undefined);
        await logout;

        await expect(login).resolves.toStrictEqual({ kind: 'interactionRequired', pending: PENDING });
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it.each([
        ['another sign-in started', 'login'],
        ['a clear', 'clear'],
    ] as const)(
        'signs out when %s while a session whose refresh credential travels in a cookie was issued',
        async (_label, overtaking) => {
            const { state, api, persistence, context } = await signedIn(tokens('a', { refreshToken: null }));
            const response = deferred<LoginResult>();
            api.logins.push(response.promise, new HttpError(422, 'Invalid'));

            const first = loginWithCredentials(state, context, CREDENTIALS);

            await flush();
            const second =
                overtaking === 'login'
                    ? loginWithCredentials(state, context, CREDENTIALS)
                    : clearSession(state, context);

            response.resolve({ kind: 'authenticated', tokens: tokens('b', { refreshToken: null }) });

            await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
            expect(state).toStrictEqual(createInitialSessionState());
            expect(persistence.snapshot.session).toBeNull();
            expect(api.logoutCalls).toStrictEqual([tokens('b', { refreshToken: null })]);

            await second.catch(() => undefined);

            expect(state).toStrictEqual(createInitialSessionState());
            expect(api.refreshCalls).toStrictEqual([]);
        },
    );

    it('discards a pending answer to an overtaken sign-in, leaving the held session alone', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a', { refreshToken: null }));
        const response = deferred<LoginResult>();
        api.logins.push(response.promise, new HttpError(422, 'Invalid'));

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        response.resolve({ kind: 'interactionRequired', pending: PENDING });

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(second).rejects.toThrow('Invalid');
        expect(state).toStrictEqual({ ...tokens('a', { refreshToken: null }), user: ALICE });
        expect(persistence.operations).toStrictEqual([]);
        expect(api.logoutCalls).toStrictEqual([]);
    });

    it('signs the state out when signing an overtaken cookie sign-in out throws', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a', { refreshToken: null }));
        const response = deferred<LoginResult>();
        api.logins.push(response.promise, new HttpError(422, 'Invalid'));
        api.logout = (): Promise<void> => {
            throw new Error('offline');
        };

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        response.resolve({ kind: 'authenticated', tokens: tokens('b', { refreshToken: null }) });

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(second).rejects.toThrow('Invalid');
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('still reports an overtaken cookie sign-in as superseded when the store cannot be cleared', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a', { refreshToken: null }));
        const response = deferred<LoginResult>();
        api.logins.push(response.promise, new HttpError(422, 'Invalid'));

        const first = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        const second = loginWithCredentials(state, context, CREDENTIALS);

        persistence.clearFailure = new Error('unavailable');
        response.resolve({ kind: 'authenticated', tokens: tokens('b', { refreshToken: null }) });

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(second).rejects.toThrow('Invalid');
        expect(state).toStrictEqual(createInitialSessionState());
        expect(persistence.snapshot).toStrictEqual({
            revision: 1,
            session: { lineage: HELD, tokens: tokens('a', { refreshToken: null }) },
        });
    });

    it('sends only the later of two sign-ins started together', async () => {
        const { state, api, context } = fixture();
        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);

        const first = loginWithCredentials(state, context, CREDENTIALS);
        const second = loginWithCredentials(state, context, CREDENTIALS);

        await expect(first).resolves.toStrictEqual({ kind: 'superseded' });
        await expect(second).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(api.calls).toStrictEqual(['login', 'currentUser']);
    });

    it('makes no refresh once the sign-out has started', async () => {
        const { state, api, context } = await signedIn(tokens('a'));

        const logout = logoutSession(state, context);

        await expect(refreshSession(state, context)).resolves.toStrictEqual({ kind: 'superseded' });
        await logout;

        expect(api.calls).toStrictEqual(['logout']);
    });
});

describe('clearSession', () => {
    it('clears the state before persistence settles', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));

        const clear = clearSession(state, context);

        expect(state).toStrictEqual(createInitialSessionState());

        await clear;

        expect(persistence.snapshot).toStrictEqual({ revision: 2, session: null });
    });

    it('propagates a persistence failure', async () => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        persistence.clearFailure = new Error('unavailable');

        await expect(clearSession(state, context)).rejects.toThrow('unavailable');
    });

    it('stops clearing over another context once a sign-in lands', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const gate = deferred<undefined>();
        api.logins.push({ kind: 'authenticated', tokens: tokens('b') });
        api.users.push(BOB);
        persistence.clearGate = gate.promise;

        const clear = clearSession(state, context);
        const login = loginWithCredentials(state, context, CREDENTIALS);

        await flush();
        persistence.write(tokens('elsewhere'));
        gate.resolve(undefined);
        await clear;

        await expect(login).resolves.toStrictEqual({ kind: 'authenticated' });
        expect(persistence.operations).toStrictEqual(['clear@1', 'save@1:access-b', 'save@2:access-b']);
    });
});

describe('rehydrateSessionUser', () => {
    it('does nothing when signed out', async () => {
        const { state, api, context } = fixture();

        await rehydrateSessionUser(state, context);

        expect(api.calls).toStrictEqual([]);
    });

    it('does nothing when the user is already loaded', async () => {
        const { state, api, context } = await signedIn(tokens('a'));

        await rehydrateSessionUser(state, context);

        expect(api.calls).toStrictEqual([]);
    });

    it('loads the user', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        state.user = null;
        api.users.push(BOB);

        await rehydrateSessionUser(state, context);

        expect(state.user).toStrictEqual(BOB);
    });

    it('shares one request between concurrent callers, then allows another', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        state.user = null;
        api.users.push(new Error('failed'));

        await Promise.all([rehydrateSessionUser(state, context), rehydrateSessionUser(state, context)]);

        expect(api.calls).toStrictEqual(['currentUser']);
        expect(state.user).toBeNull();

        api.users.push(ALICE);
        await rehydrateSessionUser(state, context);

        expect(api.calls).toStrictEqual(['currentUser', 'currentUser']);
        expect(state.user).toStrictEqual(ALICE);
    });

    it('discards a user that arrives after the session was cleared', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        const user = deferred<SessionUser>();
        state.user = null;
        api.users.push(user.promise);

        const rehydrate = rehydrateSessionUser(state, context);

        await clearSession(state, context);
        user.resolve(ALICE);
        await rehydrate;

        expect(state.user).toBeNull();
    });

    it('gives a replacing session its own request, which the earlier one leaves in place', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const first = deferred<SessionUser>();
        const second = deferred<SessionUser>();
        state.user = null;
        api.users.push(first.promise, second.promise);

        const earlier = rehydrateSessionUser(state, context);

        persistence.write(tokens('b'));
        await hydrateSession(state, context);
        const later = rehydrateSessionUser(state, context);

        first.resolve(ALICE);
        await earlier;
        const joined = rehydrateSessionUser(state, context);

        second.resolve(BOB);
        await Promise.all([later, joined]);

        expect(api.calls).toStrictEqual(['currentUser', 'currentUser']);
        expect(state).toStrictEqual({ ...tokens('b'), user: BOB });
    });

    it('keeps the request in flight across a rotation adopted from another context', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const user = deferred<SessionUser>();
        state.user = null;
        api.users.push(user.promise);

        const earlier = rehydrateSessionUser(state, context);

        persistence.write(tokens('b'), HELD);
        await hydrateSession(state, context);
        const joined = rehydrateSessionUser(state, context);

        user.resolve(ALICE);
        await Promise.all([earlier, joined]);

        expect(api.calls).toStrictEqual(['currentUser']);
        expect(state).toStrictEqual({ ...tokens('b'), user: ALICE });
    });
});

describe('sessionIdentity', () => {
    it('is null while the state holds no session', () => {
        const { state } = fixture();

        expect(sessionIdentity(state)).toBeNull();
    });

    it('stays the same across rotations, persisted or not', async () => {
        const { state, api, persistence, context } = await signedIn(tokens('a'));
        const identity = sessionIdentity(state);
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('b') });
        api.refreshes.push({ kind: 'refreshed', tokens: tokens('c') });

        await refreshSession(state, context);
        persistence.saveFailure = new Error('quota');
        await refreshSession(state, context);

        expect(identity).not.toBeNull();
        expect(sessionIdentity(state)).toBe(identity);
    });

    it('changes with every sign-in', async () => {
        const { state, api, context } = await signedIn(tokens('a'));
        const identity = sessionIdentity(state);
        api.logins.push({ kind: 'authenticated', tokens: tokens('a') });
        api.users.push(ALICE);

        await loginWithCredentials(state, context, CREDENTIALS);

        expect(sessionIdentity(state)).not.toBeNull();
        expect(sessionIdentity(state)).not.toBe(identity);
    });

    it.each([
        ['changes when another sign-in is adopted', OTHER, false],
        ['stays the same when a rotation is adopted', HELD, true],
    ])('%s from another context', async (_label, lineage, same) => {
        const { state, persistence, context } = await signedIn(tokens('a'));
        const identity = sessionIdentity(state);
        persistence.write(tokens('a'), lineage);

        await hydrateSession(state, context);

        expect(sessionIdentity(state)).not.toBeNull();
        expect(sessionIdentity(state) === identity).toBe(same);
    });

    it.each([
        ['clear', clearSession],
        ['sign-out', logoutSession],
    ])('is null as soon as a %s starts', async (_label, transition) => {
        const { state, context } = await signedIn(tokens('a'));

        const settled = transition(state, context);

        expect(sessionIdentity(state)).toBeNull();

        await settled;
    });
});

describe('type contract', () => {
    it('refuses a context whose gateway returns a narrower user than the state holds', () => {
        const state = createInitialSessionState<AdminUser>();
        const { context } = fixture();

        /** Never run: only type-checked. */
        const transitions = (): unknown => [
            // @ts-expect-error the context's users lack the state's role
            hydrateSession(state, context),
            // @ts-expect-error the context's users lack the state's role
            loginWithCredentials(state, context, CREDENTIALS),
            // @ts-expect-error the context's users lack the state's role
            refreshSession(state, context),
            // @ts-expect-error the context's users lack the state's role
            logoutSession(state, context),
            // @ts-expect-error the context's users lack the state's role
            clearSession(state, context),
            // @ts-expect-error the context's users lack the state's role
            rehydrateSessionUser(state, context),
            // @ts-expect-error the context's users lack the state's role
            replaceAccessToken(state, context, stepUp(fixture().state)),
        ];

        expect(transitions).toBeTypeOf('function');
    });

    it('accepts a context whose gateway returns the state user type', () => {
        const state = createInitialSessionState<AdminUser>();
        const context: SessionCoreContext<AdminUser> = {
            ...fixture().context,
            api: {} as SessionApi<AdminUser>,
        };

        /** Never run: only type-checked. */
        const transitions = (): unknown => [
            hydrateSession(state, context),
            loginWithCredentials(state, context, CREDENTIALS),
            refreshSession(state, context),
            replaceAccessToken(state, context, stepUp(fixture().state)),
        ];

        expect(transitions).toBeTypeOf('function');
    });

    it("infers a detailed gateway's pending details", () => {
        const state = createInitialSessionState();
        const context = contextOver(new FakeSessionApi<PasswordCredentials, ChallengePending>(), new FakePersistence());

        /** Never run: only type-checked. */
        const login = () => loginWithCredentials(state, context, CREDENTIALS);

        /** Never run: only type-checked. */
        const refresh = () => refreshSession(state, context);

        expectTypeOf(login).returns.resolves.toEqualTypeOf<LoginOutcome<ChallengePending>>();
        expectTypeOf(refresh).returns.resolves.toEqualTypeOf<RefreshOutcome<ChallengePending>>();
    });

    it('infers the pending details of a gateway given no type', () => {
        const api = {
            login: () =>
                Promise.resolve({
                    kind: 'interactionRequired' as const,
                    pending: { credential: 'challenge', requires: ['mfa'], factors: ['totp'] },
                }),
            refresh: () => Promise.resolve({ kind: 'rejected' as const, error: null }),
            logout: () => Promise.resolve(),
            currentUser: () => Promise.resolve(ALICE),
        };
        const context = { ...fixture().context, api };

        /** Never run: only type-checked. */
        const login = () => loginWithCredentials(createInitialSessionState(), context, CREDENTIALS);

        expectTypeOf(login)
            .returns.resolves.extract<Record<'kind', 'interactionRequired'>>()
            .toHaveProperty('pending')
            .toHaveProperty('factors')
            .toEqualTypeOf<string[]>();
    });

    it('keeps the base pending session by default and under explicit user and credential types', () => {
        const state = createInitialSessionState();
        const { context } = fixture();
        const detailed = contextOver(
            new FakeSessionApi<PasswordCredentials, ChallengePending>(),
            new FakePersistence(),
        );

        /** Never run: only type-checked. */
        const login = () => loginWithCredentials(state, context, CREDENTIALS);

        /** Never run: only type-checked. */
        const refresh = () => refreshSession(state, context);

        /** Never run: only type-checked. */
        const explicitLogin = () =>
            loginWithCredentials<SessionUser, PasswordCredentials>(state, detailed, CREDENTIALS);

        /** Never run: only type-checked. */
        const explicitRefresh = () => refreshSession<SessionUser, PasswordCredentials>(state, detailed);

        expectTypeOf(login).returns.resolves.toEqualTypeOf<LoginOutcome<PendingAuthentication>>();
        expectTypeOf(refresh).returns.resolves.toEqualTypeOf<RefreshOutcome<PendingAuthentication>>();
        expectTypeOf(explicitLogin).returns.resolves.toEqualTypeOf<LoginOutcome>();
        expectTypeOf(explicitRefresh).returns.resolves.toEqualTypeOf<RefreshOutcome>();
    });

    it('accepts a detailed gateway wherever the base is expected, never the reverse', () => {
        const state = createInitialSessionState();
        const context = contextOver(new FakeSessionApi<PasswordCredentials, ChallengePending>(), new FakePersistence());

        /** Never run: only type-checked. */
        const transitions = (): unknown => [
            hydrateSession(state, context),
            logoutSession(state, context),
            clearSession(state, context),
            rehydrateSessionUser(state, context),
        ];

        expectTypeOf<SessionApi<SessionUser, PasswordCredentials, ChallengePending>>().toExtend<SessionApi>();
        expectTypeOf<
            SessionCoreContext<SessionUser, PasswordCredentials, ChallengePending>
        >().toExtend<SessionCoreContext>();
        expectTypeOf<SessionApi>().not.toExtend<SessionApi<SessionUser, PasswordCredentials, ChallengePending>>();
        expect(transitions).toBeTypeOf('function');
    });

    it('refuses pending details that do not extend the base pending session', () => {
        // @ts-expect-error a pending session carries its credential and what it still requires
        expectTypeOf<SessionApi<SessionUser, PasswordCredentials, Record<'factors', readonly string[]>>>().toBeObject();
    });

    it("infers a detailed gateway's completed sign-in details alongside its pending details", () => {
        const state = createInitialSessionState();
        const context = contextOver(
            new FakeSessionApi<PasswordCredentials, ChallengePending, RecoveryDetails>(),
            new FakePersistence(),
        );

        /** Never run: only type-checked. */
        const login = () =>
            loginWithCredentials(state, context, CREDENTIALS, {
                onDetails: details => {
                    expectTypeOf(details).toEqualTypeOf<RecoveryDetails>();
                },
            });

        expectTypeOf(login).returns.resolves.toEqualTypeOf<LoginOutcome<ChallengePending>>();
    });

    it('infers the completed sign-in details of a gateway given no type', () => {
        const api = {
            login: () =>
                Promise.resolve({
                    kind: 'authenticated' as const,
                    tokens: tokens('a'),
                    details: { recoveryCodes: ['a'] },
                }),
            refresh: () => Promise.resolve({ kind: 'rejected' as const, error: null }),
            logout: () => Promise.resolve(),
            currentUser: () => Promise.resolve(ALICE),
        };
        const context = { ...fixture().context, api };

        /** Never run: only type-checked. */
        const login = () =>
            loginWithCredentials(createInitialSessionState(), context, CREDENTIALS, {
                onDetails: details => {
                    expectTypeOf(details).toHaveProperty('recoveryCodes').toEqualTypeOf<string[]>();
                },
            });

        expectTypeOf(login).returns.resolves.toEqualTypeOf<LoginOutcome>();
    });

    it('hands unknown details to a context given no details type, refusing a narrower callback', () => {
        const state = createInitialSessionState();
        const { context } = fixture();

        /** Never run: only type-checked. */
        const logins = (): unknown => [
            loginWithCredentials(state, context, CREDENTIALS, {
                onDetails: details => {
                    expectTypeOf(details).toBeUnknown();
                },
            }),
            loginWithCredentials(state, context, CREDENTIALS, {
                // @ts-expect-error only the gateway sets the details type, here unknown
                onDetails: (details: RecoveryDetails) => details,
            }),
        ];

        expect(logins).toBeTypeOf('function');
    });

    it('accepts a gateway with completed sign-in details wherever the base is expected, never the reverse', () => {
        const state = createInitialSessionState();
        const context = contextOver(
            new FakeSessionApi<PasswordCredentials, PendingAuthentication, RecoveryDetails>(),
            new FakePersistence(),
        );

        /** Never run: only type-checked. */
        const transitions = (): unknown => [
            hydrateSession(state, context),
            refreshSession(state, context),
            replaceAccessToken(state, context, stepUp(state)),
            logoutSession(state, context),
            clearSession(state, context),
            rehydrateSessionUser(state, context),
            loginWithCredentials<SessionUser, PasswordCredentials, PendingAuthentication>(state, context, CREDENTIALS, {
                onDetails: details => {
                    expectTypeOf(details).toBeUnknown();
                },
            }),
        ];

        expectTypeOf<
            SessionApi<SessionUser, PasswordCredentials, PendingAuthentication, RecoveryDetails>
        >().toExtend<SessionApi>();
        expectTypeOf<
            SessionCoreContext<SessionUser, PasswordCredentials, PendingAuthentication, RecoveryDetails>
        >().toExtend<SessionCoreContext>();
        expectTypeOf<SessionApi>().not.toExtend<
            SessionApi<SessionUser, PasswordCredentials, PendingAuthentication, RecoveryDetails>
        >();
        expect(transitions).toBeTypeOf('function');
    });
});
