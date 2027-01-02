/**
 * Sign-in, refresh and switch results, core outcomes, and the refresh-failure
 * policy.
 *
 * @author      Ben Carey <bdmc@sinemacula.co.uk>
 * @copyright   2026 Sine Macula Limited
 */

import { CancelledError, HttpError, NetworkError } from '../http/http-error';
import type { SessionTokens } from './session-tokens';

/**
 * A session that needs a further step (such as a second factor) before it is
 * issued tokens. A gateway may extend it with details of its own; the session
 * core hands an `interactionRequired` outcome's pending session back as the
 * gateway returned it and never persists it.
 */
export interface PendingAuthentication {
    /** The pending credential the further step is completed with. */
    readonly credential: string;

    /** What the session still requires, such as `mfa`. */
    readonly requires: readonly string[];
}

/**
 * How a failed refresh is treated.
 *
 * - `rejected`: the server refused the refresh credential; the session is dead
 * - `retryable`: a transient failure; the tokens are kept and a later attempt
 *   may succeed
 * - `failed`: a non-transient failure that is not a refusal (a misconfiguration
 *   or a malformed response); the tokens are kept, the error is surfaced, and
 *   retrying is pointless
 */
export type RefreshFailureKind = 'rejected' | 'retryable' | 'failed';

/**
 * Why a refresh was rejected, when known.
 *
 * - `missingCookie`: the request carried no refresh cookie; it may have been
 *   blocked, expired or cleared
 */
export type RefreshRejectionReason = 'missingCookie';

/**
 * A gateway's answer to a sign-in.
 */
export type LoginResult<P extends PendingAuthentication = PendingAuthentication, D = unknown> =
    | {
          /** The sign-in issued tokens. */
          readonly kind: 'authenticated';

          /** The issued tokens. */
          readonly tokens: SessionTokens;

          /** What the API returned with the tokens, such as recovery codes shown only once; handed to the sign-in's `onDetails`, never stored by the core. */
          readonly details?: D;
      }
    | {
          /** The sign-in needs a further step before it issues tokens. */
          readonly kind: 'interactionRequired';

          /** The pending session. */
          readonly pending: P;
      };

/**
 * A gateway's answer to a refresh.
 */
export type RefreshResult<P extends PendingAuthentication = PendingAuthentication> =
    | {
          /** The refresh issued tokens. */
          readonly kind: 'refreshed';

          /** The issued tokens. */
          readonly tokens: SessionTokens;
      }
    | {
          /** The session returned to pending and needs a further step. */
          readonly kind: 'interactionRequired';

          /** The pending session. */
          readonly pending: P;
      }
    | {
          /** The refresh credential was refused, or none was held. */
          readonly kind: 'rejected';

          /** The underlying failure. */
          readonly error: unknown;

          /** Why the refresh was rejected, when known. */
          readonly reason?: RefreshRejectionReason;
      }
    | {
          /** How the failure is treated. */
          readonly kind: Exclude<RefreshFailureKind, 'rejected'>;

          /** The underlying failure. */
          readonly error: unknown;
      };

/**
 * A gateway's answer to a switch. The `retryable` and `failed` members prove
 * the server did not switch; an outcome that cannot is `unconfirmed`.
 */
export type SwitchResult<P extends PendingAuthentication = PendingAuthentication> =
    | {
          /** The server switched the session and issued its tokens. */
          readonly kind: 'switched';

          /** The issued tokens. */
          readonly tokens: SessionTokens;
      }
    | {
          /** The destination needs a further step, and the session is pending. */
          readonly kind: 'interactionRequired';

          /** The pending session. */
          readonly pending: P;
      }
    | {
          /** The refresh credential was refused, or none was held. */
          readonly kind: 'rejected';

          /** The underlying failure. */
          readonly error: unknown;

          /** Why the refresh credential was refused, when known. */
          readonly reason?: RefreshRejectionReason;
      }
    | {
          /** The destination was refused, and the session left as it was. */
          readonly kind: 'destinationRefused';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The server did not switch: a transient refusal such as a 408 or 429, or a failure before sending. */
          readonly kind: 'retryable';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The server did not switch: any other error the API answered, or a failure before sending. */
          readonly kind: 'failed';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The server may have switched: the answer was lost, came from a proxy such as a 502 or 504, or could not be read. */
          readonly kind: 'unconfirmed';

          /** The underlying failure. */
          readonly error: unknown;
      };

/**
 * What a sign-in through the session core did.
 */
export type LoginOutcome<P extends PendingAuthentication = PendingAuthentication> =
    | {
          /** The session is established, persisted, and its user loaded. */
          readonly kind: 'authenticated';
      }
    | {
          /** Nothing was persisted; the pending session needs a further step. */
          readonly kind: 'interactionRequired';

          /** The pending session. */
          readonly pending: P;
      }
    | {
          /** Another session transition overtook this sign-in, whose session was discarded. */
          readonly kind: 'superseded';
      };

/**
 * What a refresh through the session core did.
 *
 * - `refreshed`: the state still holds the session the refresh started on,
 *   rotated and persisted, or rotated by another context and adopted
 * - `rejected`: the session was cleared, with the gateway's `reason` when known
 * - `retryable`: the tokens are kept
 * - `failed`: the tokens are kept when the refresh failed or a rotated pair
 *   could not be persisted (a later hydration or refresh retries persisting
 *   it), and discarded when a refused session could not be cleared from
 *   persistence
 * - `interactionRequired`: the session was cleared and the pending session is
 *   handed back
 * - `superseded`: the state held no session, or the one the refresh started on
 *   was replaced or signed out meanwhile, by this context or by adopting
 *   another context's session, and the result discarded
 */
