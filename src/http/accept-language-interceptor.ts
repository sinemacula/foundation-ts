/**
 * Request interceptor sending the active locale as the Accept-Language header.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import type { HttpRequest, RequestInterceptor } from './http-client';

/** The header name, lower-case as the resolved request headers are keyed. */
const ACCEPT_LANGUAGE = 'accept-language';

/** One basic language range, excluding the `*` wildcard. */
const LANGUAGE_RANGE = /^[A-Za-z]{1,8}(?:-[A-Za-z\d]{1,8})*$/;

/**
 * Supplies the active locale, if any.
 */
export interface LocaleProvider {
    /**
     * Resolve the active locale.
     *
     * @returns the locale's language tag, or null when none is active
     */
    getLocale(): string | null;
}

/**
 * Build an interceptor that sends the provider's locale as the Accept-Language
 * header, reading it each time it runs, and leaves a request untouched when it
 * already carries one or the locale is not a single basic language range other
 * than `*`.
 */
export function createAcceptLanguageInterceptor(provider: LocaleProvider): RequestInterceptor {
    return (request: HttpRequest): HttpRequest => {
        if (hasAcceptLanguageHeader(request)) {
            return request;
        }

        const locale: unknown = provider.getLocale();

        if (typeof locale !== 'string' || !LANGUAGE_RANGE.test(locale)) {
            return request;
        }

        return {
            ...request,
            headers: { ...request.headers, [ACCEPT_LANGUAGE]: locale },
        };
    };
}

/**
 * Determine whether a request already carries an Accept-Language header,
 * case-insensitively.
 */
function hasAcceptLanguageHeader(request: HttpRequest): boolean {
    return Object.keys(request.headers).some(key => key.toLowerCase() === ACCEPT_LANGUAGE);
}
