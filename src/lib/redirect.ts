export function getSafeReturnTo(returnTo: string | null): string | undefined {
  if (returnTo == null || returnTo === "") {
    return undefined;
  }

  let isSafePath = returnTo.startsWith("/") && returnTo.startsWith("//") === false;
  return isSafePath ? returnTo : undefined;
}
