"use server";

import { env } from "cloudflare:workers";
import { isAtprotoDid } from "@atcute/identity";
import { isHandle } from "@atcute/lexicons/syntax";
import { redirect } from "@jundle/rsc/actions";
import * as s from "remix/data-schema";
import { getContext } from "remix/middleware/async-context";

import { LoginSchema } from "./auth.shared.ts";
import { createActorResolver } from "#lib/atcute";
import { Auth } from "remix/middleware/auth";

type AtmosphereLoginResult =
  | {
      success: true;
    }
  | {
      success: false;
      error: string;
      handle?: string;
    };

export async function atmosphereLogin(
  _: AtmosphereLoginResult | undefined,
  formData: FormData,
): Promise<AtmosphereLoginResult> {
  try {
    const c = getContext();

    const resolver = createActorResolver();

    const parsed = s.parseSafe(LoginSchema, formData);
    if (!parsed.success) return { success: false, error: "Invalid request." };
    const { handle, returnTo } = parsed.value;
    if (!isHandle(handle)) return { success: false, error: "Invalid handle.", handle };

    const resolved = await resolver.resolve(handle);

    if (!isAtprotoDid(resolved.did)) {
      return { success: false, error: "Could not resolve a valid did from handle.", handle };
    }

    const stub = env.USER_SESSION.getByName(resolved.did);
    redirect(await stub.authorize({ returnTo, url: c.request.url }));
    return { success: true };
  } catch (reason) {
    console.error(reason);
    return { success: false, error: "An unknown error occured." };
  }
}

type LogoutResult =
  | {
      success: true;
    }
  | {
      success: false;
      error: string;
    };

export async function logout(): Promise<LogoutResult> {
  try {
    const c = getContext();
    const auth = c.get(Auth);
    const identity = auth?.ok ? auth.identity : null;
    if (!identity) return { success: false, error: "Not logged in." };

    const stub = env.USER_SESSION.getByName(identity.did);
    await stub.logout({ url: c.request.url });
    c.session.unset("auth");
    redirect("/");
    return { success: true };
  } catch (reason) {
    console.error(reason);
    return { success: false, error: "An unknown error occured." };
  }
}
