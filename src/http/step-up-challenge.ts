/**
 * Recognition of the step-up challenge a refused request carries.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import type { AuthChallenge } from './auth-challenges';
import { parseAuthChallenges } from './auth-challenges';
import { HttpError } from './http-error';

/** What a step-up challenge asks of the person's next authentication. */
export interface StepUpChallenge {
    /** The acceptable authentication context class references, in order of preference; empty when the challenge names none. */
    readonly acrValues: readonly string[];

    /** The most seconds that may have passed since the person last actively authenticated, or null when the challenge gives no valid limit. */
    readonly maxAgeSeconds: number | null;
}

/** The OAuth schemes whose error registry gives the step-up error its meaning. */
const STEP_UP_SCHEMES: ReadonlySet<string> = new Set(['bearer', 'dpop']);

/** A whole number of seconds, in ASCII digits. */
const SECONDS = /^\d+$/u;

/**
 * Read the step-up challenge a refusal carries: a 401 whose WWW-Authenticate
 * header holds a Bearer or DPoP challenge with
 * `error="insufficient_user_authentication"`.
 *
 * @param error - the failure a request rejected with
 * @returns what the first such challenge asks for, or null for any other
 * failure
 */
export function readStepUpChallenge(error: unknown): StepUpChallenge | null {
    const field = error instanceof HttpError && error.status === 401 ? error.headers['www-authenticate'] : undefined;
    const challenge = field === undefined ? undefined : parseAuthChallenges(field).find(isStepUp);

    if (challenge === undefined) {
        return null;
    }

    return {
        acrValues: (challenge.params.get('acr_values') ?? '').split(' ').filter(value => value !== ''),
        maxAgeSeconds: secondsOf(challenge.params.get('max_age')),
    };
}

/**
 * Check whether a challenge asks for step-up authentication.
 */
function isStepUp(challenge: AuthChallenge): boolean {
    return (
        STEP_UP_SCHEMES.has(challenge.scheme) && challenge.params.get('error') === 'insufficient_user_authentication'
    );
}

/**
 * Read a `max_age` parameter as whole seconds.
 *
 * @returns the seconds, or null when the parameter is absent or not a safe
 * integer written in digits alone
 */
function secondsOf(value: string | undefined): number | null {
    const seconds = Number(value?.match(SECONDS)?.[0]);

    return Number.isSafeInteger(seconds) ? seconds : null;
}
