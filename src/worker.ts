import { router } from "./router.tsx";

import { UserSession } from "./durable-objects/user-session.ts";

export { UserSession };

export default {
  fetch(request: Request): Promise<Response> {
    return router.fetch(request);
  },
};
