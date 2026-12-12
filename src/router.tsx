import "server-only";

import { reactActions, reactRenderer } from "@jundle/rsc/remix";
import { createRouter, type RouterContext } from "remix/router";
import { asyncContext } from "remix/middleware/async-context";
import { cop } from "remix/middleware/cop";

import "./browser.tsx";
import "./styles.css";

import { Document } from "./components/document.tsx";
import auth from "./controllers/auth.ts";
import { createAuth } from "./lib/auth.ts";
import { csp } from "./lib/csp.ts";
import { createSession } from "./lib/session.ts";
import { routes } from "./routes.ts";
import { Home } from "./routes/home.tsx";

export const router = createRouter({
  middleware: [
    asyncContext(),
    cop(),
    csp(),
    createSession(),
    createAuth(),
    reactActions(),
    reactRenderer(Document),
  ],
});

router.map(routes.home, async (c) => c.render(<Home />));
router.map(routes.auth, auth);

export type AppContext = RouterContext<typeof router>;

declare module "remix" {
  interface RouterTypes {
    context: AppContext;
  }
}
