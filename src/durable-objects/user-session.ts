import { DurableObject } from "cloudflare:workers";
import { isAtprotoDid, type DidDocument } from "@atcute/identity";
import type { OAuthClient, OAuthSession } from "@atcute/oauth-node-client";
import type { Did } from "@atcute/lexicons";

import { createActorResolver, createOAuthClient, DurableObjectStore } from "#lib/atcute";
import type { AuthIdentity } from "#lib/auth";

export class UserSession extends DurableObject {
  #did: Did;
  #oauth: OAuthClient | undefined;
  #session: OAuthSession | undefined;
  #sessionId: string | undefined;
  #didDocument: DidDocument | undefined;
  #actorResolver = createActorResolver();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    if (!ctx.id.name) {
      throw new Error("UserSession must use named IDs");
    }
    if (!isAtprotoDid(ctx.id.name)) {
      throw new Error("UserSession name must be a valid AT Protocol DID");
    }
    this.#did = ctx.id.name;
    ctx.blockConcurrencyWhile(async () => {
      this.#sessionId = await ctx.storage.get<string>("sessionId");
    });
  }

  #getOAuth(requestUrl: string) {
    if (!this.#oauth) {
      this.#oauth = createOAuthClient({
        actorResolver: this.#actorResolver,
        did: this.#did,
        requestUrl,
        stores: {
          sessions: new DurableObjectStore("session:", this.ctx.storage),
          states: new DurableObjectStore("states:", this.ctx.storage),
        },
      });
    }
    return this.#oauth;
  }

  async #getSession(requestUrl: string) {
    if (this.#session) return this.#session;
    if (!this.#sessionId) return null;
    const oauth = this.#getOAuth(requestUrl);
    const session = await this.ctx
      .blockConcurrencyWhile(() => oauth.restore(this.#sessionId!))
      .catch(() => null);
    if (session !== null) {
      this.#session = session;
    }
    return session;
  }

  async authorize({ returnTo, url }: { returnTo?: string; url: string }) {
    try {
      const oauth = this.#getOAuth(url);
      const result = await oauth.authorize({
        target: { type: "account", identifier: this.#did },
        redirectUri: returnTo,
      });
      return result.url.href;
    } catch (reason) {
      console.error(reason);
      throw reason;
    }
  }

  async handleCallback({ search, url }: { search: string; url: string }) {
    try {
      const oauth = this.#getOAuth(url);
      const searchParams = new URLSearchParams(search);
      const result = await oauth.callback(searchParams);
      if (result.session.did !== this.#did) throw new Error("Invalid identifier");
      const info = await result.session.getTokenInfo();
      this.#sessionId = result.session.sessionId;
      await this.ctx.storage.put("sessionId", result.session.sessionId);
      this.#session = result.session;
      return {
        did: result.session.did,
        expiresAt: info.expiresAt ? info.expiresAt.getTime() : undefined,
        scope: info.scope,
      };
    } catch (reason) {
      console.error(reason);
      throw reason;
    }
  }

  async getIdentity({ url }: { url: string }): Promise<AuthIdentity | null> {
    const session = await this.#getSession(url);
    if (!session) return null;

    this.#didDocument ??= await this.#actorResolver.didDocumentResolver.resolve(this.#did);

    return {
      did: this.#did,
      alsoKnownAs: this.#didDocument.alsoKnownAs,
    };
  }

  async logout({ url }: { url: string }) {
    const session = await this.#getSession(url);
    if (!session) return;

    await session.signOut().catch(console.error.bind(console));

    this.#session = undefined;
    this.#sessionId = undefined;
    this.#didDocument = undefined;
  }
}
