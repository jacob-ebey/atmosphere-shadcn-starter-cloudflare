import { scope } from "@atcute/oauth-node-client";

export const appName = "Atmosphere Template";

export const authScopes = [scope.rpc({ lxm: ["app.bsky.actor.getProfile"], aud: "*" })];
