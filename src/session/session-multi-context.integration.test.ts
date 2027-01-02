/**
 * Integration tests for contexts sharing one persisted session against an
 * authentication server that rotates, revokes replays and signs out by cookie.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it } from 'vitest';

import { HttpError } from '../http/http-error';
import { MemoryStorage } from '../storage/memory-storage';
import { InProcessSessionLock } from './in-process-session-lock';
import { KeyValueSessionPersistence } from './key-value-session-persistence';
import type { PasswordCredentials } from './session-api';
import type { SessionCoreContext } from './session-core';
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
    switchSession,
} from './session-core';
import type { SessionLock } from './session-lock';
import type { PendingAuthentication, RefreshOutcome, RefreshResult } from './session-outcomes';
import type { SessionState } from './session-state';
import type { SessionUser } from './session-user';
import type { FakeAuthOperation, FakeAuthServerOptions, FakeRevocationReason } from './test-support/fake-auth-server';
import { FakeAuthServer } from './test-support/fake-auth-server';

const ALICE: PasswordCredentials = { email: 'alice@example.com', password: 'secret' };
const BOB: PasswordCredentials = { email: 'bob@example.com', password: 'secret' };

/** A context that switches to the destination the fake names. */
type SwitchingContext = SessionCoreContext<SessionUser, PasswordCredentials, PendingAuthentication, unknown, string>;

/**
 * A storage whose next reads or writes can be made to fail.
 */
class FlakyStorage extends MemoryStorage {
    /** How many of the next writes fail. */
    failures = 0;

    /** How many of the next reads fail. */
    readFailures = 0;

    /**
     * Read the value, unless this read is set to fail.
     */
    override get(key: string): string | null {
        if (this.readFailures > 0) {
            this.readFailures -= 1;

            throw new Error('unreadable');
        }

        return super.get(key);
    }

    /**
     * Store the value, unless this write is set to fail.
     */
    override set(key: string, value: string): void {
        if (this.failures > 0) {
            this.failures -= 1;

            throw new Error('quota');
        }

        super.set(key, value);
    }
}

/**
 * A lock whose next task can be held back.
 */
class HoldableLock implements SessionLock {
    /** The gate the next task waits on, or null. */
    gate: Promise<void> | null = null;

    /** The lock the tasks run under. */
    readonly #inner = new InProcessSessionLock();

    /**
     * Run the task once the gate, if any, has opened.
     */
    run<T>(task: () => Promise<T>): Promise<T> {
        const gate = this.gate;

        this.gate = null;

        return this.#inner.run(async () => {
            await gate;

            return task();
        });
    }
}

/** One context: its state, its context and a way to hold its next request. */
interface Tab {
    /** The context's session state. */
    readonly state: SessionState;

    /** The context the transitions run with. */
    readonly context: SwitchingContext;

    /**
     * Hold the context's next request of the given kind until released.
     *
     * @returns the release
     */
    hold(operation: FakeAuthOperation): () => void;

    /**
     * Hold the answer to the context's next refresh, once the server has served
     * it, until released.
     *
     * @returns the release
     */
    holdAnswer(): () => void;
}

/** Contexts sharing one store, one exchange lock and one server. */
interface World {
    /** The server. */
    readonly server: FakeAuthServer;

    /** The shared storage. */
    readonly storage: FlakyStorage;

    /** The persistence lock every context shares. */
    readonly persistenceLock: HoldableLock;

    /** Move the clock on. */
    readonly advance: (ms: number) => void;

    /** Open a context. */
    readonly tab: () => Tab;
}

/**
 * Build contexts over one store and one server.
 */
function world(options: Omit<FakeAuthServerOptions, 'now'> = {}): World {
    let now = 1_000_000;
    let lineages = 0;
    const server = new FakeAuthServer({ now: () => now, ...options });
    const storage = new FlakyStorage();
    const persistenceLock = new HoldableLock();
    const exchangeLock = new InProcessSessionLock();

    return {
        server,
        storage,
        persistenceLock,
        advance: ms => {
            now += ms;
        },
        tab: () => {
            const state = createInitialSessionState();
            const held = new Map<FakeAuthOperation, Promise<void>>();
            let answer: Promise<void> | null = null;
            const api = server.api({
                accessToken: () => state.accessToken,
                before: async operation => {
                    const gate = held.get(operation);

                    held.delete(operation);
                    await gate;
                },
            });

            return {
                state,
                context: {
                    api: {
                        ...api,
                        refresh: async refreshToken => {
                            const result = await api.refresh(refreshToken);
                            const gate = answer;

                            answer = null;
                            await gate;

                            return result;
                        },
                    },
                    persistence: new KeyValueSessionPersistence(storage, { lock: persistenceLock }),
                    device: () => ({ uuid: 'device', os: 'macOS' }),
                    createLineage: () => {
                        lineages += 1;

                        return `lineage-${String(lineages)}`;
                    },
                    exchangeLock,
                },
                hold: operation => {
                    let release!: () => void;

                    held.set(
                        operation,
                        new Promise<void>(resolve => {
                            release = resolve;
                        }),
                    );

                    return () => {
                        release();
                    };
                },
                holdAnswer: () => {
                    let release!: () => void;

                    answer = new Promise<void>(resolve => {
                        release = resolve;
                    });

                    return () => {
                        release();
                    };
                },
            };
        },
    };
}

