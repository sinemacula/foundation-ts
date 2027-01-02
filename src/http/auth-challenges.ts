/**
 * Parsing of the challenges a WWW-Authenticate field carries.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

/** One challenge of a WWW-Authenticate field. */
export interface AuthChallenge {
    /** The auth scheme, lower-cased. */
    readonly scheme: string;

    /** The well-formed auth parameters by lower-case name, the first of a repeated name kept; a token68 yields none. */
    readonly params: ReadonlyMap<string, string>;
}

/** A character of a token. */
const TOKEN_CHAR = /[\w!#$%&'*+.^`|~-]/u;

/** A character a quoted string may hold: a tab, a space, a visible ASCII character or obs-text. */
const QUOTED_CHAR = /[\t\x20-\x7E\x80-\xFF]/u;

/** Whitespace around a parameter's `=` or after an auth scheme. */
const WHITESPACE = /[\t ]/u;

/** Whitespace or a comma between list elements. */
const SEPARATOR = /[\t ,]/u;

/**
 * Parse a WWW-Authenticate field value, possibly several fields joined with
 * commas. Anything malformed closes the challenge it belongs to, keeping the
 * parameters already read, and is skipped up to the next comma outside a quoted
 * string, so malformed content can only lose information.
 */
export function parseAuthChallenges(field: string): AuthChallenge[] {
    return new ChallengeScanner(field).scan();
}

/**
 * Reads a field element by element: a token followed by `=` is a parameter of
 * the open challenge, and any other token starts a challenge.
 */
class ChallengeScanner {
    /** The field being read. */
    readonly #field: string;

    /** The challenges read so far. */
    readonly #challenges: AuthChallenge[] = [];

    /** The position of the next character to read. */
    #at = 0;

    /** The parameters of the challenge a parameter element attaches to, or null once none is open. */
    #open: Map<string, string> | null = null;

    constructor(field: string) {
        this.#field = field;
    }

    /**
     * Read every element of the field.
     */
    scan(): AuthChallenge[] {
        this.#skip(SEPARATOR);

        while (this.#at < this.#field.length) {
            this.#element();
            this.#skip(SEPARATOR);
        }

        return this.#challenges;
    }

    /**
     * Read one element: a challenge when it starts with a token not followed by
     * `=`, otherwise a parameter.
     */
    #element(): void {
        const start = this.#at;
        const name = this.#name();

        if (name !== '' && this.#peek() !== '=') {
            this.#challenge(start, name);
        } else {
            this.#parameter(start, name);
        }
    }

    /**
     * Record a challenge and read its first parameter, if any. A token68, or
     * anything else that is not a parameter, closes it.
     *
     * @param start - where the challenge's element starts
     */
    #challenge(start: number, scheme: string): void {
        const params = new Map<string, string>();

        this.#challenges.push({ scheme: scheme.toLowerCase(), params });
        this.#open = params;

        if (!this.#isAtBoundary()) {
            this.#parameter(start, this.#name());
        }
    }

    /**
     * Read a parameter into the open challenge: its name, `=` and a value at a
     * boundary. Anything else closes the challenge and skips the element; a
     * repeated name keeps its first value.
     *
     * @param start - where the parameter's element starts
     * @param name - the token read before the cursor, or an empty string
     */
    #parameter(start: number, name: string): void {
        const open = this.#open;
        const value = name !== '' && this.#peek() === '=' ? this.#value() : null;
        const key = name.toLowerCase();

        if (open === null || value === null) {
            this.#discard(start);
        } else if (!open.has(key)) {
            open.set(key, value);
        }
    }

    /**
     * Read the value after a parameter's `=`: a token or a quoted string,
     * followed by a boundary.
     *
     * @returns the value, or null when it is missing or malformed
     */
    #value(): string | null {
        this.#at += 1;
        this.#skip(WHITESPACE);

        const value = this.#peek() === '"' ? this.#quoted() : this.#token() || null;

        return value !== null && this.#isAtBoundary() ? value : null;
    }

    /**
     * Read a quoted string, keeping the character each backslash escapes.
     *
     * @returns its content, or null when it holds a character the grammar
     * forbids or is never closed
     */
    #quoted(): string | null {
        let content = '';

        this.#at += 1;

        while (this.#peek() !== '"') {
            if (this.#peek() === '\\') {
                this.#at += 1;
            }

            const char = this.#peek();

            if (!QUOTED_CHAR.test(char)) {
                return null;
            }

            content += char;
            this.#at += 1;
        }

        this.#at += 1;

        return content;
    }

    /**
     * Read a token and the whitespace after it.
     *
     * @returns the token, or an empty string when none starts here
     */
    #name(): string {
        const name = this.#token();

        this.#skip(WHITESPACE);

        return name;
    }

    /**
     * Read a token.
     *
     * @returns the token, or an empty string when none starts here
     */
    #token(): string {
        const start = this.#at;

        this.#skip(TOKEN_CHAR);

        return this.#field.slice(start, this.#at);
    }

    /**
     * Skip whitespace, then tell whether a comma or the end of the field
     * follows.
     */
    #isAtBoundary(): boolean {
        this.#skip(WHITESPACE);

        const next = this.#peek();

        return next === '' || next === ',';
    }

    /**
     * Close the open challenge and skip the element from its start up to the
     * next comma outside a quoted string.
     */
    #discard(start: number): void {
        this.#open = null;
        this.#at = start;

        for (let next = this.#peek(); next !== ',' && next !== ''; next = this.#peek()) {
            if (next === '"') {
                this.#skipQuoted();
            } else {
                this.#at += 1;
            }
        }
    }

    /**
     * Skip a quoted string, honouring backslash escapes; one never closed runs
     * to the end of the field.
     */
    #skipQuoted(): void {
        this.#at += 1;

        for (let next = this.#peek(); next !== '"' && next !== ''; next = this.#peek()) {
            this.#at += next === '\\' ? 2 : 1;
        }

        this.#at += 1;
    }

    /**
     * Skip every character the pattern matches.
     */
    #skip(pattern: RegExp): void {
        while (pattern.test(this.#peek())) {
            this.#at += 1;
        }
    }

    /**
     * Read the next character without consuming it.
     *
     * @returns the character, or an empty string at the end of the field
     */
    #peek(): string {
        return this.#field.charAt(this.#at);
    }
}
