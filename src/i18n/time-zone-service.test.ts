/**
 * Unit tests for time-zone-service.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it, vi } from 'vitest';

import { I18nError } from './i18n-error';
import { TimeZoneService } from './time-zone-service';
import type { SystemTimeZoneSource } from './time-zone-service';
import { MemoryStorage } from '../storage/memory-storage';

/** A controllable device zone source that counts subscriptions. */
interface StubSource extends SystemTimeZoneSource {
    /** The zone the device reports, or an error the read throws. */
    zone: string | Error;

    /** How many times subscribe() was called. */
    subscribeCount: number;

    /** How many times a subscription was torn down. */
    unsubscribeCount: number;

    /**
     * Signal the current subscriber that the zone may have changed.
     */
    fireChange(): void;
}

/**
 * Build a stub device zone source.
 */
function makeSource(zone: string | Error): StubSource {
    let cb: (() => void) | null = null;

    const source: StubSource = {
        zone,
        subscribeCount: 0,
        unsubscribeCount: 0,
        timeZone() {
            if (source.zone instanceof Error) {
                throw source.zone;
            }

            return source.zone;
        },
        subscribe(handler) {
            source.subscribeCount += 1;
            cb = handler;

            return () => {
                source.unsubscribeCount += 1;
                cb = null;
            };
        },
        fireChange() {
            cb?.();
        },
    };

    return source;
}

/** Options shaping the service under test. */
interface ServiceOptions {
    /** The zone the device starts in, or an error its read throws. */
    readonly zone?: string | Error;

    /** A preference already persisted before the service is built. */
    readonly initialStored?: string;

    /** The storage key the preference is persisted under. */
    readonly storageKey?: string;

    /** The storage to persist to, when a test needs to prepare it. */
    readonly storage?: MemoryStorage;

    /** The sink for contained failures. */
    readonly onError?: (error: unknown) => void;
}

/** The service under test and its collaborators. */
interface ServiceFixture {
    /** The time-zone service. */
    readonly service: TimeZoneService;

    /** The storage the service persists to. */
    readonly storage: MemoryStorage;

    /** The stub device source. */
    readonly source: StubSource;
}

/**
 * Build a time-zone service over stub collaborators.
 */
function makeService(options?: ServiceOptions): ServiceFixture {
    const storage = options?.storage ?? new MemoryStorage();

    if (options?.initialStored !== undefined) {
        storage.set(options.storageKey ?? 'timeZone', options.initialStored);
    }

    const source = makeSource(options?.zone ?? 'Europe/London');

    const service = new TimeZoneService({
        storage,
        source,
        ...(options?.storageKey !== undefined ? { storageKey: options.storageKey } : {}),
        ...(options?.onError !== undefined ? { onError: options.onError } : {}),
    });

    return { service, storage, source };
}

