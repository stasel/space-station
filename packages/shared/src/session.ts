/**
 * The session key: the second half of a session signed in over plain HTTP (the direct port).
 *
 * A browser sends a host's cookies to every port of that host, so the session cookie of http://<server>:3000 also goes
 * to every service published on another port of the server, which could replay it. A session signed in over plain
 * HTTP therefore also has a key that only the panel's own pages hold: the sign-in answer carries it, and the browser
 * keeps it in localStorage, which is per origin, port included. Every request sends it back: in this header over HTTP,
 * as this connection parameter on the tRPC WebSocket, and in the first message on a terminal's WebSocket. The cookie
 * without its key signs nobody in. A session signed in over HTTPS has no key: its `__Host-` cookie is Secure, so it
 * never reaches a plain-HTTP port, and a service on another port of the name would need the name's certificate.
 */

/** The request header that carries the session key over HTTP. */
export const SESSION_KEY_HEADER = 'x-space-station-key'

/** The tRPC WebSocket's connection parameter that carries the session key. */
export const SESSION_KEY_PARAM = 'key'

/** A session key is 32 random bytes in base64url (43 characters); anything much longer is no key. */
export const SESSION_KEY_MAX_LENGTH = 128
