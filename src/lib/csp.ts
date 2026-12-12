import { ReactSecurityPolicy } from "@jundle/rsc/remix";
import type { Middleware } from "remix/router";

export function csp(): Middleware {
  return (c, next) => {
    const nonce = crypto.randomUUID();
    const csp = [
      `script-src 'self' 'nonce-${nonce}'${import.meta.env.DEV ? " 'unsafe-eval'" : ""}`,
      `style-src 'self' 'nonce-${nonce}' https://fonts.googleapis.com`,
      `font-src 'self' https://fonts.gstatic.com`,
    ].join("; ");

    c.set(ReactSecurityPolicy, {
      csp,
      nonce,
    });
    return next();
  };
}
