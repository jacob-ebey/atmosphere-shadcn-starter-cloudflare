import { env } from "cloudflare:workers";
import { createCookie } from "remix/cookie";
import { session } from "remix/middleware/session";
import { createCookieSessionStorage } from "remix/session-storage/cookie";

export function createSession(): ReturnType<typeof session> {
  return (c, n) =>
    session(
      createCookie("session", {
        secrets: [env.SESSION_SECRET],
        httpOnly: true,
        sameSite: "Lax",
        maxAge: 2592000,
        path: "/",
        secure: new URL(c.request.url).protocol === "https:",
      }),
      createCookieSessionStorage(),
    )(c, n);
}
