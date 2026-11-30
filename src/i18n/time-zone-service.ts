/**
 * Time-zone preference state over an injected system-zone source.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { resolveTimeZone, TIME_ZONE_STORAGE_KEY, type TimeZonePreference } from './time-zone';
import type { KeyValueStorage } from '../storage/key-value-storage';
import { SubscriberList } from '../support/subscriber-list';

const FALLBACK_ZONE = 'UTC';

/**
 * The device time-zone source: the current zone, and a subscription to moments
 * it may have changed.
 */
export interface SystemTimeZoneSource {
    /**
     * The device's current IANA zone id.
     */
    timeZone(): string;

    /**
     * Subscribe to moments the device zone may have changed, such as the app
     * regaining focus. A source with no such signal returns a no-op.
     *
     * @returns an unsubscribe function
     */
    subscribe(cb: () => void): () => void;
}

/**
 * A listener notified when the preference or the resolved zone changes.
 */
export type TimeZoneListener = (resolved: string, preference: TimeZonePreference) => void;

/**
 * One notified change: the resolved zone and the preference it came from.
 */
interface TimeZoneChange {
    /** The resolved zone. */
    readonly resolved: string;

    /** The preference it was resolved from. */
    readonly preference: TimeZonePreference;
}

/**
 * Construction options for {@link TimeZoneService}.
 */
export interface TimeZoneServiceOptions {
    /** Preference store; a failing read uses `system` and reaches `onError`, a failing write throws. */
    readonly storage: KeyValueStorage;

    /** The device zone source. */
    readonly source: SystemTimeZoneSource;

    /** The storage key for the persisted preference. Defaults to `timeZone`. */
    readonly storageKey?: string;

    /** Receives an unusable stored zone, a failing source (once until it clears), a listener throw or a failed read. */
    readonly onError?: (error: unknown) => void;
}

/**
 * Detects and persists the user's time zone.
 *
 * The service writes the raw preference through the storage port and never
 * removes or repairs the key, so a stored zone this runtime cannot use stays
 * for one that can and renders in the system zone meanwhile. The system zone
 * falls back to UTC when the source fails. External storage changes are not
 * observed. An account's zone takes precedence in the application, over
 * {@link resolved}; applying it through {@link setPreference} would overwrite
 * the device's choice.
 */
export class TimeZoneService {
    /** Backing store for the persisted preference. */
    readonly #storage: KeyValueStorage;

    /** The device zone source. */
    readonly #source: SystemTimeZoneSource;

    /** The resolved storage key for the persisted preference. */
    readonly #storageKey: string;

    /** The registered change listeners. */
    readonly #listeners: SubscriberList<TimeZoneChange>;

    /** Receives a contained failure. */
    readonly #onError: (error: unknown) => void;

    /** The current raw preference. */
    #preference: TimeZonePreference;

    /** The runtime's id for an explicit preference, or null under `system` or an unusable zone. */
    #explicitZone: string | null;

    /** The current resolved zone. */
    #resolved: string;

    /** The preference {@link resolved} was last resolved from. */
    #resolvedFrom: TimeZonePreference;

    /** Whether the last source read failed, so a continuing failure is reported once. */
    #sourceFailing = false;

    /** The latest commit, so one made from `onError` while resolving supersedes the outer one. */
    #latestCommit: object | null = null;

    /** The source unsubscribe, while started. */
    #unsubscribe: (() => void) | null = null;

    constructor(options: TimeZoneServiceOptions) {
        this.#storage = options.storage;
        this.#source = options.source;
        this.#storageKey = options.storageKey ?? TIME_ZONE_STORAGE_KEY;
        this.#onError = options.onError ?? (() => undefined);
        this.#listeners = new SubscriberList(this.#onError);
        this.#preference = this.#readPreference();
        this.#explicitZone = this.#resolveStored(this.#preference);
        this.#resolved = this.#derive(this.#explicitZone);
        this.#resolvedFrom = this.#preference;
    }

    /**
     * The current raw preference, including a stored zone this runtime cannot
     * use.
     */
    preference(): TimeZonePreference {
        return this.#preference;
    }

    /**
     * The zone the runtime formats with: the preference's, or the system zone
     * under `system` or an unusable preference.
     */
    resolved(): string {
        return this.#resolved;
    }

