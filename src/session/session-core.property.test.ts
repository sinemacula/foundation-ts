/**
 * Property tests of the session state machine: two contexts over one real
 * persistence and one authentication server, with every request and storage
 * effect run in a generated order, hydrating when the steps say or on each
 * other's writes, and bearer tokens that never expire or expire at each clock
 * step. Storage fails only on the first save of some step-up tokens, and the
 * other writer only clears, so rotations that could not be persisted and store
 * resets are left to the unit tests.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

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
import type { PendingAuthentication } from './session-outcomes';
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
import { FakeAuthServer } from './test-support/fake-auth-server';

/** A context of the two. */
type Who = 'a' | 'b';

/** Where a switch goes: an account, or one the server leaves pending, refuses or loses the answer for. */
type Destination = 'north' | 'south' | 'gated' | 'closed' | 'lost';

/** A transition one context can make. */
type Operation =
    | 'hydrate'
    | 'alice'
    | 'bob'
    | 'refused'
    | 'refresh'
    | 'stepUp'
    | 'unsavedStepUp'
    | 'logout'
    | 'clear'
    | 'rehydrate'
    | Destination;

/** A generated step. */
interface Step {
    /** How many effects the scheduler releases before the next step. */
    readonly pause: number;
}

/** A transition of one context. */
interface Transition extends Step {
    /** The context. */
    readonly who: Who;

    /** What it does. */
    readonly operation: Operation;
}

/** Another writer clearing the store, or time passing. */
interface Happening extends Step {
    /** What happens. */
    readonly who: 'foreign' | 'clock';
}

/** A generated step of either kind. */
type Command = Transition | Happening;

/** A sign-out or clear run once everything else has settled. */
interface Ending {
    /** The context. */
    readonly who: Who;

    /** What it does. */
    readonly operation: 'logout' | 'clear';
}

/** How a world's contexts learn of each other's writes, and how long bearer tokens live. */
interface WorldOptions {
    /** Whether each write that lands makes the other contexts hydrate, as a storage event would, and reads answer a turn late. */
    readonly notified?: boolean;

    /** Whether each bearer token expires at the next clock step, so a sign-out is judged by its refresh token. */
    readonly expiring?: boolean;
}

/** One context's state and the context its transitions run with. */
interface Party {
    /** The context's state. */
    readonly state: SessionState;

    /** The context its transitions run with. */
    readonly context: SessionCoreContext<SessionUser, PasswordCredentials, PendingAuthentication, unknown, Destination>;
}

const REFRESH_TOKEN = /^refresh-(s\d+)-(\d+)$/u;
const CLOCK_STEP_MS = 31_000;

const CREDENTIALS: Readonly<Record<'alice' | 'bob' | 'refused', PasswordCredentials>> = {
    alice: { email: 'alice@example.com', password: 'secret' },
    bob: { email: 'bob@example.com', password: 'secret' },
    refused: { email: 'alice@example.com', password: 'wrong' },
};

/**
 * A storage recording the revision of every snapshot written.
 */
class RecordingStorage extends MemoryStorage {
    /** The revisions written, in order. */
    readonly revisions: number[] = [];

    /**
     * Record the revision, then store the value.
     */
    override set(key: string, value: string): void {
        this.revisions.push((JSON.parse(value) as SessionSnapshot).revision);
        super.set(key, value);
    }
}

/**
 * Two contexts, another writer and a clock over one store and one server, every
 * effect released by the scheduler, and each context told of the others' writes
 * when notified.
 */
class World {
    /** The shared storage. */
    readonly storage = new RecordingStorage();

    /** The server. */
    readonly server: FakeAuthServer;

    /** The two contexts. */
    readonly parties: Readonly<Record<Who, Party>>;

    /** Every rejection of a transition that must never reject. */
    readonly failures: unknown[] = [];

    /** The persistence every context shares. */
    readonly #persistence = new KeyValueSessionPersistence(this.storage, { lock: new InProcessSessionLock() });

