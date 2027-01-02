/**
 * Property tests of the session state machine: two contexts over one real
 * persistence and one authentication server, with every request and storage
 * effect run in a generated order, hydrating when the steps say or on each
 * other's writes, and bearer tokens that never expire or expire at each clock
 * step. Storage fails on the first save of some step-up tokens and rotations,
 * and the other writer only clears, so store resets are left to the unit tests.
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
import type { FakeAuthOperation } from './test-support/fake-auth-server';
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
    | 'unsavedRefresh'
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

/** A pair whose save failed, as its context may still hold it. */
interface FailedPair {
    /** The lineage it was to be saved under. */
    readonly lineage: string;

    /** Its tokens. */
    readonly tokens: SessionTokens;

    /** The refresh token the rotation it carries replaced, or null. */
    readonly replaced: string | null;
}

/** A context's gateway over the server. */
type FakeApi = ReturnType<FakeAuthServer['api']>;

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

    /** The contexts whose next answered refresh fails to save. */
    readonly #failingRefreshes = new Set<Who>();

    /** The refresh token each rotation whose save fails replaced, or null, by its access token. */
    readonly #rotations = new Map<string, string | null>();

    /** The refresh tokens the server replaced with another in answering each context. */
    readonly #replaced: Readonly<Record<Who, Set<string>>> = { a: new Set(), b: new Set() };

    /** Each context's last pair whose save failed, until a write that lands supersedes it. */
    readonly #failed = new Map<string, FailedPair>();

    /** The server sessions a rotation of which failed to save. */
    readonly #unsavedSessions = new Set<string>();

    /** The server sessions judged revoked for reuse. */
    readonly #judged = new Set<string>();

    /** Every refresh token presented that the server replaced for its context, and every session revoked for reuse without excuse, as they happened. */
    readonly #violations: string[] = [];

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
            case 'unsavedRefresh':
                this.#failingRefreshes.add(who);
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
     * current, no context presented a refresh token the server replaced for it,
     * no session was revoked for reuse unless a rotation of it had failed to
     * save or a sign-out presented its token once a switch of it lost its
     * answer, and no transition rejected.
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
        this.#judge(null);
        expect(this.#violations).toStrictEqual([]);
        expect(this.failures).toStrictEqual([]);
    }

    /**
     * Assert every context holds the stored pair, or the last pair it failed to
     * save while no write that landed has superseded it.
     */
    async expectConverged(): Promise<void> {
        const stored = await this.stored();
        const tokens = stored.session?.tokens ?? null;

        for (const [who, { state }] of Object.entries(this.parties)) {
            const failed = this.#failed.get(who)?.tokens;
            const pairs = [[tokens?.accessToken ?? null, tokens?.refreshToken ?? null]];

            if (failed !== undefined) {
                pairs.push([failed.accessToken, failed.refreshToken]);
            }

            expect(pairs).toContainEqual([state.accessToken, state.refreshToken]);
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
                api: this.#observed(who, api),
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
            saveIf: (expected, session) => this.#turn(`${who} save`).then(() => this.#save(who, expected, session)),
            clearIf: expected => this.#turn(`${who} clear`).then(() => this.#clear(who, expected)),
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
    async #save(writer: string, expected: SessionVersion, session: PersistedSession): Promise<SessionSaveResult> {
        if (this.#failing.delete(session.tokens.accessToken)) {
            this.#fail(writer, session);

            throw new Error('quota');
        }

        const result = await this.#persistence.saveIf(expected, session);

        if (result.status === 'saved') {
            this.#landed(writer, session);
        }

        return result;
    }

    /**
     * Clear the shared persistence.
     */
    async #clear(writer: string, expected: SessionVersion): Promise<SessionClearResult> {
        const result = await this.#persistence.clearIf(expected);

        if (result.status === 'cleared') {
            this.#landed(writer, null);
        }

        return result;
    }

    /**
     * Record a pair whose save failed as the one its context may still hold: a
     * rotation with the refresh token it replaced, whose session reuse may then
     * revoke, or an access token over the last such pair with what that
     * replaced.
     */
    #fail(writer: string, { lineage, tokens }: PersistedSession): void {
        const previous = this.#failed.get(writer);
        const rotation = this.#rotations.get(tokens.accessToken);
        const issuer = this.server.issuerOf(tokens.accessToken);
        let replaced: string | null = null;

        if (rotation !== undefined) {
            replaced = rotation;
        } else if (previous?.lineage === lineage && previous.tokens.refreshToken === tokens.refreshToken) {
            replaced = previous.replaced;
        }

        if (rotation !== undefined && issuer !== undefined) {
            this.#unsavedSessions.add(issuer.id);
        }

        this.#failed.set(writer, { lineage, tokens, replaced });
    }

    /**
     * Retire each failed pair a write that landed supersedes: the writer's own,
     * and any other unless the write is of its lineage and carries the refresh
     * token its rotation replaced.
     */
    #landed(writer: string, session: PersistedSession | null): void {
        for (const [who, pair] of this.#failed) {
            if (
                who === writer ||
                session?.lineage !== pair.lineage ||
                pair.replaced === null ||
                session.tokens.refreshToken !== pair.replaced
            ) {
                this.#failed.delete(who);
            }
        }
    }

    /**
     * Wrap a context's gateway so each refresh token it presents is checked
     * against those the server replaced for it, each one the server replaces is
     * recorded, and reuse is judged once each request settles.
     */
    #observed(who: Who, api: FakeApi): FakeApi {
        const send = api.switch?.bind(api);

        if (send === undefined) {
            throw new Error('Expected a gateway that switches.');
        }

        return {
            ...api,
            login: (credentials, device, refreshToken) =>
                this.#present(who, 'login', refreshToken, () => api.login(credentials, device, refreshToken)),
            refresh: async refreshToken => {
                const result = await this.#present(who, 'refresh', refreshToken, () => api.refresh(refreshToken));

                if (result.kind === 'refreshed') {
                    this.#answered(who, refreshToken, result.tokens);
                }

                return result;
            },
            switch: async (destination, refreshToken) => {
                const result = await this.#present(who, 'switch', refreshToken, () => send(destination, refreshToken));

                if (result.kind === 'switched') {
                    this.#replace(who, refreshToken, result.tokens.refreshToken);
                }

                return result;
            },
            logout: tokens => this.#present(who, 'logout', tokens.refreshToken, () => api.logout(tokens)),
        };
    }

    /**
     * Send a request, recording a violation when it presents a refresh token
     * the server replaced for the context, then judge reuse once it settles.
     */
    async #present<T>(
        who: Who,
        operation: FakeAuthOperation,
        refreshToken: string | null,
        send: () => Promise<T>,
    ): Promise<T> {
        if (refreshToken !== null && this.#replaced[who].has(refreshToken)) {
            this.#violations.push(`${who} ${operation} presented ${refreshToken}`);
        }

        try {
            return await send();
        } finally {
            this.#judge(operation);
        }
    }

    /**
     * Record what a refresh was answered with: the refresh token it replaced,
     * and the rotation when the context's next answered refresh fails to save.
     */
    #answered(who: Who, presented: string | null, tokens: SessionTokens): void {
        this.#replace(who, presented, tokens.refreshToken);

        if (this.#failingRefreshes.delete(who)) {
            this.#failing.add(tokens.accessToken);
            this.#rotations.set(tokens.accessToken, presented === tokens.refreshToken ? null : presented);
        }
    }

    /**
     * Record a refresh token the server answered a context with another in
     * place of.
     */
    #replace(who: Who, presented: string | null, refreshToken: string | null): void {
        if (presented !== null && presented !== refreshToken) {
            this.#replaced[who].add(presented);
        }
    }

    /**
     * Record a violation for each session newly revoked for reuse, unless a
     * rotation of it had already failed to save, or a sign-out revoked it once
     * a switch of it lost its answer. Every request presenting a refresh token
     * holds the shared exchange lock, so the request judged is the one that
     * revoked it.
     *
     * @param operation - the request that settled, or null when none did
     */
    #judge(operation: FakeAuthOperation | null): void {
        for (const { id, principal, revoked } of this.server.sessions()) {
            if (revoked === 'rotation_reuse' && !this.#judged.has(id)) {
                this.#judged.add(id);

                if (!this.#unsavedSessions.has(id) && (operation !== 'logout' || principal !== 'lost')) {
                    this.#violations.push(`${id} revoked for reuse`);
                }
            }
        }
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

const UNSAVED_ROTATION_OPERATIONS: readonly Operation[] = [...UNPERSISTED_OPERATIONS, ...repeat('unsavedRefresh', 2)];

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

    it.each(BEARERS)(
        'keeps its invariants when rotations cannot be persisted, while bearer tokens %s',
        async (_label, expiring) => {
            await fc.assert(
                everyWorld(
                    { expiring },
                    async (world, last) => {
                        await catchUp(world, 2);
                        await world.expectSettled(last);
                    },
                    UNSAVED_ROTATION_OPERATIONS,
                ),
                { seed: 5, numRuns: 5000 },
            );
        },
        60_000,
    );

    it.each(BEARERS)(
        'brings every context to the stored session when rotations cannot be persisted, while bearer tokens %s',
        async (_label, expiring) => {
            await fc.assert(
                everyWorld(
                    { notified: true, expiring },
                    async (world, last) => {
                        await world.expectConverged();
                        await catchUp(world, 2);
                        await world.expectSettled(last);
                    },
                    UNSAVED_ROTATION_OPERATIONS,
                ),
                { seed: 5, numRuns: 5000 },
            );
        },
        60_000,
    );
});