    /**
     * Begin tracking the system zone, notifying listeners when it changed since
     * it was last resolved. A failed subscription commits nothing. A no-op
     * while started; calling it after {@link dispose} starts again.
     */
    start(): void {
        if (this.#unsubscribe !== null) {
            return;
        }

        let unsubscribe: (() => void) | null = null;

        // Signals during subscription or after dispose have no live owner.
        unsubscribe = this.#source.subscribe(() => {
            if (unsubscribe !== null && this.#unsubscribe === unsubscribe) {
                this.refresh();
            }
        });

        this.#unsubscribe = unsubscribe;
        this.refresh();
    }

    /**
     * Re-read the system zone, notifying listeners when the resolved zone
     * changed. Works whether or not the service is started; the stored
     * preference is not re-read.
     */
    refresh(): void {
        this.#commit(this.#preference, this.#explicitZone);
    }

    /**
     * Persist the user's preference, notifying listeners when it or the
     * resolved zone changed. An unusable zone or a failing write throws before
     * any state changes.
     *
     * @throws {I18nError} when the zone is not one {@link resolveTimeZone}
     * accepts
     */
    setPreference(pref: TimeZonePreference): void {
        const explicitZone = pref === 'system' ? null : resolveTimeZone(pref);

        this.#storage.set(this.#storageKey, pref);
        this.#commit(pref, explicitZone);
    }

    /**
     * Subscribe to preference and resolved-zone changes. Every call is its own
     * registration, removed only by its own unsubscribe. A change reaches the
     * listeners registered when it was made, skipping any removed meanwhile,
     * with the zone as it was then; a change made from inside a listener is
     * delivered once the current delivery has finished.
     *
     * @returns a function that removes this registration
     */
    subscribe(listener: TimeZoneListener): () => void {
        return this.#listeners.add(({ resolved, preference }) => {
            listener(resolved, preference);
        });
    }

    /**
     * Stop tracking the system zone until the next {@link start}; idempotent. A
     * throwing unsubscribe still leaves the service stopped.
     */
    dispose(): void {
        const unsubscribe = this.#unsubscribe;

        this.#unsubscribe = null;
        unsubscribe?.();
    }

    /**
     * Read the stored preference, or `system` when absent, empty or unreadable.
     */
    #readPreference(): TimeZonePreference {
        let stored: string | null;

        try {
            stored = this.#storage.get(this.#storageKey);
        } catch (error) {
            this.#report(error);

            return 'system';
        }

        return stored === null || stored === '' ? 'system' : stored;
    }

    /**
     * Resolve a stored explicit preference, reporting one the runtime cannot
     * use.
     */
    #resolveStored(preference: TimeZonePreference): string | null {
        if (preference === 'system') {
            return null;
        }

        try {
            return resolveTimeZone(preference);
        } catch (error) {
            this.#report(error);

            return null;
        }
    }

    /**
     * Adopt a preference and resolve it, notifying when the preference or the
     * resolved zone changed. A commit made while resolving settles instead.
     */
    #commit(preference: TimeZonePreference, explicitZone: string | null): void {
        const commit = {};

        this.#latestCommit = commit;
        this.#preference = preference;
        this.#explicitZone = explicitZone;

        const resolved = this.#derive(explicitZone);

        if (this.#latestCommit !== commit) {
            return;
        }

        const changed = preference !== this.#resolvedFrom || resolved !== this.#resolved;

        this.#resolved = resolved;
        this.#resolvedFrom = preference;

        if (changed) {
            this.#listeners.emit({ resolved, preference });
        }
    }

    /**
     * Resolve the preference, deferring to the system zone without a usable
     * explicit one.
     */
    #derive(explicitZone: string | null): string {
        return explicitZone ?? this.#systemZone();
    }

    /**
     * Read the system zone, or UTC when the source throws or returns a zone the
     * runtime cannot use.
     */
    #systemZone(): string {
        try {
            const zone = resolveTimeZone(this.#source.timeZone());

            this.#sourceFailing = false;

            return zone;
        } catch (error) {
            if (!this.#sourceFailing) {
                this.#sourceFailing = true;
                this.#report(error);
            }

            return FALLBACK_ZONE;
        }
    }

    /**
     * Pass a contained error to the `onError` sink, ignoring a throwing sink.
     */
    #report(error: unknown): void {
        try {
            this.#onError(error);
        } catch {
            // The sink is the last resort; nothing is left to report to.
        }
    }
}
