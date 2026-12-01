/**
 * Unit tests for format-preferences-service.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it, vi } from 'vitest';

import type { FormatPreferences, NumericDateFormat } from './format-preferences';
import { FormatPreferencesService } from './format-preferences-service';
import { I18nError } from './i18n-error';
import { MemoryStorage } from '../storage/memory-storage';

const KEY = 'formatPreferences';

/**
 * Build a service over storage seeded with a raw stored value.
 */
function build(stored: string | null = null, onError: (error: unknown) => void = () => undefined) {
    const storage = new MemoryStorage();

    if (stored !== null) {
        storage.set(KEY, stored);
    }

    return { storage, service: new FormatPreferencesService({ storage, onError }) };
}

/**
 * Parse what the service wrote.
 */
function written(storage: MemoryStorage, key: string = KEY): unknown {
    return JSON.parse(storage.get(key) ?? 'null');
}

describe('FormatPreferencesService', () => {
    describe('reading', () => {
        it.each([
            ['nothing is stored', null],
            ['an empty string is stored', ''],
        ])('uses auto for both when %s', (_, stored) => {
            const onError = vi.fn();
            const { service } = build(stored, onError);

            expect(service.preferences()).toEqual({ hourCycle: 'auto', numericDate: 'auto' });
            expect(onError).not.toHaveBeenCalled();
        });

        it('reads stored preferences', () => {
            const { service } = build(
                JSON.stringify({ hourCycle: 'h23', numericDate: { order: 'ymd', separator: '-' } }),
            );

            expect(service.preferences()).toEqual({ hourCycle: 'h23', numericDate: { order: 'ymd', separator: '-' } });
        });

        it('returns a deeply frozen snapshot', () => {
            const { service } = build(JSON.stringify({ numericDate: { order: 'dmy', separator: '.' } }));
            const preferences = service.preferences();

            expect(Object.isFrozen(preferences)).toBe(true);
            expect(Object.isFrozen(preferences.numericDate)).toBe(true);
        });

        it('reads a missing field as auto', () => {
            const { service } = build(JSON.stringify({ hourCycle: 'h12' }));

            expect(service.preferences()).toEqual({ hourCycle: 'h12', numericDate: 'auto' });
        });

        it('reads unknown values as auto without reporting or repairing them', () => {
            const onError = vi.fn();
            const raw = JSON.stringify({ hourCycle: 'h24', numericDate: { order: 'ydm', separator: '/' } });
            const { service, storage } = build(raw, onError);

            expect(service.preferences()).toEqual({ hourCycle: 'auto', numericDate: 'auto' });
            expect(onError).not.toHaveBeenCalled();
            expect(storage.get(KEY)).toBe(raw);
        });

        it('ignores inherited stored values', () => {
            const { service } = build('{"__proto__":{"hourCycle":"h23"}}');

            expect(service.preferences().hourCycle).toBe('auto');
        });

        it.each([
            ['invalid JSON', '{', 'Stored format preferences are not valid JSON'],
            ['null', 'null', 'Stored format preferences are not an object'],
            ['an array', '["h23"]', 'Stored format preferences are not an object'],
            ['a string', '"h23"', 'Stored format preferences are not an object'],
        ])('uses auto and reports %s, leaving it stored', (_, raw, message) => {
            const onError = vi.fn();
            const { service, storage } = build(raw, onError);

            expect(service.preferences()).toEqual({ hourCycle: 'auto', numericDate: 'auto' });
            expect(onError).toHaveBeenCalledOnce();
            expect(onError.mock.calls[0]?.[0]).toBeInstanceOf(I18nError);
            expect(onError.mock.calls[0]?.[0]).toHaveProperty('message', message);
            expect(storage.get(KEY)).toBe(raw);
        });

        it('keeps the parse failure as the cause', () => {
            const onError = vi.fn();

            build('{', onError);

            expect(onError.mock.calls[0]?.[0]).toHaveProperty('cause', expect.any(SyntaxError));
        });

        it('uses auto and reports a failing read', () => {
            const error = new Error('read failed');
            const onError = vi.fn();
            const storage = new MemoryStorage();

            vi.spyOn(storage, 'get').mockImplementation(() => {
                throw error;
            });

            const service = new FormatPreferencesService({ storage, onError });

            expect(service.preferences()).toEqual({ hourCycle: 'auto', numericDate: 'auto' });
            expect(onError).toHaveBeenCalledExactlyOnceWith(error);
        });

        it('survives a throwing sink and works without one', () => {
            const storage = new MemoryStorage();

            storage.set(KEY, '{');

            expect(
                () =>
                    new FormatPreferencesService({
                        storage,
                        onError: () => {
                            throw new Error('sink failed');
                        },
                    }),
            ).not.toThrow();
            expect(new FormatPreferencesService({ storage }).preferences().hourCycle).toBe('auto');
        });

        it('reads from a custom key', () => {
            const storage = new MemoryStorage();

            storage.set('prefs', JSON.stringify({ hourCycle: 'h12' }));

            expect(new FormatPreferencesService({ storage, storageKey: 'prefs' }).preferences().hourCycle).toBe('h12');
        });
    });

    describe('update', () => {
        it('persists a partial update and keeps the other preference', () => {
            const { service, storage } = build(JSON.stringify({ hourCycle: 'h23' }));

            service.update({ numericDate: { order: 'dmy', separator: '/' } });

            expect(service.preferences()).toEqual({ hourCycle: 'h23', numericDate: { order: 'dmy', separator: '/' } });
            expect(written(storage)).toEqual({ hourCycle: 'h23', numericDate: { order: 'dmy', separator: '/' } });
        });

        it('writes to a custom key', () => {
            const storage = new MemoryStorage();
            const service = new FormatPreferencesService({ storage, storageKey: 'prefs' });

            service.update({ hourCycle: 'h12' });

            expect(written(storage, 'prefs')).toEqual({ hourCycle: 'h12' });
            expect(storage.get(KEY)).toBeNull();
        });

        it('keeps unknown keys and untouched unknown values', () => {
            const { service, storage } = build(JSON.stringify({ hourCycle: 'h24', weekStart: 1 }));

            service.update({ numericDate: 'auto' });

            expect(written(storage)).toEqual({ hourCycle: 'h24', weekStart: 1, numericDate: 'auto' });
            expect(service.preferences().hourCycle).toBe('auto');
        });

        it('keeps a stored __proto__ key as data', () => {
            const { service, storage } = build('{"__proto__":{"hourCycle":"h23"}}');

            service.update({ hourCycle: 'h12' });

            expect(storage.get(KEY)).toBe('{"__proto__":{"hourCycle":"h23"},"hourCycle":"h12"}');
            expect(service.preferences().hourCycle).toBe('h12');
        });

        it('replaces an unknown value with an explicit auto, without notifying', () => {
            const listener = vi.fn();
            const { service, storage } = build(JSON.stringify({ hourCycle: 'h24' }));

            service.subscribe(listener);
            service.update({ hourCycle: 'auto' });

            expect(written(storage)).toEqual({ hourCycle: 'auto' });
            expect(listener).not.toHaveBeenCalled();
        });

        it('replaces unusable stored preferences on update', () => {
            const { service, storage } = build('{');

            service.update({ hourCycle: 'h23' });

            expect(written(storage)).toEqual({ hourCycle: 'h23' });
        });

        it('does nothing for an empty patch', () => {
            const listener = vi.fn();
            const { service, storage } = build();
            const set = vi.spyOn(storage, 'set');
            const before = service.preferences();

            service.subscribe(listener);
            service.update({});

            expect(set).not.toHaveBeenCalled();
            expect(listener).not.toHaveBeenCalled();
            expect(service.preferences()).toBe(before);
        });

        it('detaches and freezes an explicit date format from the caller', () => {
            const { service } = build();
            const format: NumericDateFormat = { order: 'dmy', separator: '/' };

            service.update({ numericDate: format });
            Reflect.set(format, 'order', 'mdy');

            expect(service.preferences().numericDate).toEqual({ order: 'dmy', separator: '/' });
            expect(Object.isFrozen(service.preferences().numericDate)).toBe(true);
            expect(Object.isFrozen(format)).toBe(false);
        });

        it.each([
            ['an unknown hour cycle', { hourCycle: 'h24' }],
            ['an undefined hour cycle', { hourCycle: undefined }],
            ['an incomplete date format', { numericDate: { order: 'dmy' } }],
            ['an unknown separator', { numericDate: { order: 'dmy', separator: ' ' } }],
            ['an unknown key', { weekStart: 1 }],
            ['an hour cycle as the date format', { numericDate: 'h12' }],
            ['a date format as the hour cycle', { hourCycle: { order: 'dmy', separator: '/' } }],
            ['a valid field beside an invalid one', { hourCycle: 'h23', numericDate: 'locale' }],
        ])('rejects %s before writing', (_, patch) => {
            const { service, storage } = build();
            const set = vi.spyOn(storage, 'set');

            expect(() => service.update(patch as Partial<FormatPreferences>)).toThrow(
                expect.objectContaining({ name: 'I18nError' }) as Error,
            );
            expect(set).not.toHaveBeenCalled();
            expect(service.preferences()).toEqual({ hourCycle: 'auto', numericDate: 'auto' });
        });

        it.each([null, 'h23', ['h23']])('rejects a %s patch', patch => {
            const { service } = build();

            expect(() => service.update(patch as Partial<FormatPreferences>)).toThrow(
                new I18nError('Format preferences must be an object'),
            );
        });

        it('names the rejected key', () => {
            const { service } = build();

            expect(() => service.update({ hourCycle: 'h11' } as unknown as Partial<FormatPreferences>)).toThrow(
                'Format preference "hourCycle" is unknown or has an unsupported value',
            );
        });

        it('ignores inherited patch fields', () => {
            const { service, storage } = build();
            const patch = Object.assign(Object.create({ weekStart: 1 }) as object, { hourCycle: 'h12' as const });

            service.update(patch);

            expect(written(storage)).toEqual({ hourCycle: 'h12' });
        });

        it('throws a failing write and keeps the previous state', () => {
            const listener = vi.fn();
            const { service, storage } = build();
            const error = new Error('write failed');

            vi.spyOn(storage, 'set').mockImplementation(() => {
                throw error;
            });
            service.subscribe(listener);

            expect(() => service.update({ hourCycle: 'h12' })).toThrow(error);
            expect(service.preferences().hourCycle).toBe('auto');
            expect(listener).not.toHaveBeenCalled();

            vi.mocked(storage.set).mockRestore();
            service.update({ numericDate: 'auto' });

            expect(written(storage)).toEqual({ numericDate: 'auto' });
        });
    });

    describe('subscribe', () => {
        it('notifies a changed snapshot', () => {
            const listener = vi.fn();
            const { service } = build();

            service.subscribe(listener);
            service.update({ hourCycle: 'h23' });

            expect(listener).toHaveBeenCalledExactlyOnceWith({ hourCycle: 'h23', numericDate: 'auto' });
            expect(listener.mock.calls[0]?.[0]).toBe(service.preferences());
        });

        it.each([
            ['the same hour cycle', { hourCycle: 'h23' }],
            ['an equal date format', { numericDate: { order: 'dmy', separator: '/' } }],
        ] as const)('keeps the snapshot and stays silent for %s', (_, patch) => {
            const listener = vi.fn();
            const { service } = build(
                JSON.stringify({ hourCycle: 'h23', numericDate: { order: 'dmy', separator: '/' } }),
            );
            const before = service.preferences();

            service.subscribe(listener);
            service.update(patch);

            expect(listener).not.toHaveBeenCalled();
            expect(service.preferences()).toBe(before);
        });

        it.each([
            ['auto to explicit', 'auto', { order: 'dmy', separator: '/' }],
            ['explicit to auto', { order: 'dmy', separator: '/' }, 'auto'],
            ['another order', { order: 'dmy', separator: '/' }, { order: 'mdy', separator: '/' }],
            ['another separator', { order: 'dmy', separator: '/' }, { order: 'dmy', separator: '.' }],
        ] as const)('notifies a date format change from %s', (_, from, to) => {
            const listener = vi.fn();
            const { service } = build(JSON.stringify({ numericDate: from }));

            service.subscribe(listener);
            service.update({ numericDate: to });

            expect(listener).toHaveBeenCalledExactlyOnceWith({ hourCycle: 'auto', numericDate: to });
        });

        it('stops notifying after unsubscribe', () => {
            const listener = vi.fn();
            const { service } = build();

            service.subscribe(listener)();
            service.update({ hourCycle: 'h12' });

            expect(listener).not.toHaveBeenCalled();
        });

        it('reports a throwing listener and still notifies the rest', () => {
            const error = new Error('listener failed');
            const onError = vi.fn();
            const listener = vi.fn();
            const { service } = build(null, onError);

            service.subscribe(() => {
                throw error;
            });
            service.subscribe(listener);
            service.update({ hourCycle: 'h12' });

            expect(onError).toHaveBeenCalledExactlyOnceWith(error);
            expect(listener).toHaveBeenCalledOnce();
        });

        it('delivers a change made from a listener after the current delivery', () => {
            const { service } = build();
            const seen: string[] = [];

            service.subscribe(preferences => {
                seen.push(`a:${preferences.hourCycle}`);

                if (preferences.hourCycle === 'h12') {
                    service.update({ hourCycle: 'h23' });
                }
            });
            service.subscribe(preferences => {
                seen.push(`b:${preferences.hourCycle}`);
            });
            service.update({ hourCycle: 'h12' });

            expect(seen).toEqual(['a:h12', 'b:h12', 'a:h23', 'b:h23']);
            expect(service.preferences().hourCycle).toBe('h23');
        });
    });
});
