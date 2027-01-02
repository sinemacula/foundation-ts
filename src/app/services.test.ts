/**
 * Unit tests for the base application service singletons.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';

import {
    analytics,
    api,
    appConfig,
    appConfigRepository,
    appStorage,
    colorScheme,
    confirmDialogs,
    featureFlags,
    installAnalytics,
    installApi,
    installColorScheme,
    installConfig,
    installConfirm,
    installFeatureFlags,
    installLogger,
    installRealtime,
    installReporting,
    installStorage,
    installTimeZone,
    installFormatPreferences,
    installToasts,
    logger,
    realtime,
    reporting,
    resetFoundationServices,
    timeZone,
    formatPreferences,
    toasts,
} from './services';
import * as services from './services';
import type { Confirmer } from '../notifications/confirmer';
import type { Toaster } from '../notifications/toaster';
import { NullAnalyticsTracker } from '../analytics/null-analytics-tracker';
import type { DeepReadonly } from '../config/config-repository';
import { ConfigRepository } from '../config/config-repository';
import { StaticFeatureFlags } from '../feature-flags/static-feature-flags';
import type { HttpClient } from '../http/http-client';
import type { FormatPreferencesService } from '../i18n/format-preferences-service';
import type { TimeZoneService } from '../i18n/time-zone-service';
import { NullLogger } from '../logging/null-logger';
import type { RealtimeConnection } from '../realtime/realtime-connection';
import { NullErrorReporter } from '../reporting/null-error-reporter';
import { MemoryStorage } from '../storage/memory-storage';
import type { ColorSchemeService } from '../theme/color-scheme-service';
import type { FoundationConfig } from './foundation-config';

/** Build an HTTP client stand-in that fails loudly if any method is invoked. */
function createHttpClientStub(): HttpClient {
    /**
     * Reject every call, since the stub must never be used.
     */
    const fail = (): Promise<never> => Promise.reject(new Error('not implemented'));

    return {
        get: fail,
        post: fail,
        put: fail,
        patch: fail,
        delete: fail,
        send: fail,
        download: fail,
        downloadResponse: fail,
    };
}

/** Build an inert Toaster stand-in. */
function createToasterStub(): Toaster {
    return { error: () => 'id', information: () => 'id' };
}

/** Build an inert Confirmer stand-in. */
function createConfirmerStub(): Confirmer {
    return { confirm: () => Promise.resolve(true) };
}

/** Build an inert colour-scheme service stand-in. */
function createColorSchemeStub(): ColorSchemeService {
    return { dispose: () => undefined } as unknown as ColorSchemeService;
}

/** Build an inert time-zone service stand-in. */
function createTimeZoneStub(): TimeZoneService {
    return { dispose: () => undefined } as unknown as TimeZoneService;
}

/** Build an inert format preferences service stand-in. */
function createFormatPreferencesStub(): FormatPreferencesService {
    return { preferences: () => undefined } as unknown as FormatPreferencesService;
}

/** Build an inert realtime connection stand-in. */
function createRealtimeConnectionStub(): RealtimeConnection {
    return {
        state: 'idle',
        connect: () => undefined,
        disconnect: () => undefined,
        on: () => () => undefined,
        onStateChange: () => () => undefined,
    };
}

/** Application settings carrying only a name. */
interface NamedApp {
    /** The application name. */
    readonly name: string;
}

/** Application settings carrying a name and a version. */
interface VersionedApp extends NamedApp {
    /** The application version. */
    readonly version: string;
}

/** A configuration tree holding named application settings. */
interface NamedAppConfig {
    /** The application settings. */
    readonly app: NamedApp;
}

/** A configuration tree holding versioned application settings. */
interface VersionedAppConfig {
    /** The application settings. */
    readonly app: VersionedApp;
}

/** An application configuration declared as an interface. */
interface InterfaceAppConfig extends FoundationConfig {
    /** Application-specific support settings. */
    readonly support: {
        /** The support contact address. */
        readonly email: string;
    };
}

/** An application configuration declared as a type alias. */
type AliasAppConfig = FoundationConfig & {
    /** Application-specific support settings. */
    readonly support: {
        /** The support contact address. */
        readonly email: string;
    };
};

/** One service accessor and how to install what it resolves. */
interface ServiceCase {
    /** The accessor's name, for the test title. */
    readonly accessorName: string;

    /** The module's install function for this service. */
    readonly installer: (instance: never) => void;

