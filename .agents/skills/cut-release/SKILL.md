---
name: cut-release
description: Use when asked to cut, publish or ship a release of Blowhorn Tells, to put a new version live on tells.blowhorn.ai, to publish the blowhorn-tells npm package, or when a Tells release, npm publish or Worker deploy failed or needs rolling back.
---

# Cut a Tells release

A Tells release is one version in two places: the Cloudflare Worker behind
https://tells.blowhorn.ai and the `blowhorn-tells` npm package. **The release is done when the Worker
was deployed from the release tag, the live site matches that tag, and npm serves that version.**

| Step | Who does it |
| --- | --- |
| Draft notes and the next `vX.Y.Z` | Release Drafter, on every push to `master` |
| Publish the draft (creates the tag) | You, step 3 |
| npm publish | `publish-blowhorn-tells.yml`, started by publishing the release |
| **Build, test, migrate and deploy the Worker from the tag** | **You start `deploy.yml` on the tag, step 4. Publishing does not.** |
| Homebrew formula | `blowhorn-ai/homebrew-tap` polls npm; nothing to do |

`deploy.yml` also deploys `master` every day at 08:23 UTC. That keeps merged work flowing to the site
between releases. It does not replace step 4, and it undoes a rollback (see below).

Run everything from an up-to-date checkout of `blowhorn-ai/tells`, in one shell. If `gh` answers 401 while
`gh auth status` lists a working account, an invalid `GITHUB_TOKEN` is shadowing it:
`unset GITHUB_TOKEN GH_TOKEN`.

## 1. Check that master is releasable

```bash
git fetch origin master --tags
SHA=$(git rev-parse origin/master); echo "$SHA"
gh run list --workflow ci.yml --commit "$SHA" --json status,conclusion
gh run list --workflow release-drafter.yml --commit "$SHA" --json status,conclusion
gh run list --workflow deploy.yml --limit 3 --json databaseId,headSha,status,conclusion,createdAt
gh run list --workflow publish-blowhorn-tells.yml --limit 1 --json displayTitle,conclusion
```

- CI and Release Drafter must both be `success` for `$SHA`. Wait for a run in progress. Stop on a failure.
- Note the newest successful deploy's `databaseId` and `headSha`. It is the usual rollback target if this release goes wrong.
- If the last npm publish failed, read its log first: `gh run view <id> --log-failed`. `E404 ... PUT
  https://registry.npmjs.org/blowhorn-tells` means npm does not trust the workflow. An npm owner has to set
  up trusted publishing (README, "Release") and a new setting lapses unless a publish uses it within 2 days. Tell the
  maintainer and get a decision before publishing: fix it first, or ship the Worker now with npm to follow.
- A new file in `migrations/` must be listed in `EXPECTED_PENDING` in `scripts/apply-d1-migrations.mjs`,
  or the deploy refuses to run.

## 2. Choose the version

```bash
gh release list --json tagName,isDraft --jq '.[] | select(.isDraft) | .tagName'   # expect exactly one
TAG=v0.0.0   # the draft's tag
gh release view "$TAG" --json body --jq .body
LAST=$(gh release list --exclude-drafts --exclude-pre-releases --limit 1 --json tagName --jq '.[0].tagName')
git log --oneline "$LAST..$SHA"
```

The draft is always the next patch version. Keep it unless the maintainer asked for a minor or major
version; then rename the draft: `gh release edit "$TAG" --tag v0.4.0 --title v0.4.0`, and set `TAG` to match.
The tag must be `v` plus semver: `node scripts/release-version.mjs "$TAG"` checks it and prints the npm dist-tag.
`package.json` needs no bump, because the publish workflow takes the version from the tag.

No draft, or more than one: stop and ask.

## 3. Publish the release

This is public and starts the npm publish. `--target` pins the tag to the commit you checked, even if `master` moves.

```bash
gh release edit "$TAG" --target "$SHA" --draft=false --latest
# prerelease instead: gh release edit "$TAG" --target "$SHA" --draft=false --prerelease --latest=false
git fetch origin --tags && git rev-parse "$TAG^{commit}"   # must print $SHA
```

## 4. Deploy that version to the Worker

Start this straight away, also when the site already matches `master`. It takes about 5 minutes and does not wait for npm.
A prerelease is npm-only: skip steps 4 and 5 unless the maintainer wants it on the live site.

```bash
gh workflow run deploy.yml --ref "$TAG"
sleep 10
gh run list --workflow deploy.yml --branch "$TAG" --limit 1 --json databaseId,headSha,status
gh run watch <databaseId> --exit-status
gh run view <databaseId> --log | grep -E 'Current Version ID|so nothing was deployed'
```

`headSha` must be `$SHA`. The log must show a `Current Version ID`: without the Cloudflare secrets the run is
green and deploys nothing.

If you come back to a tag later, first check that the site has not moved past it. When the newest successful
deploy's `headSha` is a descendant of the tag (`git merge-base --is-ancestor "$TAG" <headSha>`), the version is
already live and deploying the tag would take the site backwards. Skip to step 6.

## 5. Verify the live site

Tells shows no version number, so compare what the site serves with the tag's files:

```bash
git rev-parse --verify "$TAG^{commit}" && git ls-tree -r --name-only "$TAG" -- public \
  | grep -v '/_redirects$' | xargs -P 8 -I{} sh -c '
    path=${2#public/}; want=$(git show "$1:$2" | shasum)
    got=$(curl -fsS "https://tells.blowhorn.ai/${path%index.html}" | shasum)
    [ "$want" = "$got" ] && echo same || echo "DIFFERS $2"' _ "$TAG" {} | sort | uniq -c
curl -fsS https://tells.blowhorn.ai/api/ping | jq .ok
```

Pass: one `same` line with a count, no `DIFFERS`, and `true`. This proves the static files; the deploy run's `headSha` and
Version ID prove the Worker code. Then open https://tells.blowhorn.ai in a normal browser and see the checks
finish with a verdict.

## 6. Verify npm

```bash
gh run list --workflow publish-blowhorn-tells.yml --branch "$TAG" --limit 1 --json databaseId,status,conclusion
npm view blowhorn-tells dist-tags
```

`latest` (or `next` for a prerelease) must be the new version. A green run is not enough on its own.

## 7. Report

Report every line, with its evidence. A line that is not true makes the release incomplete, and the report says so first.

- **Release:** tag, commit, URL
- **Worker:** deploy run URL, Version ID
- **Live site:** comparison result, browser check
- **npm:** dist-tag now served, publish run URL
- **Left to do:** what, and who has to do it

## When something fails

The two halves fail separately. Fix the failed half and rerun that run. A new version number fixes neither.
Announce only the half that is verified: the site after step 5, `npm i -g blowhorn-tells` after step 6.

Find the runs from the tag, not from `master`, which may have moved:

```bash
SHA=$(git rev-parse "$TAG^{commit}")
gh run list --workflow deploy.yml --branch "$TAG" --limit 1 --json databaseId,conclusion
gh run list --workflow publish-blowhorn-tells.yml --branch "$TAG" --limit 1 --json databaseId,conclusion
gh run list --workflow ci.yml --commit "$SHA" --json conclusion     # success = every test passed in CI
```

Before rerunning a deploy, repeat the "moved past it" check at the end of step 4.

| Failure | What to do |
| --- | --- |
| Deploy: a test failed | Nothing was deployed; the site is unchanged. Read `gh run view <id> --log-failed`. If the same test passed in CI on `$SHA`, run `gh run rerun <id> --failed` once and report the flaky test. If it fails again, it is a real failure: fix it on `master` and cut the next patch. |
| Deploy: "Refusing to apply: pending migrations" | Nothing was deployed. Review the migration, add it to `EXPECTED_PENDING` through a PR, cut the next patch. |
| Deploy: the wrangler step failed | Migrations may already be applied. Fix the cause (usually the token's rights), then rerun. |
| npm: `E404` on `PUT` | An npm owner sets up trusted publishing, then `gh run rerun <id> --failed`. The Worker is unaffected. |
| npm already has the version | The run skips the publish and passes. npm versions cannot be replaced; ship a fix as the next patch. |

Deploy only through `deploy.yml`. `pnpm run deploy` from a laptop skips the tests and the migration guard and ships
whatever is in the working tree.

## Roll back the Worker

Use this when the site is live but wrong. It changes production and pauses the daily deploy, so get the
maintainer's go-ahead unless they asked for the rollback.

1. **Pick the target.** Take the newest successful deploy that did not have the fault (`gh run list --workflow deploy.yml`).
   A daily deploy may have shipped the bad code before the release did, so compare its start time with
   when the fault began. The previous release tag is usually older than that deploy. If the good and bad
   deploys have the same `headSha`, the code is not the cause: look at D1, the IP provider and
   configuration instead.
2. **Check migrations.** `git diff --stat <good-sha> <bad-sha> -- migrations`. A rollback does not undo
   a D1 migration. If one was added, confirm the old code still works with the new schema first.
3. **Restore the old version.** Fastest: Cloudflare dashboard > Workers > `blowhorn-tells` > Deployments > Rollback, or
   `pnpm exec wrangler rollback <version-id>` where `pnpm exec wrangler whoami` shows a login. The version ID is in the good
   run's log (`Current Version ID`). It takes seconds and needs no tests or build.
   Without Cloudflare access, deploy the good commit from a temporary branch (about 5 minutes):

   ```bash
   git push origin <good-sha>:refs/heads/rollback/<bad-tag>
   gh workflow run deploy.yml --ref rollback/<bad-tag>     # watch it as in step 4
   git push origin --delete rollback/<bad-tag>             # after the run succeeds
   ```

4. **Stop the daily deploy from undoing it**, once no deploy run is queued or in progress: `gh workflow disable deploy.yml`.
   The next daily run would put the bad code straight back. It is set for 08:23 UTC but often starts hours late, so a
   quiet morning does not mean it is over.
5. **Verify** with step 5, using the good commit as `TAG`.
6. **Hand over.** Tell the maintainer which commit is live, how you checked it, and that daily
   deploys are off, so nothing merged reaches the site. To resume: revert or fix on `master`, `gh workflow enable deploy.yml`, cut the next patch.

Leave the bad release and its tag in place. If the npm package is bad too, an npm owner can point `latest` back:
`npm dist-tag add blowhorn-tells@<good-version> latest`.