/** A sign-out queued behind another context's sign-in, whose request is held. */
interface Queued {
    /** The contexts' world. */
    readonly built: World;

    /** The context signing out. */
    readonly a: Tab;

    /** The context signing in. */
    readonly b: Tab;

    /** The sign-in, settling with its outcome or failure. */
    readonly login: Promise<unknown>;

    /** The sign-out. */
    readonly logout: Promise<void>;

    /** Release the sign-in request. */
    readonly release: () => void;
}

/** A refresh raced by another context persisting a pair it could not. */
interface Race {
    /** What the refresh reported. */
    readonly outcome: RefreshOutcome;

    /** Every answer the server gave it. */
    readonly answers: RefreshResult[];
}

/**
 * Sign one context in and bring a second in line with it, both with their user
 * loaded.
 */
async function twoSignedIn(built: World): Promise<readonly [Tab, Tab]> {
    const a = built.tab();
    const b = built.tab();

    await loginWithCredentials(a.state, a.context, ALICE);
    await hydrateSession(b.state, b.context);
    await rehydrateSessionUser(b.state, b.context);

    return [a, b];
}

/**
 * Count the requests of one kind the server served.
 */
function served(server: FakeAuthServer, operation: FakeAuthOperation): number {
    return server.requests.filter(request => request.operation === operation).length;
}

/**
 * Name the session each sign-out request's bearer token was issued for.
 */
function signedOut(server: FakeAuthServer): Array<string | null> {
    return server.requests
        .filter(request => request.operation === 'logout')
        .map(request => server.issuerOf(request.bearer)?.id ?? null);
}

/**
 * Read the tokens a context holds.
 */
function tokensOf(state: SessionState): Record<string, unknown> {
    return {
        accessToken: state.accessToken,
        refreshToken: state.refreshToken,
        expiresAtEpochMs: state.expiresAtEpochMs,
    };
}

/**
 * Let every queued callback run.
 */
async function flush(): Promise<void> {
    for (let turn = 0; turn < 3; turn += 1) {
        await new Promise<void>(resolve => {
            setTimeout(resolve, 0);
        });
    }
}