    /** The error message the accessor throws before install. */
    readonly message: string;

    /** Install the service the accessor resolves. */
    readonly install: () => unknown;

    /** Resolve the service through its accessor. */
    readonly accessor: () => unknown;
}

/**
 * Build an interface-declared application configuration fixture.
 */
function createAppConfig(): InterfaceAppConfig {
    return {
        api: { baseUrl: 'https://api.example.com', timeout: 30_000 },
        app: { name: 'Test App', environment: 'production', version: '1.0.0' },
        featureFlags: { flags: {} },
        locales: { default: 'en-GB', enabled: ['en-GB'], supported: { 'en-GB': { direction: 'ltr' } } },
        support: { email: 'support@example.com' },
    };
}

const serviceCases: readonly ServiceCase[] = [
    {
        accessorName: 'appConfigRepository',
        installer: installConfig,
        message: 'configuration accessed before initialisation',
        install: () => {
            const repository = new ConfigRepository({ app: { name: 'playground' } });

            installConfig(repository);

            return repository;
        },
        accessor: () => appConfigRepository(),
    },
    {
        accessorName: 'api',
        installer: installApi,
        message: 'http client accessed before initialisation',
        install: () => {
            const client = createHttpClientStub();

            installApi(client);

            return client;
        },
        accessor: api,
    },
    {
        accessorName: 'appStorage',
        installer: installStorage,
        message: 'application storage accessed before initialisation',
        install: () => {
            const storage = new MemoryStorage();

            installStorage(storage);

            return storage;
        },
        accessor: appStorage,
    },
    {
        accessorName: 'toasts',
        installer: installToasts,
        message: 'toast service accessed before initialisation',
        install: () => {
            const service = createToasterStub();

            installToasts(service);

            return service;
        },
        accessor: toasts,
    },
    {
        accessorName: 'confirmDialogs',
        installer: installConfirm,
        message: 'confirmation dialog service accessed before initialisation',
        install: () => {
            const service = createConfirmerStub();

            installConfirm(service);

            return service;
        },
        accessor: confirmDialogs,
    },
    {
        accessorName: 'reporting',
        installer: installReporting,
        message: 'error reporter accessed before initialisation',
        install: () => {
            const reporter = new NullErrorReporter();

            installReporting(reporter);

            return reporter;
        },
        accessor: reporting,
    },
    {
        accessorName: 'analytics',
        installer: installAnalytics,
        message: 'analytics tracker accessed before initialisation',
        install: () => {
            const tracker = new NullAnalyticsTracker();

            installAnalytics(tracker);

            return tracker;
        },
        accessor: analytics,
    },
    {
        accessorName: 'logger',
        installer: installLogger,
        message: 'logger accessed before initialisation',
        install: () => {
            const instance = new NullLogger();

            installLogger(instance);

            return instance;
        },
        accessor: logger,
    },
    {
        accessorName: 'featureFlags',
        installer: installFeatureFlags,
        message: 'feature-flag adapter accessed before initialisation',
        install: () => {
            const flags = new StaticFeatureFlags({ beta: true });

            installFeatureFlags(flags);

            return flags;
        },
        accessor: featureFlags,
    },
    {
        accessorName: 'colorScheme',
        installer: installColorScheme,
        message: 'colour scheme service accessed before initialisation',
        install: () => {
            const service = createColorSchemeStub();

            installColorScheme(service);

            return service;
        },
        accessor: colorScheme,
    },
    {
        accessorName: 'timeZone',
        installer: installTimeZone,
        message: 'time zone service accessed before initialisation',
        install: () => {
            const service = createTimeZoneStub();

            installTimeZone(service);

            return service;
        },
        accessor: timeZone,
    },
    {
        accessorName: 'formatPreferences',
        installer: installFormatPreferences,
        message: 'format preferences service accessed before initialisation',
        install: () => {
            const service = createFormatPreferencesStub();

            installFormatPreferences(service);

            return service;
        },
        accessor: formatPreferences,
    },
    {
        accessorName: 'realtime',
        installer: installRealtime,
        message: 'realtime connection accessed before initialisation',
        install: () => {
            const connection = createRealtimeConnectionStub();

            installRealtime(connection);

            return connection;
        },
        accessor: realtime,
    },
];