    /** The scheduler releasing every effect. */
    readonly #scheduler: fc.Scheduler;

    /** Whether each transition started has settled. */
    readonly #settled: boolean[] = [];

    /** Whether the contexts are told of each other's writes. */
    readonly #notified: boolean;

    /** The access tokens whose next save fails. */
    readonly #failing = new Set<string>();

    /** The access tokens whose save failed. */
    readonly #unsaved = new Set<string>();

    /** The clock. */
    #now = 0;

    constructor(
        scheduler: fc.Scheduler,
        graceMs: number,
        transport: 'body' | 'cookie',
        { notified = false, expiring = false }: WorldOptions = {},
    ) {
        const exchangeLock = new InProcessSessionLock();
        let lineages = 0;

        /** Create the lineage of a new sign-in. */
        const createLineage = (): string => {
            lineages += 1;

            return `lineage-${String(lineages)}`;
        };

        this.#scheduler = scheduler;
        this.#notified = notified;
        this.server = new FakeAuthServer({
            now: () => this.#now,
            graceMs,
            transport,
            accessTtlMs: expiring ? CLOCK_STEP_MS : Number.MAX_SAFE_INTEGER,
            destinations: { gated: 'pending', closed: 'refused', lost: 'lost' },
        });
        this.parties = {
            a: this.#party('a', exchangeLock, createLineage),
            b: this.#party('b', exchangeLock, createLineage),
        };
    }

