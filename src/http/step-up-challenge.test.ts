/**
 * Tests for the recognition of step-up challenges.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it } from 'vitest';

import { HttpError, HttpValidationError, NetworkError } from './http-error';
import { readStepUpChallenge } from './step-up-challenge';

const STEP_UP = 'Bearer error="insufficient_user_authentication"';

/**
 * Build a refusal carrying a WWW-Authenticate field.
 */
function refusal(challenge: string, status = 401): HttpError {
    return new HttpError(status, 'Unauthenticated.', null, { headers: { 'WWW-Authenticate': challenge } });
}

describe('readStepUpChallenge', () => {
    it.each([
        ['a quoted Bearer error', 'Bearer error="insufficient_user_authentication"'],
        ['a token Bearer error', 'Bearer error=insufficient_user_authentication'],
        ['a DPoP challenge', 'DPoP error="insufficient_user_authentication"'],
        ['schemes in any case', 'bEARER error="insufficient_user_authentication"'],
        ['a DPoP scheme in any case', 'dpop ERROR=insufficient_user_authentication'],
        ['a challenge after others', 'Basic realm="api", Bearer realm="api", error="insufficient_user_authentication"'],
    ])('recognises %s', (_case, field) => {
        expect(readStepUpChallenge(refusal(field))).toStrictEqual({ acrValues: [], maxAgeSeconds: null });
    });

    it('recognises a refusal whatever its subclass', () => {
        const error = new HttpValidationError(
            401,
            'Unauthenticated.',
            null,
            {},
            { headers: { 'www-authenticate': STEP_UP } },
        );

        expect(readStepUpChallenge(error)).toStrictEqual({ acrValues: [], maxAgeSeconds: null });
    });

    it('reads what the challenge asks for', () => {
        expect(
            readStepUpChallenge(
                refusal('Bearer error="insufficient_user_authentication", acr_values="urn:example:mfa", max_age=300'),
            ),
        ).toStrictEqual({ acrValues: ['urn:example:mfa'], maxAgeSeconds: 300 });
    });

    it('splits the authentication context classes on runs of spaces, in order', () => {
        const challenge = readStepUpChallenge(refusal(`${STEP_UP}, acr_values="  urn:example:mfa   urn:example:pwd "`));

        expect(challenge?.acrValues).toStrictEqual(['urn:example:mfa', 'urn:example:pwd']);
    });

    it.each([
        ['zero', '0', 0],
        ['whole seconds', '300', 300],
        ['leading zeros', '0300', 300],
        ['the largest safe integer', '9007199254740991', Number.MAX_SAFE_INTEGER],
        ['a quoted number', '"300"', 300],
    ])('reads %s as the most seconds since authentication', (_case, value, seconds) => {
        expect(readStepUpChallenge(refusal(`${STEP_UP}, max_age=${value}`))?.maxAgeSeconds).toBe(seconds);
    });

    it.each([
        ['a negative number', '-1'],
        ['a fraction', '1.5'],
        ['an exponent', '1e3'],
        ['a hexadecimal number', '0x1A'],
        ['an empty value', '""'],
        ['a word', 'abc'],
        ['digits then a word', '"12abc"'],
        ['surrounding spaces', '" 300 "'],
        ['a number beyond a safe integer', '9007199254740992'],
    ])('gives no age limit for %s', (_case, value) => {
        expect(readStepUpChallenge(refusal(`${STEP_UP}, max_age=${value}`))?.maxAgeSeconds).toBeNull();
    });

    it('gives no age limit when the challenge sets none', () => {
        expect(readStepUpChallenge(refusal(STEP_UP))?.maxAgeSeconds).toBeNull();
    });

    it('takes the first of several step-up challenges', () => {
        const challenge = readStepUpChallenge(
            refusal(
                `${STEP_UP}, acr_values="urn:example:mfa", DPoP error="insufficient_user_authentication", max_age=5`,
            ),
        );

        expect(challenge).toStrictEqual({ acrValues: ['urn:example:mfa'], maxAgeSeconds: null });
    });

    it.each<[string, unknown]>([
        ['a transport failure', new NetworkError('offline')],
        ['a plain object shaped like a refusal', { status: 401, headers: { 'www-authenticate': STEP_UP } }],
        ['a non-error', STEP_UP],
        ['null', null],
        ['a 403 carrying the challenge', refusal(STEP_UP, 403)],
        ['a 401 without the header', new HttpError(401, 'Unauthenticated.')],
        ['an expired token', refusal('Bearer error="invalid_token"')],
        ['a Bearer challenge without an error', refusal('Bearer realm="api"')],
        ['the error in another case', refusal('Bearer error="Insufficient_User_Authentication"')],
        ['the error on a Basic challenge', refusal('Basic error="insufficient_user_authentication"')],
        [
            'the error inside another parameter',
            refusal('Bearer realm="x, error=\\"insufficient_user_authentication\\""'),
        ],
        ['the error as a prefix', refusal('Bearer error="insufficient_user_authentication_extra"')],
        ['the error with a suffix after its token', refusal('Bearer error=insufficient_user_authentication/x')],
        ['the error in an unterminated quote', refusal('Bearer error="insufficient_user_authentication')],
        ['the error after a token68', refusal('Bearer abc==, error=insufficient_user_authentication')],
    ])('gives null for %s', (_case, error) => {
        expect(readStepUpChallenge(error)).toBeNull();
    });
});
