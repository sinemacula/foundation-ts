/**
 * Format preference state over a key-value storage port.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import {
    FORMAT_PREFERENCES_STORAGE_KEY,
    isHourCyclePreference,
    isNumericDatePreference,
    type FormatPreferences,
    type NumericDatePreference,
} from './format-preferences';
import { I18nError } from './i18n-error';
import type { KeyValueStorage } from '../storage/key-value-storage';
import { isRecord } from '../support/is-record';
import { SubscriberList } from '../support/subscriber-list';

/**
 * A listener notified with the preferences after they changed.
 */
export type FormatPreferencesListener = (preferences: FormatPreferences) => void;

/**
 * Construction options for {@link FormatPreferencesService}.
 */
export interface FormatPreferencesServiceOptions {
    /** Preference store; a failing read uses the defaults and reaches `onError`, a failing write throws. */
    readonly storage: KeyValueStorage;

    /** The storage key for the persisted preferences. Defaults to `formatPreferences`. */
    readonly storageKey?: string;

    /** Receives a failed read, unreadable stored preferences or a listener throw; a throwing sink is ignored. */
    readonly onError?: (error: unknown) => void;
}

/**
 * Holds and persists the clock and numeric date preferences as one snapshot.
 *
 * Reading never repairs storage: a stored value this version does not know
 * reads as `auto` and, with any unknown key, survives an update of another
 * preference. External storage changes are not observed.
 */
export class FormatPreferencesService {
    /** Backing store for the persisted preferences. */
    readonly #storage: KeyValueStorage;

    /** The resolved storage key for the persisted preferences. */
    readonly #storageKey: string;

    /** The registered change listeners. */
    readonly #listeners: SubscriberList<FormatPreferences>;

    /** Receives a contained failure. */
    readonly #onError: (error: unknown) => void;

    /** The stored object as last read or written, unknown keys and values included. */
    #stored: Record<string, unknown>;

    /** The current preferences. */
    #preferences: FormatPreferences;

    constructor(options: FormatPreferencesServiceOptions) {
        this.#storage = options.storage;
        this.#storageKey = options.storageKey ?? FORMAT_PREFERENCES_STORAGE_KEY;
        this.#onError = options.onError ?? (() => undefined);
        this.#listeners = new SubscriberList(this.#onError);
        this.#stored = this.#read();
        this.#preferences = present(this.#stored);
    }

    /**
     * The current preferences, frozen.
     */
    preferences(): FormatPreferences {
        return this.#preferences;
    }

    /**
     * Persist the given preferences, leaving the others as they are, and notify
     * listeners when the preferences changed. An empty patch does nothing. An
     * invalid patch or a failing write throws before any state changes.
     *
     * @throws {I18nError} when the patch is not an object of known preferences
     * with supported values
     */
    update(patch: Partial<FormatPreferences>): void {
        const accepted = accept(patch);

        if (Object.keys(accepted).length === 0) {
            return;
        }

        const stored = Object.assign(blank(), this.#stored, accepted);

        this.#storage.set(this.#storageKey, JSON.stringify(stored));
        this.#stored = stored;

        const preferences = present(stored);

        if (!isSame(preferences, this.#preferences)) {
            this.#preferences = preferences;
            this.#listeners.emit(preferences);
        }
    }

    /**
     * Subscribe to preference changes. Every call is its own registration,
     * removed only by its own unsubscribe. A change made from inside a listener
     * is delivered once the current delivery has finished.
     *
     * @returns a function that removes this registration
     */
    subscribe(listener: FormatPreferencesListener): () => void {
        return this.#listeners.add(listener);
    }

    /**
     * Read the stored object, or an empty one when absent, empty or unusable.
     */
    #read(): Record<string, unknown> {
        let text: string | null;

        try {
            text = this.#storage.get(this.#storageKey);
        } catch (error) {
            this.#report(error);

            return blank();
        }

        if (text === null || text === '') {
            return blank();
        }

        let parsed: unknown;

        try {
            parsed = JSON.parse(text);
        } catch (error) {
            this.#report(new I18nError('Stored format preferences are not valid JSON', { cause: error }));

            return blank();
        }

        if (!isRecord(parsed)) {
            this.#report(new I18nError('Stored format preferences are not an object'));

            return blank();
        }

        return Object.assign(blank(), parsed);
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

/**
 * An object with no prototype, so a stored `__proto__` key stays plain data.
 */
function blank(): Record<string, unknown> {
    return Object.create(null) as Record<string, unknown>;
}

/**
 * Validate a patch and copy its own known preferences.
 */
function accept(patch: unknown): Record<string, unknown> {
    if (!isRecord(patch)) {
        throw new I18nError('Format preferences must be an object');
    }

    const accepted = blank();

    for (const [key, value] of Object.entries(patch)) {
        if (key === 'hourCycle' && isHourCyclePreference(value)) {
            accepted[key] = value;
        } else if (key === 'numericDate' && isNumericDatePreference(value)) {
            accepted[key] = copyNumericDate(value);
        } else {
            throw new I18nError(`Format preference "${key}" is unknown or has an unsupported value`);
        }
    }

    return accepted;
}

/**
 * The preferences a stored object holds, reading anything unknown as `auto`.
 */
function present(stored: Record<string, unknown>): FormatPreferences {
    const hourCycle = stored['hourCycle'];
    const numericDate = stored['numericDate'];

    return Object.freeze({
        hourCycle: isHourCyclePreference(hourCycle) ? hourCycle : 'auto',
        numericDate: isNumericDatePreference(numericDate) ? Object.freeze(copyNumericDate(numericDate)) : 'auto',
    });
}

/**
 * Copy a numeric date preference, detaching an explicit format from its owner.
 */
function copyNumericDate(preference: NumericDatePreference): NumericDatePreference {
    return preference === 'auto' ? preference : { order: preference.order, separator: preference.separator };
}

/**
 * Determine whether two snapshots hold the same preferences.
 */
function isSame(a: FormatPreferences, b: FormatPreferences): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}