    /**
     * Start a generated step, then let the scheduler release as many effects as
     * it pauses for.
     */
    async play(step: Command): Promise<void> {
        if ('operation' in step) {
            this.run(step.who, step.operation);
        } else if (step.who === 'clock') {
            this.#start(
                this.#turn('clock').then(() => {
                    this.#now += CLOCK_STEP_MS;
                }),
            );
        } else {
            const foreign = this.#scheduled('foreign');

            this.#start(
                foreign
                    .load()
                    .then(({ revision, session }) => foreign.clearIf({ revision, lineage: session?.lineage ?? null })),
            );
        }

        for (let turn = 0; turn < step.pause; turn += 1) {
            await settle();

            if (this.#scheduler.count() > 0) {
                await this.#scheduler.waitNext(1);
            }
        }
    }

    /**
     * Start a transition of one context.
     */
    run(who: Who, operation: Operation): void {
        const { state, context } = this.parties[who];

        switch (operation) {
            case 'hydrate':
                this.#start(hydrateSession(state, context));
                break;
            case 'refresh':
                this.#start(refreshSession(state, context));
                break;
            case 'logout':
                this.#start(logoutSession(state, context));
                break;
            case 'clear':
                this.#start(clearSession(state, context));
                break;
            case 'rehydrate':
                this.#start(rehydrateSessionUser(state, context));
                break;
            case 'stepUp':
            case 'unsavedStepUp':
                this.#start(this.#stepUp(who, operation === 'unsavedStepUp'));
                break;
            case 'north':
            case 'south':
            case 'gated':
            case 'closed':
            case 'lost':
                this.#start(switchSession(state, context, operation));
                break;
            default:
                this.#start(loginWithCredentials(state, context, CREDENTIALS[operation]));
        }
    }

    /**
     * Play the generated steps, assert users and tokens belong to their
     * sessions once they have settled, then run and settle the ending.
     */
    async playOut(commands: readonly Command[], last: Ending | null): Promise<void> {
        for (const step of commands) {
            await this.play(step);
        }

        await this.drain();
        this.expectUsersOwnTheirSessions();
        this.expectTokensShareTheirSession();

        if (last !== null) {
            this.run(last.who, last.operation);
            await this.drain();
        }
    }

    /**
     * Assert what holds once the world has settled: revisions only grow, every
     * context holds the stored session, none after an ending sign-out or clear,
     * users and tokens belong to their sessions, every refresh token is
     * current, no session was revoked for reuse, and no transition rejected.
     */
    async expectSettled(last: Ending | null): Promise<void> {
        const stored = await this.stored();
        const { revisions } = this.storage;

        expect(revisions.filter((revision, index) => revision <= (revisions[index - 1] ?? 0))).toStrictEqual([]);

        if (last !== null) {
            expect(stored.session).toBeNull();
        }

        for (const { state } of Object.values(this.parties)) {
            expect(state.accessToken).toBe(stored.session?.tokens.accessToken ?? null);
            expect(state.refreshToken).toBe(stored.session?.tokens.refreshToken ?? null);
        }

        this.expectUsersOwnTheirSessions();
        this.expectTokensShareTheirSession();
        this.expectRefreshTokensCurrent();
        expect(this.server.sessions().filter(session => session.revoked === 'rotation_reuse')).toStrictEqual([]);
        expect(this.failures).toStrictEqual([]);
    }

    /**
     * Assert every context holds the stored refresh token, and the stored
     * access token or one whose save failed.
     */
    async expectConverged(): Promise<void> {
        const stored = await this.stored();
        const tokens = stored.session?.tokens ?? null;

        for (const { state } of Object.values(this.parties)) {
            expect(state.refreshToken).toBe(tokens?.refreshToken ?? null);
            expect([tokens?.accessToken ?? null, ...this.#unsaved]).toContain(state.accessToken);
        }
    }

    /**
     * Release every effect, failing when a transition can no longer advance.
     */
    async drain(): Promise<void> {
        await this.#scheduler.waitIdle();

        if (this.#settled.includes(false)) {
            throw new Error(`A transition never settled:\n${String(this.#scheduler)}`);
        }
    }

    /**
     * Assert every loaded user is the account its state's access token was
     * issued to act as.
     */
    expectUsersOwnTheirSessions(): void {
        for (const { state } of Object.values(this.parties)) {
            if (state.user !== null) {
                expect(this.server.principalOf(state.accessToken)).toBe(state.user.id);
            }
        }
    }

    /**
     * Assert every access token was issued for the session the same state's
     * refresh token names, where the refresh token travels in the body.
     */
    expectTokensShareTheirSession(): void {
        for (const { state } of Object.values(this.parties)) {
            if (state.refreshToken !== null) {
                expect(this.server.issuerOf(state.accessToken)?.id).toBe(REFRESH_TOKEN.exec(state.refreshToken)?.[1]);
            }
        }
    }

    /**
     * Assert every refresh token held names a session the server issued and,
     * while that session is live, its current rotation.
     */
    expectRefreshTokensCurrent(): void {
        for (const { state } of Object.values(this.parties)) {
            if (state.refreshToken !== null) {
                const [, id = '', rotation] = REFRESH_TOKEN.exec(state.refreshToken) ?? [];
                const session = this.server.session(id);

                expect(session).toBeDefined();

                if (session?.revoked === null) {
                    expect(Number(rotation)).toBe(session.rotation);
                }
            }
        }
    }

    /**
     * Read the stored snapshot.
     */
    stored(): Promise<SessionSnapshot> {
        return this.#persistence.load();
    }

    /**
     * Confirm the person and install the access token the server issues: the
     * identity is read first, the bearer only as the confirmation is sent, as a
     * late interceptor attaches it, and the token installed a turn later. A
     * refused confirmation ends quietly; a rejected installation is recorded.
     *
     * @param unsaved - whether the first save of the issued token fails
     */
    async #stepUp(who: Who, unsaved: boolean): Promise<void> {
        const { state, context } = this.parties[who];
        const session = sessionIdentity(state);
        let issued: Pick<SessionTokens, 'accessToken' | 'expiresAtEpochMs'>;

        await this.#turn(`${who} step-up`);

        try {
            issued = this.server.stepUp(state.accessToken);
        } catch {
            return;
        }

        if (unsaved) {
            this.#failing.add(issued.accessToken);
        }

        await this.#turn(`${who} install`);

        try {
            await replaceAccessToken(state, context, { session, ...issued });
        } catch (error) {
            this.failures.push(error);
        }
    }

    /**
     * Open a context over the shared store, server and exchange lock.
     */
    #party(who: Who, exchangeLock: InProcessSessionLock, createLineage: () => string): Party {
        const state = createInitialSessionState();
        const api = this.server.api({
            accessToken: () => state.accessToken,
            before: operation => this.#turn(`${who} ${operation}`),
        });

        return {
            state,
            context: {
                api,
                persistence: this.#scheduled(who),
                device: () => ({ uuid: who, os: 'iOS' }),
                createLineage,
                exchangeLock,
            },
        };
    }

    /**
     * Wrap the shared persistence so each effect waits for the scheduler.
     */
    #scheduled(who: string): SessionPersistence {
        const persistence = this.#persistence;
        const scheduled: SessionPersistence = {
            load: () => this.#turn(`${who} load`).then(() => persistence.load()),
            saveIf: (expected, session) => this.#turn(`${who} save`).then(() => this.#save(expected, session)),
            clearIf: expected => this.#turn(`${who} clear`).then(() => persistence.clearIf(expected)),
        };

        if (!this.#notified) {
            return scheduled;
        }

        return {
            load: () => scheduled.load().then(snapshot => this.#turn(`${who} answer`).then(() => snapshot)),
            saveIf: (expected, session) => scheduled.saveIf(expected, session).then(result => this.#tell(who, result)),
            clearIf: expected => scheduled.clearIf(expected).then(result => this.#tell(who, result)),
        };
    }

    /**
     * Save to the shared persistence, unless this is the save of an access
     * token whose next save fails.
     */
    #save(expected: SessionVersion, session: PersistedSession): Promise<SessionSaveResult> {
        const { accessToken } = session.tokens;

        if (this.#failing.delete(accessToken)) {
            this.#unsaved.add(accessToken);

            return Promise.reject(new Error('quota'));
        }

        return this.#persistence.saveIf(expected, session);
    }

    /**
     * Tell every other context of a write that landed, as a storage event
     * would; each hydrates once told.
     */
    #tell<T extends SessionSaveResult | SessionClearResult>(writer: string, result: T): T {
        if (result.status !== 'changed') {
            for (const [who, { state, context }] of Object.entries(this.parties)) {
                if (who !== writer) {
                    this.#start(this.#turn(`${who} told`).then(() => hydrateSession(state, context)));
                }
            }
        }

        return result;
    }

    /**
     * Wait for the scheduler to release the named effect.
     */
    #turn(label: string): Promise<void> {
        return this.#scheduler.schedule(Promise.resolve(), label);
    }

    /**
     * Track a transition until it settles.
     */
    #start(work: Promise<unknown>): void {
        const index = this.#settled.push(false) - 1;

        /** Record the settlement. */
        const done = (): void => {
            this.#settled[index] = true;
        };

        work.then(done, done);
    }
}