describe('TimeZoneService', () => {
    describe('preference', () => {
        it('defaults to system when storage is empty', () => {
            expect(makeService().service.preference()).toBe('system');
        });

        it('returns a stored system preference', () => {
            expect(makeService({ initialStored: 'system' }).service.preference()).toBe('system');
        });

        it('returns a stored zone exactly as written', () => {
            expect(makeService({ initialStored: 'asia/tokyo' }).service.preference()).toBe('asia/tokyo');
        });

        it('treats an empty stored value as system', () => {
            expect(makeService({ initialStored: '' }).service.preference()).toBe('system');
        });

        it('keeps a stored zone the runtime cannot use, in state and in storage', () => {
            const onError = vi.fn();
            const { service, storage } = makeService({ initialStored: 'Mars/Olympus_Mons', onError });

            expect(service.preference()).toBe('Mars/Olympus_Mons');
            expect(service.resolved()).toBe('Europe/London');
            expect(storage.get('timeZone')).toBe('Mars/Olympus_Mons');
            expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(I18nError));
        });

        it('falls back to system and reports when the storage read throws', () => {
            const error = new Error('storage unavailable');
            const storage = new MemoryStorage();
            const onError = vi.fn();

            vi.spyOn(storage, 'get').mockImplementation(() => {
                throw error;
            });

            const { service } = makeService({ storage, onError });

            expect(service.preference()).toBe('system');
            expect(service.resolved()).toBe('Europe/London');
            expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        });

        it.each([
            ['no sink', undefined],
            [
                'a throwing sink',
                () => {
                    throw new Error('sink failed');
                },
            ],
        ])('survives a throwing storage read with %s', (_, onError) => {
            const storage = new MemoryStorage();

            vi.spyOn(storage, 'get').mockImplementation(() => {
                throw new Error('storage unavailable');
            });

            expect(makeService({ storage, ...(onError === undefined ? {} : { onError }) }).service.preference()).toBe(
                'system',
            );
        });
    });

    describe('resolved', () => {
        it('resolves system to the device zone as the runtime names it', () => {
            expect(makeService({ zone: 'america/new_york' }).service.resolved()).toBe('America/New_York');
        });

        it('resolves an explicit zone over the device zone', () => {
            expect(makeService({ initialStored: 'asia/tokyo', zone: 'Europe/Paris' }).service.resolved()).toBe(
                'Asia/Tokyo',
            );
        });

        it('falls back to UTC and reports when the source throws', () => {
            const error = new Error('no zone');
            const onError = vi.fn();

            expect(makeService({ zone: error, onError }).service.resolved()).toBe('UTC');
            expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        });

        it('falls back to UTC and reports when the source returns a numeric offset', () => {
            const onError = vi.fn();

            expect(makeService({ zone: '+01:00', onError }).service.resolved()).toBe('UTC');
            expect(onError).toHaveBeenCalledExactlyOnceWith(expect.any(I18nError));
        });

        it('falls back to UTC for an unusable stored zone when the source also fails', () => {
            const onError = vi.fn();

            expect(makeService({ initialStored: 'Mars/Olympus_Mons', zone: '', onError }).service.resolved()).toBe(
                'UTC',
            );
            expect(onError).toHaveBeenCalledTimes(2);
        });

        it('never reads the source under a usable explicit zone', () => {
            const { source, service } = makeService({ initialStored: 'Asia/Tokyo' });
            const read = vi.spyOn(source, 'timeZone');

            service.refresh();

            expect(read).not.toHaveBeenCalled();
        });
    });

    describe('start', () => {
        it('subscribes to the source exactly once when called twice', () => {
            const { service, source } = makeService();

            service.start();
            service.start();

            expect(source.subscribeCount).toBe(1);
        });

        it('does not notify when the device zone is unchanged since construction', () => {
            const { service } = makeService();
            const listener = vi.fn();

            service.subscribe(listener);
            service.start();

            expect(listener).not.toHaveBeenCalled();
        });

        it('notifies once when the device zone changed since construction', () => {
            const { service, source } = makeService();
            const listener = vi.fn();

            service.subscribe(listener);
            source.zone = 'Asia/Tokyo';
            service.start();

            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'system');
        });

        it('notifies once when the source signals during its own subscription', () => {
            const { service, source } = makeService();
            const listener = vi.fn();
            const subscribe = source.subscribe.bind(source);

            vi.spyOn(source, 'subscribe').mockImplementationOnce(handler => {
                source.zone = 'Asia/Tokyo';
                handler();

                return subscribe(handler);
            });
            service.subscribe(listener);
            service.start();

            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'system');
        });

        it('commits nothing when the source signals and then throws during subscription', () => {
            const error = new Error('subscribe failed');
            const { service, source } = makeService();
            const listener = vi.fn();

            vi.spyOn(source, 'subscribe').mockImplementationOnce(handler => {
                source.zone = 'Asia/Tokyo';
                handler();

                throw error;
            });
            service.subscribe(listener);

            expect(() => service.start()).toThrow(error);
            expect(service.resolved()).toBe('Europe/London');
            expect(listener).not.toHaveBeenCalled();
        });

        it('honours a dispose from a listener notified as it starts', () => {
            const { service, source } = makeService();
            const subscribe = source.subscribe.bind(source);
            const handlers: (() => void)[] = [];

            vi.spyOn(source, 'subscribe').mockImplementationOnce(cb => {
                handlers.push(cb);
                source.zone = 'Asia/Tokyo';
                cb();

                return subscribe(cb);
            });
            service.subscribe(() => {
                service.dispose();
            });
            service.start();
            source.zone = 'Europe/Paris';
            handlers[0]?.();

            expect(source.unsubscribeCount).toBe(1);
            expect(service.resolved()).toBe('Asia/Tokyo');
        });

        it('ignores a signal from a subscription it has since replaced', () => {
            const { service, source } = makeService();
            const handlers: (() => void)[] = [];
            const subscribe = source.subscribe.bind(source);

            vi.spyOn(source, 'subscribe').mockImplementation(cb => {
                handlers.push(cb);

                return subscribe(cb);
            });
            service.start();
            service.dispose();
            service.start();
            source.zone = 'Asia/Tokyo';
            handlers[0]?.();

            expect(service.resolved()).toBe('Europe/London');

            handlers[1]?.();

            expect(service.resolved()).toBe('Asia/Tokyo');
        });

        it('commits nothing when the subscription throws, so a retry notifies', () => {
            const error = new Error('subscribe failed');
            const { service, source } = makeService();
            const listener = vi.fn();

            vi.spyOn(source, 'subscribe').mockImplementationOnce(() => {
                throw error;
            });
            service.subscribe(listener);
            source.zone = 'Asia/Tokyo';

            expect(() => service.start()).toThrow(error);
            expect(service.resolved()).toBe('Europe/London');
            expect(listener).not.toHaveBeenCalled();

            service.start();

            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'system');
        });

        it('follows device zone changes under system', () => {
            const { service, source } = makeService();
            const listener = vi.fn();

            service.start();
            service.subscribe(listener);
            source.zone = 'Asia/Tokyo';
            source.fireChange();

            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'system');
        });

        it('ignores device zone changes under a usable explicit zone', () => {
            const { service, source } = makeService({ initialStored: 'Europe/Paris' });
            const listener = vi.fn();

            service.start();
            service.subscribe(listener);
            source.zone = 'Asia/Tokyo';
            source.fireChange();

            expect(service.resolved()).toBe('Europe/Paris');
            expect(listener).not.toHaveBeenCalled();
        });

        it('follows device zone changes under an unusable explicit zone', () => {
            const { service, source } = makeService({ initialStored: 'Mars/Olympus_Mons' });
            const listener = vi.fn();

            service.start();
            service.subscribe(listener);
            source.zone = 'Asia/Tokyo';
            source.fireChange();

            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'Mars/Olympus_Mons');
        });

        it('subscribes again after dispose', () => {
            const { service, source } = makeService();

            service.start();
            service.dispose();
            service.start();

            expect(source.subscribeCount).toBe(2);
            expect(source.unsubscribeCount).toBe(1);
        });
    });

    describe('refresh', () => {
        it('re-reads the device zone without being started', () => {
            const { service, source } = makeService();
            const listener = vi.fn();

            service.subscribe(listener);
            source.zone = 'Asia/Tokyo';
            service.refresh();

            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'system');
        });

        it('does not notify when the device zone is unchanged', () => {
            const { service } = makeService();
            const listener = vi.fn();

            service.subscribe(listener);
            service.refresh();

            expect(listener).not.toHaveBeenCalled();
        });

        it('does not re-read the stored preference', () => {
            const { service, storage } = makeService();

            storage.set('timeZone', 'Asia/Tokyo');
            service.refresh();

            expect(service.preference()).toBe('system');
            expect(service.resolved()).toBe('Europe/London');
        });

        it('keeps a preference set from onError while resolving a failed source', () => {
            const listener = vi.fn();
            let current: TimeZoneService | null = null;
            const { service, source } = makeService({
                onError: vi.fn(() => {
                    current?.setPreference('Asia/Tokyo');
                }),
            });

            current = service;
            service.subscribe(listener);
            source.zone = new Error('no zone');
            service.refresh();

            expect(service.preference()).toBe('Asia/Tokyo');
            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'Asia/Tokyo');
        });

        it.each([
            ['Asia/Tokyo', 'UTC', [['UTC', 'system']]],
            ['UTC', 'UTC', [['UTC', 'system']]],
        ])(
            'settles a change to system from %s when onError refreshes against a failed source',
            (initialStored, resolved, calls) => {
                const listener = vi.fn();
                let current: TimeZoneService | null = null;
                const { service, source, storage } = makeService({
                    initialStored,
                    onError: vi.fn(() => {
                        current?.refresh();
                    }),
                });

                current = service;
                service.subscribe(listener);
                source.zone = new Error('no zone');
                service.setPreference('system');

                expect(storage.get('timeZone')).toBe('system');
                expect(service.preference()).toBe('system');
                expect(service.resolved()).toBe(resolved);
                expect(listener.mock.calls).toStrictEqual(calls);
            },
        );

        it('reports a continuing source failure once, and again after it recovers', () => {
            const error = new Error('no zone');
            const onError = vi.fn();
            const listener = vi.fn();
            const { service, source } = makeService({ zone: error, onError });

            service.subscribe(listener);
            service.refresh();
            service.refresh();

            expect(onError).toHaveBeenCalledExactlyOnceWith(error);
            expect(listener).not.toHaveBeenCalled();

            source.zone = 'Asia/Tokyo';
            service.refresh();

            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'system');

            source.zone = error;
            service.refresh();

            expect(onError).toHaveBeenCalledTimes(2);
            expect(service.resolved()).toBe('UTC');
            expect(listener).toHaveBeenLastCalledWith('UTC', 'system');
        });
    });

    describe('setPreference', () => {
        it('persists an explicit zone as given and notifies with the runtime id', () => {
            const { service, storage } = makeService();
            const listener = vi.fn();

            service.subscribe(listener);
            service.setPreference('asia/tokyo');

            expect(storage.get('timeZone')).toBe('asia/tokyo');
            expect(service.preference()).toBe('asia/tokyo');
            expect(service.resolved()).toBe('Asia/Tokyo');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'asia/tokyo');
        });

        it('persists system as intent and resolves it to the device zone', () => {
            const { service, storage } = makeService({ initialStored: 'Asia/Tokyo' });
            const listener = vi.fn();

            service.subscribe(listener);
            service.setPreference('system');

            expect(storage.get('timeZone')).toBe('system');
            expect(service.resolved()).toBe('Europe/London');
            expect(listener).toHaveBeenCalledExactlyOnceWith('Europe/London', 'system');
        });

        it('notifies when only the preference changes', () => {
            const { service } = makeService();
            const listener = vi.fn();

            service.subscribe(listener);
            service.setPreference('Europe/London');

            expect(listener).toHaveBeenCalledExactlyOnceWith('Europe/London', 'Europe/London');
        });

        it('persists but does not notify an unchanged preference', () => {
            const { service, storage } = makeService({ initialStored: 'Asia/Tokyo' });
            const listener = vi.fn();
            const write = vi.spyOn(storage, 'set');

            service.subscribe(listener);
            service.setPreference('Asia/Tokyo');

            expect(write).toHaveBeenCalledExactlyOnceWith('timeZone', 'Asia/Tokyo');
            expect(listener).not.toHaveBeenCalled();
        });

        it('replaces an unusable stored zone, stopping device zone tracking', () => {
            const { service, source } = makeService({ initialStored: 'Mars/Olympus_Mons' });

            service.start();
            service.setPreference('Europe/Paris');
            source.zone = 'Asia/Tokyo';
            source.fireChange();

            expect(service.resolved()).toBe('Europe/Paris');
        });

        it.each(['+01:00', 'Mars/Olympus_Mons', ''])(
            'throws for %j before writing, changing state or reporting',
            zone => {
                const onError = vi.fn();
                const { service, storage } = makeService({ initialStored: 'Asia/Tokyo', onError });
                const listener = vi.fn();

                service.subscribe(listener);

                expect(() => service.setPreference(zone)).toThrow(I18nError);
                expect(storage.get('timeZone')).toBe('Asia/Tokyo');
                expect(service.preference()).toBe('Asia/Tokyo');
                expect(listener).not.toHaveBeenCalled();
                expect(onError).not.toHaveBeenCalled();
            },
        );

        it('throws a failing write before changing state', () => {
            const error = new Error('quota exceeded');
            const { service, storage } = makeService();
            const listener = vi.fn();

            vi.spyOn(storage, 'set').mockImplementation(() => {
                throw error;
            });
            service.subscribe(listener);

            expect(() => service.setPreference('Asia/Tokyo')).toThrow(error);
            expect(service.preference()).toBe('system');
            expect(service.resolved()).toBe('Europe/London');
            expect(listener).not.toHaveBeenCalled();
        });

        it('writes and reads back under a custom storage key', () => {
            const storage = new MemoryStorage();

            makeService({ storage, storageKey: 'ns.timeZone' }).service.setPreference('Asia/Tokyo');

            expect(storage.get('ns.timeZone')).toBe('Asia/Tokyo');
            expect(storage.get('timeZone')).toBeNull();
            expect(makeService({ storage, storageKey: 'ns.timeZone' }).service.preference()).toBe('Asia/Tokyo');
        });
    });

    describe('subscribe', () => {
        it('stops notifying once unsubscribed', () => {
            const { service } = makeService();
            const listener = vi.fn();

            service.subscribe(listener)();
            service.setPreference('Asia/Tokyo');

            expect(listener).not.toHaveBeenCalled();
        });

        it('passes a throwing listener to onError and still notifies the rest', () => {
            const error = new Error('listener failed');
            const onError = vi.fn();
            const { service } = makeService({ onError });
            const after = vi.fn();

            service.subscribe(() => {
                throw error;
            });
            service.subscribe(after);
            service.setPreference('Asia/Tokyo');

            expect(onError).toHaveBeenCalledExactlyOnceWith(error);
            expect(after).toHaveBeenCalledExactlyOnceWith('Asia/Tokyo', 'Asia/Tokyo');
        });

        it('delivers a change made from a listener after the current delivery', () => {
            const { service } = makeService();
            const calls: string[] = [];

            service.subscribe(resolved => {
                calls.push(`first:${resolved}`);

                if (resolved === 'Asia/Tokyo') {
                    service.setPreference('Europe/Paris');
                }
            });
            service.subscribe(resolved => {
                calls.push(`second:${resolved}`);
            });
            service.setPreference('Asia/Tokyo');

            expect(calls).toStrictEqual([
                'first:Asia/Tokyo',
                'second:Asia/Tokyo',
                'first:Europe/Paris',
                'second:Europe/Paris',
            ]);
        });
    });

    describe('dispose', () => {
        it('stops following device zone changes', () => {
            const { service, source } = makeService();
            const listener = vi.fn();

            service.start();
            service.subscribe(listener);
            service.dispose();
            source.zone = 'Asia/Tokyo';
            source.fireChange();

            expect(source.unsubscribeCount).toBe(1);
            expect(listener).not.toHaveBeenCalled();
        });

        it('is idempotent and safe before start', () => {
            const { service, source } = makeService();

            service.dispose();
            service.start();
            service.dispose();
            service.dispose();

            expect(source.unsubscribeCount).toBe(1);
        });

        it('leaves the service stopped when the unsubscribe throws', () => {
            const error = new Error('unsubscribe failed');
            const { service, source } = makeService();

            vi.spyOn(source, 'subscribe').mockImplementationOnce(() => () => {
                throw error;
            });
            service.start();

            expect(() => service.dispose()).toThrow(error);

            service.start();

            expect(source.subscribeCount).toBe(1);
            expect(vi.mocked(source.subscribe)).toHaveBeenCalledTimes(2);
        });
    });
});
