import { route } from "remix/routes";

export const routes = route({
  home: "/",
  auth: {
    atprotoCallback: {
      pattern: "/auth/atproto/:did/callback",
      method: "GET",
    },
    atprotoMetdata: {
      pattern: "/auth/atproto/:did/oauth-client-metadata.json",
      method: "GET",
    },
    atprotoJwks: {
      pattern: "/auth/atproto/:did/jwks.json",
      method: "GET",
    },
  },
});