/**
 * Repeat an operation, weighting how often it is drawn.
 */
function repeat(operation: Operation, times: number): Operation[] {
    return Array.from({ length: times }, () => operation);
}

/**
 * Hydrate both contexts and let everything settle, round after round.
 */
async function catchUp(world: World, rounds: number): Promise<void> {
    for (let round = 0; round < rounds; round += 1) {
        world.run('a', 'hydrate');
        world.run('b', 'hydrate');
        await world.drain();
    }
}

/**
 * Let pending callbacks run, so the effects they schedule reach the scheduler.
 */
async function settle(): Promise<void> {
    for (let tick = 0; tick < 20; tick += 1) {
        await Promise.resolve();
    }
}

const who = fc.constantFrom<Who>('a', 'b');

const OPERATIONS: readonly Operation[] = [
    ...repeat('hydrate', 3),
    ...repeat('alice', 3),
    ...repeat('bob', 3),
    ...repeat('refused', 2),
    ...repeat('refresh', 5),
    ...repeat('stepUp', 2),
    ...repeat('rehydrate', 2),
    ...repeat('north', 2),
    ...repeat('south', 2),
    'gated',
    'closed',
    'lost',
    'logout',
    'clear',
];

const UNPERSISTED_OPERATIONS: readonly Operation[] = [...OPERATIONS, ...repeat('unsavedStepUp', 2)];

