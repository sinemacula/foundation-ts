/**
 * Session API port; applications with other wire conventions supply their own.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import type { LoginResult, PendingAuthentication, RefreshResult, SwitchResult } from './session-outcomes';
import type { SessionTokens } from './session-tokens';
import type { SessionUser } from './session-user';

/**
 * The device fingerprint submitted alongside login credentials.
 */
export interface SessionDevice {
    /** The stable per-device identifier. */
    readonly uuid: string;

    /** The operating-system label reported for the device. */
    readonly os: string;
}

/**
 * The default credential shape: an email address and a password.
 */
export interface PasswordCredentials {
    /** The submitted account email address. */
    readonly email: string;

    /** The submitted account password. */
    readonly password: string;
}

/**
 * Typed access to the session endpoints. Sign-in, refresh, switch and sign-out
 * run while the session core holds its exchange lock, so none of them may
 * trigger a refresh.
 */
export interface SessionApi<
    U extends SessionUser = SessionUser,
    C = PasswordCredentials,
    P extends PendingAuthentication = PendingAuthentication,
    D = unknown,
    S = never,
> {
    /**
     * Exchange credentials and a device fingerprint for a session.
     *
     * @param refreshToken - the refresh token of the session the state holds,
     * or null; presenting it lets the server revoke that session as superseded,
     * best-effort, when it is the current token of the same identity and
     * principal
     * @returns the issued tokens, with any details the API returned alongside,
     * or the pending session awaiting a further step
     */
    login(credentials: C, device: SessionDevice, refreshToken: string | null): Promise<LoginResult<P, D>>;

    /**
     * Exchange the refresh credential for a new session. Implementations return
     * classified failures rather than throwing, including a rejection reason
     * when known.
     *
     * @param refreshToken - the refresh token from the current session, or null
     * when none is held (as when the refresh credential travels in a cookie)
     */
    refresh(refreshToken: string | null): Promise<RefreshResult<P>>;

    /**
     * Exchange the held session for another of the person's accounts or
     * tenants, authenticated by its refresh credential. Implementations return
     * classified results rather than throwing. `retryable` and `failed` mean
     * the server provably did not switch: an error the API itself answered (a
     * 408 or 429 retryable, any other refusal failed) or a failure before the
     * request was sent. Anything else that is not an answer, such as a proxy's
     * 502 or 504, a timeout or a success response that cannot be read, is
     * `unconfirmed`, and so is a throw.
     *
     * @param input - the destination, in the application's own terms
     * @param refreshToken - the refresh token from the current session, or null
     * when none is held (as when the refresh credential travels in a cookie)
     */
    switch?(input: S, refreshToken: string | null): Promise<SwitchResult<P>>;

    /**
     * Invalidate the given session server-side, authenticating with its own
     * tokens rather than whatever session is current when the request is sent.
     *
     * @param tokens - the tokens of the session being signed out; the refresh
     * token is null when none is held or when it may have been spent
     */
    logout(tokens: SessionTokens): Promise<void>;

    /**
     * Fetch the authenticated user record.
     */
    currentUser(): Promise<U>;
}
