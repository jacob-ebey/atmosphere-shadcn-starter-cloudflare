"use server-entry";

import { getContext } from "remix/middleware/async-context";
import { Auth } from "remix/middleware/auth";

import { LoginForm, LogoutForm } from "./home.client.tsx";

export function Home() {
  const c = getContext();
  const auth = c.get(Auth);
  const identity = auth?.ok ? auth.identity : null;

  return (
    <main className="m-6">
      <title>Atmosphere Template</title>
      <meta name="description" content="A starter template" />
      {identity ? (
        <LogoutForm>
          <pre className="overflow-x-auto">
            <code>{JSON.stringify(identity, null, 2)}</code>
          </pre>
        </LogoutForm>
      ) : (
        <LoginForm />
      )}
    </main>
  );
}
