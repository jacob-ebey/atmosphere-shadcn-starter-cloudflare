import { isAtprotoDid } from "@atcute/identity";
import * as s from "remix/data-schema";
import {
  auth,
  createSessionAuthScheme,
  requireAuth as requireAuthenticated,
} from "remix/middleware/auth";
import { redirect } from "remix/response/redirect";

import { routes } from "#routes";
import { env } from "cloudflare:workers";
import { getContext } from "remix/middleware/async-context";

const authSessionSchema = s.object({
  did: s.string(),
});

export type AuthSession = s.InferOutput<typeof authSessionSchema>;

export interface AuthIdentity {
  did: string;
  alsoKnownAs?: string[];
}

export function createAuth() {
  return auth({
    schemes: [
      createSessionAuthScheme<AuthIdentity, AuthSession>({
        invalidate(session) {
          session.unset("auth");
        },
        read(session) {
          const result = s.parseSafe(authSessionSchema, session.get("auth"));
          return result.success ? result.value : null;
        },
        async verify(value) {
          if (!isAtprotoDid(value.did)) return null;

          const c = getContext();
          const stub = env.USER_SESSION.getByName(value.did);
          try {
            const identity = await stub.getIdentity({ url: c.request.url });
            return identity;
          } catch (reason) {
            console.error(reason);
            return null;
          }
        },
      }),
    ],
  });
}

export function requireAuth() {
  return requireAuthenticated<AuthIdentity>({
    onFailure() {
      return redirect(routes.home.href());
    },
  });
}
