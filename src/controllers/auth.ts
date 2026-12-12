import { env } from "cloudflare:workers";
import { isAtprotoDid } from "@atcute/identity";
import { redirect } from "remix/response/redirect";
import { createController } from "remix/router";

import { routes } from "#routes";
import type { AuthSession } from "#lib/auth";
import { getSafeReturnTo } from "#lib/redirect";
import { createNonFunctionalOAuthClient } from "#lib/atcute";

export default createController(routes.auth, {
  actions: {
    async atprotoCallback(c) {
      const did = c.params.did;
      if (!isAtprotoDid(did))
        return redirect(
          routes.home.href(undefined, {
            searchParams: { error: "Invalid did" },
          }),
        );

      const url = new URL(c.request.url);
      const returnTo = url.searchParams.get("returnTo");
      try {
        const stub = env.USER_SESSION.getByName(did);
        const result = await stub.handleCallback({
          search: url.search,
          url: c.request.url,
        });
        c.session.set("auth", { did: result.did } satisfies AuthSession);

        return redirect(getSafeReturnTo(returnTo) ?? routes.home.href());
      } catch (reason) {
        console.error(reason);
        return redirect(
          routes.home.href(undefined, {
            searchParams: { error: "something went wrong" },
          }),
        );
      }
    },
    async atprotoJwks(c) {
      const did = c.params.did;
      if (!isAtprotoDid(did)) return Response.json({ error: "invalid did" }, { status: 401 });
      const oauth = createNonFunctionalOAuthClient(c.request.url, did);
      return Response.json(oauth.jwks);
    },
    async atprotoMetdata(c) {
      const did = c.params.did;
      if (!isAtprotoDid(did)) return Response.json({ error: "invalid did" }, { status: 401 });
      const oauth = createNonFunctionalOAuthClient(c.request.url, did);
      return Response.json(oauth.metadata);
    },
  },
});