describe('foundation services', () => {
    afterEach(() => {
        resetFoundationServices();
    });

    for (const serviceCase of serviceCases) {
        it(`${serviceCase.accessorName}() throws its exact message before install`, () => {
            expect(() => serviceCase.accessor()).toThrow(serviceCase.message);
        });

        it(`${serviceCase.accessorName}() resolves the exact installed instance`, () => {
            const instance = serviceCase.install();

            expect(serviceCase.accessor()).toBe(instance);
        });
    }

    it('covers every install function the module exports', () => {
        const exported = Object.entries(services)
            .filter(([name]) => name.startsWith('install'))
            .map(([, installer]) => installer);

        expect(new Set(serviceCases.map(({ installer }) => installer))).toStrictEqual(new Set(exported));
    });

    it('keeps every other accessor uninstalled when one service is installed', () => {
        for (const installed of serviceCases) {
            const instance = installed.install();

            for (const other of serviceCases) {
                if (other === installed) {
                    expect(other.accessor()).toBe(instance);
                } else {
                    expect(() => other.accessor()).toThrow(other.message);
                }
            }

            resetFoundationServices();
        }
    });

    it('resets every holder through resetFoundationServices', () => {
        for (const serviceCase of serviceCases) {
            serviceCase.install();
        }

        for (const serviceCase of serviceCases) {
            expect(() => serviceCase.accessor()).not.toThrow();
        }

        resetFoundationServices();

        for (const serviceCase of serviceCases) {
            expect(() => serviceCase.accessor()).toThrow(serviceCase.message);
        }
    });

    it('resolves a freshly installed instance after a reset', () => {
        installApi(createHttpClientStub());
        resetFoundationServices();

        const replacement = createHttpClientStub();

        installApi(replacement);

        expect(api()).toBe(replacement);
    });

    describe('appConfig', () => {
        it('throws the configuration message before install', () => {
            expect(() => appConfig()).toThrow('configuration accessed before initialisation');
        });

        it('returns the exact frozen tree held by the repository', () => {
            const repository = new ConfigRepository({ app: { name: 'playground', version: '1.2.3' } });

            installConfig(repository);

            expect(appConfig()).toBe(repository.all());
        });

        it('returns a deep-frozen tree', () => {
            installConfig(new ConfigRepository({ app: { name: 'playground' } }));

            const tree = appConfig<NamedAppConfig>();

            expect(Object.isFrozen(tree)).toBe(true);
            expect(Object.isFrozen(tree.app)).toBe(true);
        });

        it('exposes the configured values through the typed cast', () => {
            installConfig(new ConfigRepository({ app: { name: 'playground', version: '1.2.3' } }));

            const tree = appConfig<VersionedAppConfig>();

            expect(tree.app.name).toBe('playground');
            expect(tree.app.version).toBe('1.2.3');
        });

        it('types the tree as deeply read-only, or unknown without a shape', () => {
            expectTypeOf(appConfig<InterfaceAppConfig>).returns.toEqualTypeOf<DeepReadonly<InterfaceAppConfig>>();
            expectTypeOf(appConfig<InterfaceAppConfig>)
                .returns.toHaveProperty('locales')
                .toHaveProperty('enabled')
                .toEqualTypeOf<readonly string[]>();
            expectTypeOf(appConfig).returns.toBeUnknown();
        });
    });

    describe('appConfigRepository', () => {
        it('resolves dot-notation paths on the installed repository', () => {
            installConfig(new ConfigRepository({ app: { name: 'playground' } }));

            expect(appConfigRepository().get('app.name')).toBe('playground');
            expect(appConfigRepository().get('app.missing', 'fallback')).toBe('fallback');
        });

        it('accepts application configs declared as an interface or a type alias', () => {
            expectTypeOf(appConfigRepository<InterfaceAppConfig>).returns.toEqualTypeOf<
                ConfigRepository<InterfaceAppConfig>
            >();
            expectTypeOf(appConfigRepository<AliasAppConfig>).returns.toEqualTypeOf<ConfigRepository<AliasAppConfig>>();
        });

        it('lets an application repository stand in for an untyped one', () => {
            expectTypeOf<ConfigRepository<InterfaceAppConfig>>().toExtend<ConfigRepository<Record<string, unknown>>>();
            expectTypeOf<ConfigRepository<AliasAppConfig>>().toExtend<ConfigRepository<Record<string, unknown>>>();
            expectTypeOf(installConfig).toBeCallableWith(new ConfigRepository<InterfaceAppConfig>(createAppConfig()));
        });
    });
});
