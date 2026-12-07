# Publishing pi-notify-smart

Releases are published by **GitHub Actions with npm trusted publishing (OIDC)**.
There is no npm token on this machine, in CI, or in any secret store — nothing to leak,
nothing to rotate, and every published artifact carries provenance that points back to
the exact commit and the exact workflow run.

## The one door

```bash
cd ~/pi-notify-smart
# 1. everything green locally
npm test                       # 10 offline suites
npm run audit:publish          # no secret / no personal data in the package
# 2. bump the version, commit, push
#    package.json:  "version": "1.4.1"
#    extensions/pi-notify-auto.mjs + extensions/pi-notify-timeline.mjs: VERSION = "pkg-1.4.1"
git add -A && git commit -m "1.4.1: ..." && git push origin main
# 3. the tag releases it
git tag -a v1.4.1 -m "pi-notify-smart 1.4.1" && git push origin v1.4.1
```

`.github/workflows/publish.yml` then checks out that tag, requires **npm ≥ 11.5.1**,
verifies the tag equals `package.json`, runs the offline suite, runs the audit, and runs
`npm publish`. Provenance is generated automatically by trusted publishing (no
`--provenance` flag needed).

Watch it: `gh run watch` (or Actions → publish).

## One-time setup (done once, by the package owner)

1. **GitHub** — the repo must be allowed to mint OIDC tokens for npm:
   repo **Settings → Secrets and variables → Actions → Workflow permissions →
   Trusted publishing** (add `npm` as a allowed org/issuer). If the default stays
   *Read repository contents*, the workflow still sets `id-token: write` explicitly,
   so this page is optional but recommended.

2. **GitHub environment** — Settings → Environments → **New environment `npm-publish`**.
   Add *required reviewers* (yourself) if you want a human click before the publish job
   starts. The workflow declares `environment: npm-publish`, so the name must match.

3. **npm** — npmjs.com → your package → **Settings → Trusted publishing → Add publisher**
   (GitHub Actions):

   | Field | Value |
   |---|---|
   | Organization or user | `DobricLilujun` |
   | Repository | `pi-notify-smart` |
   | Workflow filename | `publish.yml` |
   | Environment name (optional) | `npm-publish` |

   With npm ≥ 11.15 the same can be done from a terminal that is logged in:
   `npm trust github --repo DobricLilujun/pi-notify-smart --file publish.yml --env npm-publish --allow-publish`

If any of those four identities differs (renamed workflow file, different branch, new
environment), npm refuses the publish — that is the trust boundary working, not a bug.

## Why the 404 you may have seen

`npm publish` with a **revoked or invalid** token fails as
`404 Not Found - PUT https://registry.npmjs.org/pi-notify-smart`. npm does not answer
401/403 to a bad credential, so a dead token looks like a missing package. Check
`npm whoami` first: if it 401s, the local credential is the problem, not the package.

Trusted publishing removes that class of failure: nothing to revoke, and the run either
matches the trusted publisher or it does not.

## Notes for the workflow author

- Do **not** add `registry-url:` to `actions/setup-node`: it writes a token-less
  `_authToken` line into the runner `.npmrc`, npm then skips the OIDC flow and fails with
  `ENEEDAUTH`.
- `--provenance` is unnecessary with trusted publishing; adding an explicit
  `NODE_AUTH_TOKEN` would override OIDC with the old credential.
- Trusted publishing requires npm ≥ 11.5.1 and Node ≥ 22.14; the workflow pins both.
- `package.json` `repository.url` must keep matching the GitHub repository, it is part of
  the provenance identity chain.