export type RefreshOutcome<P extends PendingAuthentication = PendingAuthentication> =
    | {
          /** The state still holds the session the refresh started on. */
          readonly kind: 'refreshed';
      }
    | {
          /** The session returned to pending and needs a further step. */
          readonly kind: 'interactionRequired';

          /** The pending session. */
          readonly pending: P;
      }
    | {
          /** The session was cleared. */
          readonly kind: 'rejected';

          /** The underlying failure. */
          readonly error: unknown;

          /** Why the refresh was rejected, when known. */
          readonly reason?: RefreshRejectionReason;
      }
    | {
          /** How the failure was treated. */
          readonly kind: Exclude<RefreshFailureKind, 'rejected'>;

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The refresh did not apply to the session the state holds. */
          readonly kind: 'superseded';
      };

/**
 * What a switch through the session core did.
 *
 * - `switched`: the destination's session was persisted and installed under a
 *   new identity, and its user loaded
 * - `switchedWithoutUser`: as `switched`, but the user could not be loaded; the
 *   state holds no user, so load it again rather than switching again
 * - `interactionRequired`: the session was cleared from state and persistence,
 *   without a server sign-out, and the pending session is handed back
 * - `rejected`: the refresh credential was refused and the session cleared,
 *   with the gateway's `reason` when known
 * - `destinationRefused`: the session is kept
 * - `retryable`: the session is kept; a later switch may succeed
 * - `unconfirmed`: the server may have switched, so the session was cleared
 *   from state and persistence, and a server sign-out attempted only when the
 *   switch presented no refresh token, as in cookie transport; sign in again
 * - `failed`: the session is kept when nothing was sent or the server proved it
 *   did not switch; the state was reset, and the destination's session signed
 *   out on the server, when that could not be persisted; and the session was
 *   discarded from state when a pending, refused or unconfirmed session could
 *   not be cleared from persistence, reporting that failure
 * - `superseded`: the state held no session, or the one the switch started on
 *   was replaced or signed out meanwhile, by this context or by adopting
 *   another context's session; an answer that arrived first is discarded, a
 *   switched session signed out on the server
 */
export type SwitchOutcome<P extends PendingAuthentication = PendingAuthentication> =
    | {
          /** The state holds the destination's session and its user. */
          readonly kind: 'switched';
      }
    | {
          /** The state holds the destination's session, without its user. */
          readonly kind: 'switchedWithoutUser';

          /** Why the user could not be loaded. */
          readonly error: unknown;
      }
    | {
          /** The destination needs a further step, and the session was cleared. */
          readonly kind: 'interactionRequired';

          /** The pending session. */
          readonly pending: P;
      }
    | {
          /** The refresh credential was refused, and the session cleared. */
          readonly kind: 'rejected';

          /** The underlying failure. */
          readonly error: unknown;

          /** Why the refresh credential was refused, when known. */
          readonly reason?: RefreshRejectionReason;
      }
    | {
          /** The destination was refused, and the session kept. */
          readonly kind: 'destinationRefused';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The server did not switch, and the session was kept. */
          readonly kind: 'retryable';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The server may have switched, and the session was cleared. */
          readonly kind: 'unconfirmed';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The switch failed. */
          readonly kind: 'failed';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The switch did not apply to the session the state holds. */
          readonly kind: 'superseded';
      };

/**
 * What replacing the access token through the session core did.
 *
 * - `replaced`: the state holds the session the token was issued for, now
 *   carrying it, persisted
 * - `failed`: the exchange lock failed and nothing changed, or the token could
 *   not be persisted and is kept in state as an unsaved rotation, which a later
 *   hydration or refresh retries persisting, subject to supersession
 * - `superseded`: the state holds no session, or not the one the token was
 *   issued for, so the token was discarded
 */
export type AccessTokenReplacementOutcome =
    | {
          /** The state holds the session the token was issued for, carrying the token. */
          readonly kind: 'replaced';
      }
    | {
          /** The token was not persisted. */
          readonly kind: 'failed';

          /** The underlying failure. */
          readonly error: unknown;
      }
    | {
          /** The token was not issued for the session the state holds. */
          readonly kind: 'superseded';
      };

/**
 * Classify a failed refresh request.
 *
 * A 401 is the server refusing the refresh credential. A transport failure
 * (including a timeout), a cancellation, a 408, a 429, and any 5xx are
 * transient. Everything else (a 403 cross-site refusal, a 422, any other 4xx, a
 * malformed response) is a non-transient failure that leaves the session in
 * place.
 *
 * @param error - the failure thrown by the refresh request
 */
export function classifyRefreshError(error: unknown): RefreshFailureKind {
    if (error instanceof NetworkError || error instanceof CancelledError) {
        return 'retryable';
    }

    if (!(error instanceof HttpError)) {
        return 'failed';
    }

    if (error.status === 401) {
        return 'rejected';
    }

    return error.status === 408 || error.status === 429 || error.status >= 500 ? 'retryable' : 'failed';
}
