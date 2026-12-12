# Getting Started

Clone the repo, `cd` to the directory and install deps:

```sh
pnpm i
```

Copy `.env.example` to `.env`:

```sh
cp ./.env.example ./.env
```

In one terminal start the local atmosphere services:

```sh
pnpm atmosphere
```

Seed the test account:

```sh
./scripts/seed-account.sh
```

In another terminal start the dev server:

```sh
pnpm dev
```

Login with `alice.vivarium.test`.
