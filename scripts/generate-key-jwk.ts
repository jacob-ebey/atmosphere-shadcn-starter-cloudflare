import { generateClientAssertionKey } from "@atcute/oauth-node-client";

// generateClientAssertionKey returns a JWK directly
const jwk = await generateClientAssertionKey("main", "ES256");
console.log(JSON.stringify(jwk));
