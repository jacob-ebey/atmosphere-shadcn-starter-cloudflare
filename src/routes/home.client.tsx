"use client";

import { useActionState } from "react";

import { atmosphereLogin, logout } from "#actions/auth";
import { Input } from "#components/ui/input";
import { Button } from "#components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "#components/ui/card";
import { Alert, AlertDescription } from "#components/ui/alert";

export function LoginForm() {
  const [state, action, pending] = useActionState(atmosphereLogin, undefined);

  return (
    <Card className="mx-auto w-full max-w-lg">
      <CardHeader className="space-y-1">
        <CardTitle className="text-2xl">Login</CardTitle>
        <CardDescription>Enter your handle to continue.</CardDescription>
      </CardHeader>
      <CardContent>
        <form action={action} className="space-y-4">
          <div className="space-y-2">
            <Input
              name="handle"
              placeholder="your.handle"
              autoComplete="username"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              required
              disabled={pending}
            />
          </div>

          <Button type="submit" className="w-full" disabled={pending} focusableWhenDisabled>
            {pending ? "Logging in..." : state?.success === true ? "Redirecting..." : "Login"}
          </Button>

          {state?.success === false && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{state.error}</AlertDescription>
            </Alert>
          )}
        </form>
      </CardContent>
    </Card>
  );
}

export function LogoutForm({ children }: { children?: React.ReactNode }) {
  const [state, action, pending] = useActionState(logout, undefined);

  return (
    <Card className="mx-auto w-full max-w-lg">
      <CardHeader className="space-y-1">
        <CardTitle className="text-2xl">Logout</CardTitle>
      </CardHeader>
      <CardContent>
        <form action={action} className="space-y-4">
          {children}

          <Button type="submit" className="w-full" disabled={pending} focusableWhenDisabled>
            {pending ? "Logging out..." : state?.success === true ? "Redirecting..." : "Logout"}
          </Button>

          {state?.success === false && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>{state.error}</AlertDescription>
            </Alert>
          )}
        </form>
      </CardContent>
    </Card>
  );
}