/**
 * Generate steps drawing each transition from the given operations.
 */
function commandOf(operations: readonly Operation[]): fc.Arbitrary<Command> {
    return fc.oneof(
        {
            weight: 9,
            arbitrary: fc.record({ who, operation: fc.constantFrom<Operation>(...operations), pause: fc.nat(6) }),
        },
        { weight: 1, arbitrary: fc.record({ who: fc.constant('foreign' as const), pause: fc.nat(6) }) },
        { weight: 2, arbitrary: fc.record({ who: fc.constant('clock' as const), pause: fc.nat(6) }) },
    );
}

const final: fc.Arbitrary<Ending | null> = fc.option(
    fc.record({ who, operation: fc.constantFrom('logout' as const, 'clear' as const) }),
);

/**
 * A property over every generated world, its steps and its ending, checked once
 * they have played out.
 *
 * @param operations - the transitions the steps draw from
 */
function everyWorld(
    options: WorldOptions,
    check: (world: World, last: Ending | null) => Promise<void>,
    operations: readonly Operation[] = OPERATIONS,
): fc.IAsyncPropertyWithHooks<[fc.Scheduler, Command[], Ending | null, number, 'body' | 'cookie']> {
    return fc.asyncProperty(
        fc.scheduler(),
        fc.array(commandOf(operations), { minLength: 2, maxLength: 16 }),
        final,
        fc.constantFrom(0, 30_000),
        fc.constantFrom('body' as const, 'cookie' as const),
        async (scheduler, commands, last, graceMs, transport) => {
            const world = new World(scheduler, graceMs, transport, options);

            await world.playOut(commands, last);
            await check(world, last);
        },
    );
}

const BEARERS = [
    ['never expire', false],
    ['expire at each clock step', true],
] as const;

describe('session state machine', () => {
    it.each(BEARERS)(
        'keeps its invariants under every generated interleaving, while bearer tokens %s',
        async (_label, expiring) => {
            await fc.assert(
                everyWorld({ expiring }, async (world, last) => {
                    await catchUp(world, 1);
                    await world.expectSettled(last);
                }),
                { seed: 20_261_117, numRuns: 5000 },
            );
        },
        60_000,
    );

    it.each(BEARERS)(
        'keeps its invariants when access-token replacements cannot be persisted, while bearer tokens %s',
        async (_label, expiring) => {
            await fc.assert(
                everyWorld(
                    { expiring },
                    async (world, last) => {
                        await catchUp(world, 2);
                        await world.expectSettled(last);
                    },
                    UNPERSISTED_OPERATIONS,
                ),
                { seed: 301, numRuns: 5000 },
            );
        },
        60_000,
    );

    it.each(BEARERS)(
        'brings every context to the stored session when each hydrates on the writes of the others, while bearer tokens %s',
        async (_label, expiring) => {
            await fc.assert(
                everyWorld({ notified: true, expiring }, (world, last) => world.expectSettled(last)),
                { seed: 20_270_108, numRuns: 5000 },
            );
        },
        60_000,
    );

    it.each(BEARERS)(
        'brings every context to the stored session when access-token replacements cannot be persisted, while bearer tokens %s',
        async (_label, expiring) => {
            await fc.assert(
                everyWorld(
                    { notified: true, expiring },
                    async (world, last) => {
                        await world.expectConverged();
                        await catchUp(world, 2);
                        await world.expectSettled(last);
                    },
                    UNPERSISTED_OPERATIONS,
                ),
                { seed: 116, numRuns: 5000 },
            );
        },
        60_000,
    );
});