describe('contexts sharing a persisted session', () => {
    it.each([
        ['inside the grace window, after one rotation', 10_000, 1],
        ['after the grace window, after one rotation', 31_000, 1],
        ['after two rotations', 31_000, 2],
    ])('take a rotation they missed instead of replaying the spent token %s', async (_label, wait, rotations) => {
        const built = world();
        const [a, b] = await twoSignedIn(built);
        const identity = sessionIdentity(b.state);

        for (let rotation = 0; rotation < rotations; rotation += 1) {
            await expect(refreshSession(a.state, a.context)).resolves.toStrictEqual({ kind: 'refreshed' });
        }

        built.advance(wait);

        await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
        expect(served(built.server, 'refresh')).toBe(rotations);
        expect(built.server.session('s1')?.revoked).toBeNull();
        expect(b.state).toStrictEqual(a.state);
        expect(b.state.user).toStrictEqual(a.state.user);
        expect(sessionIdentity(b.state)).toBe(identity);
    });

    it.each([
        ['with the default grace window', {}],
        ['with no grace window', { graceMs: 0 }],
    ])('make one request for concurrent refreshes, both keeping the session, %s', async (_label, options) => {
        const built = world(options);
        const [a, b] = await twoSignedIn(built);

        const results = await Promise.all([refreshSession(a.state, a.context), refreshSession(b.state, b.context)]);

        expect(results).toStrictEqual([{ kind: 'refreshed' }, { kind: 'refreshed' }]);
        expect(served(built.server, 'refresh')).toBe(1);
        expect(built.server.session('s1')?.revoked).toBeNull();
        expect(b.state).toStrictEqual(a.state);
        expect(JSON.parse(built.storage.get('auth.session') ?? 'null')).toMatchObject({ revision: 2 });
    });

    it('leave the newer cookie when one signs in while another signs out', async () => {
        const built = world({ transport: 'cookie' });
        const [a, b] = await twoSignedIn(built);
        const release = a.hold('logout');

        const logout = logoutSession(a.state, a.context);

        await flush();
        const login = loginWithCredentials(b.state, b.context, BOB);

        await flush();
        release();
        await Promise.all([logout, login]);

        expect(built.server.cookie).toBe('refresh-s4-5');
        expect(built.server.sessions().map(session => session.revoked)).toStrictEqual(['signed_out', null]);
        await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
    });

    describe('when a sign-out queues behind another context sign-in in cookie transport', () => {
        /**
         * Sign A in, start B signing in as Bob with its request held, then sign
         * A out, its bearer token valid or expired.
         */
        async function queued(expired: boolean): Promise<Queued> {
            const built = world({ transport: 'cookie', accessTtlMs: 60_000 });
            const a = built.tab();
            const b = built.tab();

            await loginWithCredentials(a.state, a.context, ALICE);

            if (expired) {
                built.advance(60_000);
            }

            const release = b.hold('login');
            const login = loginWithCredentials(b.state, b.context, BOB).catch((error: unknown) => error);

            await flush();
            const logout = logoutSession(a.state, a.context);

            await flush();

            return { built, a, b, login, logout, release };
        }

        it.each([
            ['valid', false],
            ['expired', true],
        ])('makes no request once the sign-in persisted, the bearer token %s', async (_label, expired) => {
            const { built, b, login, logout, release } = await queued(expired);

            release();
            await Promise.all([login, logout]);

            expect(served(built.server, 'logout')).toBe(0);
            expect(built.server.cookie).toBe('refresh-s4-5');
            expect(built.server.session('s4')?.revoked).toBeNull();
            await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
        });

        it.each([
            ['valid', false],
            ['expired', true],
        ])(
            'makes no request once the sign-in rolled back and signed out its unpersisted session, the bearer token %s',
            async (_label, expired) => {
                const { built, b, login, logout, release } = await queued(expired);
                built.storage.failures = 1;

                release();

                await expect(login).resolves.toHaveProperty('message', 'quota');
                await logout;
                expect(b.state.accessToken).toBeNull();
                expect(signedOut(built.server)).toStrictEqual(['s4']);
                expect(built.server.cookie).toBeNull();
                expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([null, 'signed_out']);
            },
        );

        it.each([
            ['valid, signs A out', false, ['signed_out', 'signed_out']],
            ['expired, finding no cookie left to sign out', true, [null, 'signed_out']],
        ])(
            'proceeds once the sign-in signed out a session it could neither save nor roll back; the bearer token %s',
            async (_label, expired, revoked) => {
                const { built, b, login, logout, release } = await queued(expired);
                built.storage.failures = 2;

                release();

                await expect(login).resolves.toHaveProperty('message', 'quota');
                await logout;
                expect(b.state.accessToken).toBeNull();
                expect(signedOut(built.server)).toStrictEqual(['s4', 's1']);
                expect(built.server.cookie).toBeNull();
                expect(built.server.sessions().map(session => session.revoked)).toStrictEqual(revoked);
            },
        );

        it.each([
            ['valid', false],
            ['expired', true],
        ])(
            'leaves a newer sign-in alone when an overtaken one rolls back its unpersisted session, the bearer token %s',
            async (_label, expired) => {
                const { built, b, login, logout, release } = await queued(expired);
                let open!: () => void;
                built.persistenceLock.gate = new Promise<void>(resolve => {
                    open = resolve;
                });

                release();
                await flush();
                const newer = loginWithCredentials(b.state, b.context, BOB);

                built.storage.readFailures = 1;
                open();

                await expect(login).resolves.toHaveProperty('message', 'unreadable');
                await logout;
                await expect(newer).resolves.toStrictEqual({ kind: 'authenticated' });
                expect(signedOut(built.server)).toStrictEqual(['s4']);
                expect(built.server.session('s4')?.revoked).toBe('signed_out');
                expect(built.server.sessionOf(b.state.accessToken)?.revoked).toBeNull();
                await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
            },
        );
    });

    it.each([
        ['body', {}],
        ['cookie', { transport: 'cookie' as const }],
    ])('supersede the held session when signing in again, in %s transport', async (_label, options) => {
        const built = world(options);
        const [a, b] = await twoSignedIn(built);

        await loginWithCredentials(a.state, a.context, ALICE);
        await hydrateSession(b.state, b.context);

        expect(built.server.sessions().map(session => session.revoked)).toStrictEqual(['superseded', null]);
        expect(b.state).toStrictEqual({ ...a.state, user: null });
        await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
    });

    it.each([
        ['is refused', { ...ALICE, password: 'wrong' }, false],
        ['is still in flight', ALICE, true],
    ])(
        'never pair the cookie of an overtaken sign-in with the held session, while the newer sign-in %s',
        async (_label, credentials, holdNewer) => {
            const built = world({ transport: 'cookie' });
            const [a, b] = await twoSignedIn(built);
            const release = a.hold('login');

            const overtaken = loginWithCredentials(a.state, a.context, BOB);

            await flush();
            const releaseNewer = holdNewer ? a.hold('login') : (): void => undefined;
            const newer = loginWithCredentials(a.state, a.context, credentials).catch((error: unknown) => error);

            release();

            await expect(overtaken).resolves.toStrictEqual({ kind: 'superseded' });
            expect(built.server.cookie).toBeNull();
            expect(built.server.session('s4')?.revoked).toBe('signed_out');
            expect(a.state).toStrictEqual(createInitialSessionState());
            expect(JSON.parse(built.storage.get('auth.session') ?? 'null')).toMatchObject({ session: null });

            releaseNewer();
            await newer;

            await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'superseded' });
            expect(b.state).toStrictEqual({ ...a.state, user: null });
            expect(served(built.server, 'refresh')).toBe(0);

            for (const { state } of [a, b]) {
                expect(state.user === null || built.server.issuerOf(state.accessToken)?.owner === state.user.id).toBe(
                    true,
                );
            }
        },
    );

    it('never pair the cookie of a sign-in that could be neither saved nor rolled back with the stored session', async () => {
        const built = world({ transport: 'cookie' });
        const [a, b] = await twoSignedIn(built);
        built.storage.failures = 2;

        await expect(loginWithCredentials(a.state, a.context, BOB)).rejects.toThrow('quota');

        expect(built.server.cookie).toBeNull();
        expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([null, 'signed_out']);
        await expect(refreshSession(b.state, b.context)).resolves.toHaveProperty('kind', 'rejected');
        expect(b.state).toStrictEqual(createInitialSessionState());
        expect(JSON.parse(built.storage.get('auth.session') ?? 'null')).toMatchObject({ session: null });
    });

    it('lose the session, told the cookie was missing, when the browser blocks the refresh cookie', async () => {
        const built = world({ transport: 'cookie', cookiesBlocked: true });
        const a = built.tab();

        await expect(loginWithCredentials(a.state, a.context, ALICE)).resolves.toStrictEqual({ kind: 'authenticated' });
        await expect(refreshSession(a.state, a.context)).resolves.toStrictEqual({
            kind: 'rejected',
            error: expect.any(HttpError),
            reason: 'missingCookie',
        });
        expect(a.state).toStrictEqual(createInitialSessionState());
        expect(JSON.parse(built.storage.get('auth.session') ?? 'null')).toMatchObject({ session: null });
    });

    describe('when one switches to another account', () => {
        it.each([
            ['body', {}],
            ['cookie', { transport: 'cookie' as const }],
        ])('move every context to it, each loading its user again, in %s transport', async (_label, options) => {
            const built = world(options);
            const [a, b] = await twoSignedIn(built);
            const identity = sessionIdentity(b.state);

            await expect(switchSession(a.state, a.context, 'north')).resolves.toStrictEqual({ kind: 'switched' });
            expect(a.state.user?.id).toBe('north');

            await hydrateSession(b.state, b.context);

            expect(b.state).toStrictEqual({ ...a.state, user: null });
            expect(sessionIdentity(b.state)).not.toBe(identity);

            await rehydrateSessionUser(b.state, b.context);

            expect(b.state.user?.id).toBe('north');
            await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
            expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([null]);
            expect(served(built.server, 'switch')).toBe(1);
        });

        it('let another context switch on only once it holds the switched session, every user its token principal', async () => {
            const built = world();
            const [a, b] = await twoSignedIn(built);

            await expect(switchSession(a.state, a.context, 'north')).resolves.toStrictEqual({ kind: 'switched' });
            await expect(switchSession(b.state, b.context, 'south')).resolves.toStrictEqual({ kind: 'superseded' });
            expect(served(built.server, 'switch')).toBe(1);

            await expect(switchSession(b.state, b.context, 'south')).resolves.toStrictEqual({ kind: 'switched' });
            await hydrateSession(a.state, a.context);
            await rehydrateSessionUser(a.state, a.context);

            expect(served(built.server, 'switch')).toBe(2);
            expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([null]);

            for (const { state } of [a, b]) {
                expect(state.user?.id).toBe('south');
                expect(built.server.principalOf(state.accessToken)).toBe('south');
            }
        });

        it('supersede a refresh another context queued behind the switch, which sends nothing', async () => {
            const built = world();
            const [a, b] = await twoSignedIn(built);
            const release = a.hold('switch');

            const switching = switchSession(a.state, a.context, 'north');

            await flush();
            const refresh = refreshSession(b.state, b.context);

            release();

            await expect(switching).resolves.toStrictEqual({ kind: 'switched' });
            await expect(refresh).resolves.toStrictEqual({ kind: 'superseded' });
            expect(served(built.server, 'refresh')).toBe(0);

            await rehydrateSessionUser(b.state, b.context);

            expect(b.state.user?.id).toBe('north');
        });

        it.each([
            ['body', {}],
            ['cookie', { transport: 'cookie' as const }],
        ])(
            'clear every context without a sign-out when the destination needs a further step, in %s transport',
            async (_label, options) => {
                const built = world({ ...options, destinations: { south: 'pending' } });
                const [a, b] = await twoSignedIn(built);

                await expect(switchSession(a.state, a.context, 'south')).resolves.toStrictEqual({
                    kind: 'interactionRequired',
                    pending: { credential: 'pending-s1', requires: ['mfa'] },
                });
                await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'superseded' });

                for (const { state } of [a, b]) {
                    expect(state).toStrictEqual(createInitialSessionState());
                }

                expect(served(built.server, 'logout')).toBe(0);
                expect(served(built.server, 'refresh')).toBe(0);
                expect(built.server.session('s1')?.revoked).toBe('pending');
            },
        );

        it("clear every context when the answer is lost, so none holds the destination's tokens under the earlier user", async () => {
            const built = world({ destinations: { south: 'lost' } });
            const [a, b] = await twoSignedIn(built);
            const spent = b.state.refreshToken;

            await expect(switchSession(a.state, a.context, 'south')).resolves.toStrictEqual({
                kind: 'unconfirmed',
                error: new HttpError(502, 'Bad Gateway.'),
            });
            await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'superseded' });

            for (const { state } of [a, b]) {
                expect(state).toStrictEqual(createInitialSessionState());
            }

            expect(served(built.server, 'logout')).toBe(0);
            expect(served(built.server, 'refresh')).toBe(0);

            const retried = await built.server.api({ accessToken: () => null }).refresh(spent);

            expect(retried.kind === 'refreshed' && built.server.principalOf(retried.tokens.accessToken)).toBe('south');
        });

        it('clear every context when the answer is lost in cookie transport, signing out the cookie it set', async () => {
            const built = world({ transport: 'cookie', destinations: { south: 'lost' } });
            const [a, b] = await twoSignedIn(built);

            await expect(switchSession(a.state, a.context, 'south')).resolves.toStrictEqual({
                kind: 'unconfirmed',
                error: new HttpError(502, 'Bad Gateway.'),
            });
            await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'superseded' });

            for (const { state } of [a, b]) {
                expect(state).toStrictEqual(createInitialSessionState());
            }

            expect(served(built.server, 'logout')).toBe(1);
            expect(served(built.server, 'refresh')).toBe(0);
            expect(built.server.session('s1')?.revoked).toBe('signed_out');
            await expect(built.server.api({ accessToken: () => null }).refresh(null)).resolves.toMatchObject({
                kind: 'rejected',
                reason: 'missingCookie',
            });
        });

        it.each([
            ['live', 0],
            ['expired', 61_000],
        ])(
            'keep another context off the destination when a lost cookie switch cannot clear the store, its bearer %s',
            async (_label, wait) => {
                const built = world({ transport: 'cookie', accessTtlMs: 60_000, destinations: { south: 'lost' } });
                const [a, b] = await twoSignedIn(built);

                built.advance(wait);
                built.storage.failures = 1;

                await expect(switchSession(a.state, a.context, 'south')).resolves.toStrictEqual({
                    kind: 'failed',
                    error: new Error('quota'),
                });
                await expect(refreshSession(b.state, b.context)).resolves.toMatchObject({
                    kind: 'rejected',
                    reason: 'missingCookie',
                });

                for (const { state } of [a, b]) {
                    expect(state).toStrictEqual(createInitialSessionState());
                }

                expect(built.server.session('s1')?.revoked).toBe('signed_out');
                expect(served(built.server, 'logout')).toBe(1);
            },
        );

        it('keep every context and its user when the destination is refused', async () => {
            const built = world({ destinations: { south: 'refused' } });
            const [a, b] = await twoSignedIn(built);
            const held = { ...a.state };

            await expect(switchSession(a.state, a.context, 'south')).resolves.toMatchObject({
                kind: 'destinationRefused',
            });
            await hydrateSession(b.state, b.context);

            expect(a.state).toStrictEqual(held);
            expect(b.state).toStrictEqual(held);
            expect(a.state.user?.id).toBe(ALICE.email);
        });

        it.each<[string, Omit<FakeAuthServerOptions, 'now'>, string, 'a' | 'b', FakeRevocationReason | null, number]>([
            ['its own switch the server answered', {}, 'north', 'a', 'signed_out', 1],
            [
                'its own switch the server answered, in cookie transport',
                { transport: 'cookie' },
                'north',
                'a',
                'signed_out',
                1,
            ],
            ["another context's switch the server answered", {}, 'north', 'b', 'signed_out', 2],
            ['its own switch whose answer was lost', {}, 'south', 'a', null, 1],
            [
                'its own switch whose answer was lost, in cookie transport',
                { transport: 'cookie' },
                'south',
                'a',
                'signed_out',
                1,
            ],
        ])(
            'never revoke the session for reuse when a sign-out with an expired bearer token overtakes %s',
            async (_label, options, destination, who, revoked, logouts) => {
                const built = world({ ...options, graceMs: 0, accessTtlMs: 60_000, destinations: { south: 'lost' } });
                const [a, b] = await twoSignedIn(built);
                const signer = who === 'a' ? a : b;
                const release = a.hold('switch');

                built.advance(60_000);
                const switching = switchSession(a.state, a.context, destination);

                await flush();
                const logout = logoutSession(signer.state, signer.context);

                await flush();
                release();
                await Promise.all([switching, logout]);

                expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([revoked]);
                expect(served(built.server, 'logout')).toBe(logouts);
                expect(JSON.parse(built.storage.get('auth.session') ?? 'null')).toMatchObject({ session: null });
            },
        );

        it("still let another context's sign-out present the spent token when a switch's answer is lost, revoking the session for reuse once its bearer token has expired", async () => {
            const built = world({ graceMs: 0, accessTtlMs: 60_000, destinations: { south: 'lost' } });
            const [a, b] = await twoSignedIn(built);
            const spent = b.state.refreshToken;
            const release = a.hold('switch');

            built.advance(60_000);
            const switching = switchSession(a.state, a.context, 'south');

            await flush();
            const logout = logoutSession(b.state, b.context);

            await flush();
            release();
            await Promise.all([switching, logout]);

            expect(
                built.server.requests
                    .filter(request => request.operation === 'logout')
                    .map(request => request.refreshToken),
            ).toStrictEqual([spent]);
            expect(built.server.sessions().map(session => session.revoked)).toStrictEqual(['rotation_reuse']);
        });
    });

    it('lose the session when a rotation that could not be persisted is replayed after the grace window', async () => {
        const built = world();
        const [a, b] = await twoSignedIn(built);
        built.storage.failures = 1;

        await expect(refreshSession(a.state, a.context)).resolves.toHaveProperty('kind', 'failed');

        built.advance(31_000);

        await expect(refreshSession(b.state, b.context)).resolves.toHaveProperty('kind', 'rejected');
        expect(built.server.session('s1')?.revoked).toBe('rotation_reuse');

        await hydrateSession(a.state, a.context);
        await hydrateSession(b.state, b.context);

        expect(a.state.accessToken).toBeNull();
        expect(b.state.accessToken).toBeNull();
    });

    it.each([
        ['with no grace window', { graceMs: 0 }, 0],
        ['after the grace window', {}, 31_000],
        ['in cookie transport', { transport: 'cookie' as const }, 0],
    ])(
        'leave the session signed out, never revoked for reuse, when a sign-out overtakes a refresh %s',
        async (_label, options, wait) => {
            const built = world(options);
            const [a, b] = await twoSignedIn(built);
            const release = b.hold('refresh');

            const refresh = refreshSession(b.state, b.context);

            await flush();
            let open!: () => void;
            built.persistenceLock.gate = new Promise<void>(resolve => {
                open = resolve;
            });
            const logout = logoutSession(b.state, b.context);
            const releaseOther = a.hold('refresh');
            const other = refreshSession(a.state, a.context);

            release();
            await flush();
            built.advance(wait);
            releaseOther();
            await flush();
            open();
            await Promise.all([refresh, logout]);

            await expect(other).resolves.toStrictEqual({ kind: 'superseded' });
            expect(built.server.session('s1')?.revoked).toBe('signed_out');
            expect(served(built.server, 'refresh')).toBe(1);
            expect(a.state).toStrictEqual(createInitialSessionState());
        },
    );

    it.each<[string, (built: World, a: Tab, b: Tab) => Promise<unknown>]>([
        [
            'its own refresh the server answered',
            async (_built, _a, b) => {
                const release = b.holdAnswer();
                const refresh = refreshSession(b.state, b.context);

                await flush();
                const logout = logoutSession(b.state, b.context);

                release();

                return Promise.all([refresh, logout]);
            },
        ],
        [
            'its own refresh whose rotation is saved after the sign-out starts',
            async (built, _a, b) => {
                const release = b.hold('refresh');
                const refresh = refreshSession(b.state, b.context);

                await flush();
                let open!: () => void;
                built.persistenceLock.gate = new Promise<void>(resolve => {
                    open = resolve;
                });
                release();
                await flush();
                const logout = logoutSession(b.state, b.context);

                open();

                return Promise.all([refresh, logout]);
            },
        ],
        [
            'a rotation another context persisted',
            async (_built, a, b) => {
                await refreshSession(a.state, a.context);
                await logoutSession(b.state, b.context);
            },
        ],
        [
            'a refresh another context has in flight',
            async (_built, a, b) => {
                const release = a.holdAnswer();
                const refresh = refreshSession(a.state, a.context);

                await flush();
                const logout = logoutSession(b.state, b.context);

                await flush();
                release();

                return Promise.all([refresh, logout]);
            },
        ],
        [
            'another context clearing during its own refresh',
            async (_built, a, b) => {
                const release = b.holdAnswer();
                const refresh = refreshSession(b.state, b.context);

                await flush();
                const clear = clearSession(b.state, b.context);

                await flush();
                const logout = logoutSession(a.state, a.context);

                await flush();
                release();

                return Promise.all([refresh, clear, logout]);
            },
        ],
        [
            'another context signing out during its own refresh',
            async (_built, a, b) => {
                const release = b.holdAnswer();
                const refresh = refreshSession(b.state, b.context);

                await flush();
                const first = logoutSession(b.state, b.context);

                await flush();
                const second = logoutSession(a.state, a.context);

                await flush();
                release();

                return Promise.all([refresh, first, second]);
            },
        ],
    ])(
        'leave the session signed out, never revoked for reuse, when a sign-out with an expired bearer token follows %s',
        async (_label, play) => {
            const built = world({ graceMs: 0, accessTtlMs: 60_000 });
            const [a, b] = await twoSignedIn(built);

            built.advance(60_000);
            await play(built, a, b);

            expect(built.server.sessions().map(session => session.revoked)).toStrictEqual(['signed_out']);
            expect(served(built.server, 'refresh')).toBe(1);
            expect(JSON.parse(built.storage.get('auth.session') ?? 'null')).toMatchObject({ session: null });
        },
    );

    it('leave both sessions live, presenting no refresh token, when a lagging context signs out a session that another context rotated and then signed in over', async () => {
        const built = world({ graceMs: 0, accessTtlMs: 60_000 });
        const [a, b] = await twoSignedIn(built);

        built.advance(60_000);
        await refreshSession(a.state, a.context);
        await loginWithCredentials(a.state, a.context, BOB);
        await logoutSession(b.state, b.context);

        expect(
            built.server.requests
                .filter(request => request.operation === 'logout')
                .map(request => request.refreshToken),
        ).toStrictEqual([null]);
        expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([null, null]);
    });

    describe('when one context persists a pair it could not while another refreshes', () => {
        /**
         * Refresh B with its request held before it is sent, or its answer held
         * once the server has rotated, and hydrate A meanwhile.
         */
        async function race(a: Tab, b: Tab, held: 'request' | 'answer'): Promise<Race> {
            const answers: RefreshResult[] = [];
            const release = held === 'request' ? b.hold('refresh') : b.holdAnswer();
            const { api } = b.context;
            const refresh = refreshSession(b.state, {
                ...b.context,
                api: {
                    ...api,
                    refresh: async (refreshToken: string | null): Promise<RefreshResult> => {
                        const answer = await api.refresh(refreshToken);

                        answers.push(answer);

                        return answer;
                    },
                },
            });

            await flush();
            const hydrate = hydrateSession(a.state, a.context);

            await flush();
            release();

            const [outcome] = await Promise.all([refresh, hydrate]);

            return { outcome, answers };
        }

        it.each<[string, 'request' | 'answer', Omit<FakeAuthServerOptions, 'now'>, number]>([
            ['with no grace window', 'request', { graceMs: 0 }, 0],
            ['with no grace window', 'answer', { graceMs: 0 }, 0],
            ['after the grace window', 'request', {}, 31_000],
            ['after the grace window', 'answer', {}, 31_000],
            ['in cookie transport', 'request', { transport: 'cookie' }, 0],
            ['in cookie transport', 'answer', { transport: 'cookie' }, 0],
        ])(
            'keeps the rotation the refresh received over an access token it could not persist, %s, holding the %s',
            async (_label, held, options, wait) => {
                const built = world(options);
                const [a, b] = await twoSignedIn(built);
                const issued = built.server.stepUp(a.state.accessToken);
                built.storage.failures = 1;

                await expect(
                    replaceAccessToken(a.state, a.context, { session: sessionIdentity(a.state), ...issued }),
                ).resolves.toHaveProperty('kind', 'failed');

                const { outcome, answers } = await race(a, b, held);

                expect(outcome).toStrictEqual({ kind: 'refreshed' });
                expect(answers).toStrictEqual([{ kind: 'refreshed', tokens: tokensOf(b.state) }]);
                expect(a.state).toStrictEqual({ ...b.state, user: a.state.user });

                built.advance(wait);

                await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
                expect(built.server.session('s1')?.revoked).toBeNull();

                const presented = built.server.requests
                    .filter(request => request.operation === 'refresh')
                    .map(request => request.refreshToken);

                expect(new Set(presented).size).toBe(presented.length);
            },
        );

        it.each(['request', 'answer'] as const)(
            'keeps the access token the refresh received over a rotation it could not persist, in cookie transport, holding the %s',
            async held => {
                const built = world({ transport: 'cookie' });
                const [a, b] = await twoSignedIn(built);
                built.storage.failures = 1;

                await expect(refreshSession(a.state, a.context)).resolves.toHaveProperty('kind', 'failed');

                const { outcome, answers } = await race(a, b, held);

                expect(outcome).toStrictEqual({ kind: 'refreshed' });
                expect(answers).toStrictEqual([{ kind: 'refreshed', tokens: tokensOf(b.state) }]);
                expect(a.state).toStrictEqual({ ...b.state, user: a.state.user });
            },
        );
    });

    describe('when one context replaces its access token over a rotation another could not persist', () => {
        /**
         * Sign two contexts in, leave A's rotation unsaved, then let B persist
         * an access token with the refresh token that rotation replaced.
         */
        async function replacedOver(built: World): Promise<readonly [Tab, Tab]> {
            const [a, b] = await twoSignedIn(built);
            built.storage.failures = 1;

            await expect(refreshSession(a.state, a.context)).resolves.toHaveProperty('kind', 'failed');
            await expect(stepUp(built, b)).resolves.toStrictEqual({ kind: 'replaced' });

            return [a, b];
        }

        /**
         * Bring a context in line with the persisted session.
         */
        function hydrate(_built: World, tab: Tab): Promise<void> {
            return hydrateSession(tab.state, tab.context);
        }

        /**
         * Replace a context's access token with one the server issues for it.
         */
        function stepUp(built: World, tab: Tab): Promise<unknown> {
            const issued = built.server.stepUp(tab.state.accessToken);

            return replaceAccessToken(tab.state, tab.context, { session: sessionIdentity(tab.state), ...issued });
        }

        /**
         * Read the refresh tokens every refresh and switch presented.
         */
        function presented(server: FakeAuthServer): Array<string | null> {
            return server.requests
                .filter(request => request.operation === 'refresh' || request.operation === 'switch')
                .map(request => request.refreshToken);
        }

        it.each<[string, (built: World, a: Tab) => Promise<unknown>, Omit<FakeAuthServerOptions, 'now'>, number]>([
            ['with no grace window', () => Promise.resolve(), { graceMs: 0 }, 0],
            ['after the grace window', () => Promise.resolve(), {}, 31_000],
            ['once it hydrated, with no grace window', hydrate, { graceMs: 0 }, 0],
            ['once it hydrated, after the grace window', hydrate, {}, 31_000],
            ['once it replaced its own access token, with no grace window', stepUp, { graceMs: 0 }, 0],
            ['once it replaced its own access token, after the grace window', stepUp, {}, 31_000],
        ])(
            'keep the rotation and the session when the rotating context refreshes %s',
            async (_label, first, options, wait) => {
                const built = world(options);
                const [a, b] = await replacedOver(built);

                await first(built, a);
                built.advance(wait);

                await expect(refreshSession(a.state, a.context)).resolves.toStrictEqual({ kind: 'refreshed' });
                await hydrateSession(b.state, b.context);

                expect(b.state).toStrictEqual(a.state);

                await expect(refreshSession(b.state, b.context)).resolves.toStrictEqual({ kind: 'refreshed' });
                expect(built.server.session('s1')?.revoked).toBeNull();
                expect(new Set(presented(built.server)).size).toBe(presented(built.server).length);
            },
        );

        it.each([
            ['with no grace window', { graceMs: 0 }, 0],
            ['after the grace window', {}, 31_000],
        ])('keep the rotation and the session when the rotating context switches %s', async (_label, options, wait) => {
            const built = world(options);
            const [a, b] = await replacedOver(built);

            built.advance(wait);

            await expect(switchSession(a.state, a.context, 'north')).resolves.toStrictEqual({ kind: 'switched' });
            await hydrateSession(b.state, b.context);

            expect(b.state).toStrictEqual({ ...a.state, user: null });
            expect(built.server.sessions().map(session => session.revoked)).toStrictEqual([null]);
            expect(new Set(presented(built.server)).size).toBe(presented(built.server).length);
        });

        it('let the rotating context take the access token persisted over it in cookie transport', async () => {
            const built = world({ transport: 'cookie' });
            const [a, b] = await replacedOver(built);

            await hydrateSession(a.state, a.context);

            expect(a.state).toStrictEqual(b.state);

            await expect(refreshSession(a.state, a.context)).resolves.toStrictEqual({ kind: 'refreshed' });
            expect(built.server.session('s1')?.revoked).toBeNull();
        });
    });
});
