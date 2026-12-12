import {
  MemoryStore,
  OAuthClient,
  type ClientAssertionPrivateJwk,
  type Store,
  type StoredSession,
  type StoredState,
} from "@atcute/oauth-node-client";

import type { AppContext } from "#router";
import { routes } from "#routes";
import {
  CompositeDidDocumentResolver,
  CompositeHandleResolver,
  LocalActorResolver,
  PlcDidDocumentResolver,
  WebDidDocumentResolver,
  WellKnownHandleResolver,
  XrpcHandleResolver,
  type ActorResolver,
} from "@atcute/identity-resolver";
import { NodeDnsHandleResolver } from "@atcute/identity-resolver-node";
import { env } from "cloudflare:workers";

import { appName, authScopes } from "./constants.ts";

type OAuthClientOptionsWithAllowHttp = ConstructorParameters<typeof OAuthClient>[0] & {
  allowHttp?: boolean;
};

export type AtcuteContext = {
  oauth?: OAuthClient | ((c: AppContext) => OAuthClient);
};

export class DurableObjectStore<K extends string, V> implements Store<K, V> {
  #prefix: string;
  #storage: DurableObjectStorage;

  constructor(prefix: string, storage: DurableObjectStorage) {
    this.#prefix = prefix;
    this.#storage = storage;
  }

  async get(key: K): Promise<V | undefined> {
    return await this.#storage.get<V>(this.#prefix + key);
  }

  async set(key: K, value: V): Promise<void> {
    await this.#storage.put<V>(this.#prefix + key, value);
  }

  async delete(key: K): Promise<void> {
    await this.#storage.delete(this.#prefix + key);
  }

  async clear(): Promise<void> {
    await this.#storage.transaction(async () => {
      let items: Map<string, unknown>;

      do {
        items = await this.#storage.list({
          prefix: this.#prefix,
          limit: 100,
        });

        await Promise.all(Array.from(items.keys()).map((key) => this.#storage.delete(key)));
      } while (items.size === 100);
    });
  }
}

export function createOAuthClient({
  actorResolver,
  did,
  requestUrl,
  stores,
}: {
  actorResolver: ActorResolver;
  did: string;
  requestUrl: string;
  stores: {
    sessions: Store<string, StoredSession>;
    states: Store<string, StoredState>;
  };
}) {
  const appUrl = new URL(requestUrl);

  if (import.meta.env.DEV) {
    appUrl.hostname = "127.0.0.1";
  }

  const redirectUri = new URL(routes.auth.atprotoCallback.href({ did }), appUrl.origin).href;

  const options: OAuthClientOptionsWithAllowHttp = import.meta.env.DEV
    ? {
        actorResolver,
        metadata: {
          redirect_uris: [redirectUri],
          scope: authScopes,
        },
        stores,
        allowHttp: true,
      }
    : {
        actorResolver,
        keyset: [JSON.parse(env.PRIVATE_KEY_JWK) as ClientAssertionPrivateJwk],
        metadata: {
          client_name: appName,
          client_id: new URL(routes.auth.atprotoMetdata.href({ did }), appUrl.origin).href,
          jwks_uri: new URL(routes.auth.atprotoJwks.href({ did }), appUrl.origin).href,
          redirect_uris: [redirectUri],
          scope: authScopes,
        },
        stores,
      };

  return new OAuthClient(options);
}

export function createNonFunctionalOAuthClient(requestUrl: string, did: string) {
  return createOAuthClient({
    actorResolver: createActorResolver(),
    did,
    requestUrl,
    stores: {
      sessions: new MemoryStore(),
      states: new MemoryStore(),
    },
  });
}

export function createActorResolver() {
  // Vivarium advertises all its services on this origin.
  const plcUrl = env.PLC_URL || undefined;

  const handleServer = env.HANDLE_SERVER || undefined;

  return new LocalActorResolver({
    handleResolver: new CompositeHandleResolver({
      strategy: "http-first",
      methods: {
        dns: new NodeDnsHandleResolver(),
        http: handleServer
          ? new XrpcHandleResolver({ serviceUrl: handleServer })
          : new WellKnownHandleResolver(),
      },
    }),
    didDocumentResolver: new CompositeDidDocumentResolver({
      methods: {
        plc: new PlcDidDocumentResolver({ apiUrl: plcUrl }),
        web: new WebDidDocumentResolver(),
      },
    }),
  });
}
