/**
 * Tests for the parsing of WWW-Authenticate challenges.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { describe, expect, it } from 'vitest';

import { parseAuthChallenges } from './auth-challenges';

/** A parsed challenge with its parameters as a plain record. */
interface Parsed {
    /** The auth scheme. */
    readonly scheme: string;

    /** The auth parameters. */
    readonly params: Readonly<Record<string, string>>;
}

/**
 * Parse a field into plain records.
 */
function parsed(field: string): Parsed[] {
    return parseAuthChallenges(field).map(({ scheme, params }) => ({ scheme, params: Object.fromEntries(params) }));
}

/**
 * Build the expected form of one challenge.
 */
function challenge(scheme: string, params: Readonly<Record<string, string>> = {}): Parsed {
    return { scheme, params };
}

const TOKEN_SYMBOLS = "!#$%&'*+.^_`|~-";

describe('parseAuthChallenges', () => {
    it.each<[string, string, Parsed[]]>([
        ['an empty field', '', []],
        ['only separators', ' ,\t, ', []],
        ['leading whitespace', ' \tBearer error=x', [challenge('bearer', { error: 'x' })]],
        ['a scheme alone', 'Bearer', [challenge('bearer')]],
        ['one challenge', 'Bearer realm="api"', [challenge('bearer', { realm: 'api' })]],
        [
            'several parameters',
            'Bearer realm="api", error=invalid_token, error_description="expired"',
            [challenge('bearer', { realm: 'api', error: 'invalid_token', error_description: 'expired' })],
        ],
        [
            'several challenges',
            'Newauth realm="apps", type=1, title="Login to \\"apps\\"", Basic realm="simple"',
            [
                challenge('newauth', { realm: 'apps', type: '1', title: 'Login to "apps"' }),
                challenge('basic', { realm: 'simple' }),
            ],
        ],
        ['an empty quoted value', 'Bearer realm=""', [challenge('bearer', { realm: '' })]],
        [
            'a quoted comma',
            'Bearer error_description="expired, renew"',
            [challenge('bearer', { error_description: 'expired, renew' })],
        ],
        ['an escaped quote and backslash', 'Bearer realm="a\\"b\\\\c"', [challenge('bearer', { realm: 'a"b\\c' })]],
        ['an escaped ordinary character', 'Bearer realm="\\a"', [challenge('bearer', { realm: 'a' })]],
        [
            'whitespace around =',
            'Bearer realm \t=\t "api", error = x',
            [challenge('bearer', { realm: 'api', error: 'x' })],
        ],
        ['a tab after the scheme', 'Bearer\terror=x', [challenge('bearer', { error: 'x' })]],
        ['whitespace before a comma', 'Bearer error=x \t, realm=y', [challenge('bearer', { error: 'x', realm: 'y' })]],
        ['empty elements', ', ,Bearer realm=x,, ,error=y ,', [challenge('bearer', { realm: 'x', error: 'y' })]],
        ['a bare parameter after a scheme with none', 'Bearer, error=x', [challenge('bearer', { error: 'x' })]],
        ['a bare parameter after a scheme and whitespace', 'Bearer , error=x', [challenge('bearer', { error: 'x' })]],
        ['a scheme then another', 'Basic, Bearer', [challenge('basic'), challenge('bearer')]],
        ['a repeated name, keeping the first', 'Bearer error=a, ERROR=b', [challenge('bearer', { error: 'a' })]],
        [
            'parameter names shaped like prototype keys',
            'Bearer __proto__=a, constructor=b',
            [challenge('bearer', { ['__proto__']: 'a', constructor: 'b' })],
        ],
    ])('reads %s', (_case, field, expected) => {
        expect(parsed(field)).toStrictEqual(expected);
    });

    it('lower-cases scheme and parameter names, keeping values as sent', () => {
        expect(parsed('BEARER Realm="Api", ERROR=Invalid_Token')).toStrictEqual([
            challenge('bearer', { realm: 'Api', error: 'Invalid_Token' }),
        ]);
    });

    it('reads a token value and the same quoted value alike', () => {
        expect(parsed('Bearer error=invalid_token')).toStrictEqual(parsed('Bearer error="invalid_token"'));
    });

    it('reads every token character in a scheme, a name and a value', () => {
        const token = `Az09${TOKEN_SYMBOLS}`;

        expect(parsed(`${token} ${token}=${token}`)).toStrictEqual([
            challenge(token.toLowerCase(), { [token.toLowerCase()]: token }),
        ]);
    });

    it.each<[string, string, Parsed[]]>([
        ['padded', 'Negotiate abc==', [challenge('negotiate')]],
        ['with slashes and pluses', 'Basic dXNl/+==', [challenge('basic')]],
        ['bare', 'Bearer abc', [challenge('bearer')]],
        ['before a bare parameter, which stays unattached', 'Bearer abc==, error="x"', [challenge('bearer')]],
        ['that reads like a parameter with no value', 'Bearer error=, error="x"', [challenge('bearer')]],
        [
            'before another challenge',
            'Negotiate abc==, Bearer error="x"',
            [challenge('negotiate'), challenge('bearer', { error: 'x' })],
        ],
    ])('gives a token68 challenge %s no parameters', (_case, field, expected) => {
        expect(parsed(field)).toStrictEqual(expected);
    });

    it.each<[string, string, Parsed[]]>([
        ['a first parameter with junk in a token', 'Bearer error=x/y, max_age=1', [challenge('bearer')]],
        ['a first parameter with junk after a quoted value', 'Bearer realm="x"junk, max_age=1', [challenge('bearer')]],
        [
            'a later parameter with junk in a token',
            'Bearer realm=x, error=x/y, max_age=1',
            [challenge('bearer', { realm: 'x' })],
        ],
        ['a parameter after a malformed one', 'Bearer error=x, broken=x/y', [challenge('bearer', { error: 'x' })]],
        ['parameters not separated by a comma', 'Bearer error="x" max_age=1', [challenge('bearer')]],
        ['a missing value', 'Bearer realm=x, error=, max_age=1', [challenge('bearer', { realm: 'x' })]],
        ['a missing value at the end', 'Bearer realm=x, error=', [challenge('bearer', { realm: 'x' })]],
        ['a parameter with no name', 'Bearer realm=x, =y, error=z', [challenge('bearer', { realm: 'x' })]],
        ['an element that is not a token', 'Bearer realm=x, @@@, error=y', [challenge('bearer', { realm: 'x' })]],
        [
            'an element that is a quoted string',
            'Bearer realm=x, "a, Bearer b", error=y',
            [challenge('bearer', { realm: 'x' })],
        ],
        ['a scheme followed by a quoted string', 'Bearer"x, Bearer error=y"', [challenge('bearer')]],
        ['a scheme followed by a token and junk', 'Bearer abc/def, error=y', [challenge('bearer')]],
        ['an unterminated quoted value', 'Basic realm="unterminated, Bearer error=x', [challenge('basic')]],
        ['a quoted value ending in a backslash', 'Bearer realm=x, error="a\\', [challenge('bearer', { realm: 'x' })]],
    ])('closes the challenge at %s, keeping the parameters already read', (_case, field, expected) => {
        expect(parsed(field)).toStrictEqual(expected);
    });

    it.each([
        ['a tab', '\t'],
        ['a space', ' '],
        ['the lowest visible character', '!'],
        ['the highest visible character', '~'],
        ['the lowest obs-text', '\u0080'],
        ['the highest obs-text', '\u00FF'],
    ])('keeps %s in a quoted value, plain or escaped', (_case, char) => {
        expect(parsed(`Bearer realm="${char}", error="\\${char}"`)).toStrictEqual([
            challenge('bearer', { realm: char, error: char }),
        ]);
    });

    it.each([
        ['a null', '\u0000'],
        ['the highest control character', '\u001F'],
        ['a delete', '\u007F'],
        ['a character beyond obs-text', '\u0100'],
        ['a character outside the basic plane', '\u{1F600}'],
    ])('closes the challenge at %s in a quoted value, plain or escaped', (_case, char) => {
        expect(parsed(`Bearer realm=x, error="a${char}b", max_age=1`)).toStrictEqual([
            challenge('bearer', { realm: 'x' }),
        ]);
        expect(parsed(`Bearer realm=x, error="a\\${char}b", max_age=1`)).toStrictEqual([
            challenge('bearer', { realm: 'x' }),
        ]);
    });

    it('skips a malformed quoted value whole, so a challenge quoted after the fault stays quoted', () => {
        expect(parsed('Basic realm="a\u0001, Bearer error=insufficient_user_authentication, x="')).toStrictEqual([
            challenge('basic'),
        ]);
    });

    it.each<[string, string, Parsed[]]>([
        ['before any challenge', 'realm=x, Bearer error=y', [challenge('bearer', { error: 'y' })]],
        ['with a quoted value', 'orphan="abc", Bearer realm=x', [challenge('bearer', { realm: 'x' })]],
        ['with a quoted challenge', 'Bearer abc==, orphan="x, Bearer error=y"', [challenge('bearer')]],
        ['with an escaped quote before a quoted challenge', 'orphan="a\\", Bearer error=y"', []],
        ['with an unterminated quote', 'orphan="unterminated, Bearer error=x', []],
        ['with an unterminated quote ending in a backslash', 'orphan="a\\', []],
    ])('skips a parameter with no open challenge %s', (_case, field, expected) => {
        expect(parsed(field)).toStrictEqual(expected);
    });
});
