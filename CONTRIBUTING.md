# Contributing

Thanks for taking the time. This is a small project with one maintainer, so the most useful
contributions are bug reports with a reproduction, and small, focused pull requests.

## Getting set up

You need Node.js 22 or newer and Docker if you want to run the app.

```bash
cd api && npm ci
cd ../web && npm ci
```

Run the stack locally:

```bash
# terminal 1: API on :3100 (SQLite file and secrets under ./data and ./secrets)
cd api && npm run dev

# terminal 2: Vite dev server on :5173, proxying /api to :3100
cd web && npm run dev
```

The full deployment shape (one image, secrets, `docker compose up -d --build`) is in the
[README](README.md).

## Before you open a pull request

Run the same four commands the CI runs:

```bash
cd api && npx tsc -p tsconfig.json --noEmit && npx vitest run && npm run build
cd ../web && npx tsc --noEmit && npm run build
```

The `vite build` chunk-size warning is expected; do not silence it by changing code.

## The rules that matter

- **No new dependencies.** `node:crypto`, SQL and hand-written code cover what the app needs. A pull
  request that adds one will be asked to remove it.
- **One concern per file.** A new backend file is added to the layout list in `README.md`.
- **HTTP routes live in `api/src/routes.ts`**, inside `registerRoutes`. Validate request bodies and
  user-supplied identifiers, bind SQL parameters, escape shell arguments with `sq()`.
- **Tests cover rules and the HTTP surface**, not the UI: `app.inject()` against a Fastify instance,
  `openDb(':memory:')` for a database. A new endpoint or a new refusal needs a test, and the negative
  case matters as much as the positive one. No React test tooling.
- **Never log or return secrets**: host passwords, kubeconfigs, webhook URLs, registry credentials,
  environment values, terminal input and output.
- **Style:** two spaces, single quotes, semicolons, `type: module`, `.js` extensions on local imports.
  Match the file you are editing; unrelated reformatting makes a diff unreviewable.
- **The UI** goes through `web/src/api.ts` (`api<T>()`), shared components in `ui.tsx` and
  `components.tsx`, colours from the CSS variables in `styles.css`. Every page must work at 1280 px,
  below 640 px and in both themes.
- **Audit and tokens:** an admin action logs an audit event with the actor and a category; an endpoint
  that runs commands or writes files is session-only (see `SESSION_ONLY_RULES` in `api/src/tokens.ts`).

## Commits and pull requests

- One logical change per commit. Subject in the imperative with a scope prefix: `feat(api)`,
  `feat(web)`, `fix(api)`, `docs`, `test`.
- Branch from `main`, keep `main` green, open a pull request against `main`.
- The pull request body says what changed, which commands you ran with their counts, what you
  verified by hand, and what you could not verify. "Tests pass" alone is not enough.
- Sign off your commits (`git commit -s`): the project uses the
  [Developer Certificate of Origin](https://developercertificate.org/) instead of a CLA.

## Reports

- Bugs: use the issue template. Include the version from `/api/version` or the footer, the host OS
  and Docker version, and the relevant log lines **with secrets redacted**.
- Security: do not open an issue. See [SECURITY.md](SECURITY.md).

## The site and the demo

The project page in `site/` is published to GitHub Pages by `.github/workflows/pages.yml`, and the
demo in `demo/index.html` is published beside it. Both use synthetic data only (`host-01`, `nas-01`,
`media-01`, `10.0.0.x`, public images); never add a real host name, address or screenshot of a real
installation. Preview the site with:

```bash
sh scripts/build-pages.sh /tmp/pages && python3 -m http.server -d /tmp/pages 8099
```
