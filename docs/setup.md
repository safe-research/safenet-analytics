# Setup

## One-time setup

1. **Create a Dune API key for the `safe` team.** In Dune, switch to the `safe` team context, open *Settings → API*, and create a key with **Read/Write** scope.
   - It must be a team key. Dune assigns new queries and dashboards to the account that owns the key. Deploys check the key with Dune's `whoami` endpoint and refuse any key that is not a key of team `safe` (configured in `dune/project.yaml`).
   - The Dune plan must include API query management. Dune lists the queries endpoints under its paid API plans.
2. **Add the key to GitHub** as the repository secret `DUNE_API_KEY` (*Settings → Secrets and variables → Actions*).
3. **Optional:** add `GNOSIS_RPC_URL` as a secret to use a private Gnosis Chain RPC for verification instead of `https://rpc.gnosischain.com`.
4. **Let the Deploy workflow record resource IDs on `main`.** After each deploy, the workflow commits `dune/state.json` to `main`. `main`'s ruleset only accepts pull requests that passed the preview and the status checks, and the workflow's `GITHUB_TOKEN` cannot bypass a ruleset. So the deploy commits with a token of the organization's **CI GitHub App**, which the ruleset lets through. One-time setup, by an organization admin:
   1. **Install the App.** The org-wide CI App needs *Repository permissions → Contents: Read and write*. Install it on `safenet-analytics`.
   2. **Give the Deploy job its credentials.** Under *Settings → Environments*, create `dune-production`, and under *Deployment branches and tags* allow `main` only. Add the App's ID as variable `CI_APP_ID` and its private key as secret `CI_APP_PRIVATE_KEY`. Only the Deploy job on `main` can read them. Organization-level secrets would work too, but every workflow on every branch could read them, and with them push to `main` past the ruleset. The workflow narrows its token to this repository and *Contents: write*.
   3. **Let the App bypass the ruleset.** Under *Settings → Rules → Rulesets*, open `main`'s ruleset and add the App to the *Bypass list*. Remove any *Deploy keys* entry, delete the old deploy key under *Settings → Deploy keys*, and delete the old secret `DEPLOY_STATE_SSH_KEY`.

   **Signed commits.** Every commit CI makes goes through GitHub's API (`scripts/commit-staged.ts`): the deploy's `state.json` commit, the preview state on `dune-preview-state` and the `rewards-sync/*` branches. GitHub signs those commits, so *Require signed commits* can be turned on for all branches.

   Commits made with the App's token start workflows, but Deploy ignores changes to `dune/state.json` alone. Without the App's credentials, Deploy stops before deploying, with an error that points here. If recording ever fails anyway, the deploy has still happened: run *Deploy* again on `main`, and it finds the unrecorded resources by name and slug (`adopt`) and records them. Then run *Refresh* by hand, because Refresh follows only deploys started by a push. A query without a recorded ID fails the refresh, but every other query is still refreshed.
5. **Run the first deployment:** *Actions → Deploy → Run workflow* on `main`, first with *dry run*, then without. Alternatively, merging any change under `dune/` deploys.
6. **Check the first deploy:**
   - The deploy log shows `Dune account: safe (team_…)` and records the Beta dashboard's IDs in `dune/state.json` under `protected`.
   - `https://dune.com/safe/safenet` and the section dashboards exist, and every link between them works (the deploy log lists them under *Links*).
   - The *Refresh* workflow ran after the deploy, and its verification step reports `"mismatches": []`.
   - The layout looks as intended. The 6-column grid in `src/config.ts` is taken from the official CLI's examples and is not documented by Dune. If widths look wrong, adjust `GRID_COLUMNS` and the positions in `dune/dashboards/`.
   - Move new dashboards into the safe team's **Safenet** folder (one-time UI step; the API cannot assign folders, see [dune-api.md](dune-api.md)).

## Rewards sync

*Sync rewards* (`.github/workflows/sync-rewards.yml`) runs daily at 04:47 UTC and by hand.

- **What it syncs:** the published staking rewards. Aegis comes from the ENS name `rewards.safenet-gov.eth` via IPFS; Beta comes from the frozen safenet-data git history. It also derives the commission split from the published payouts and chain data; no reward scripts run ([staking.md](metrics/staking.md#commission-split)).
- **Incremental:** a day without a new ENS contenthash downloads no rewards data and changes no file, so nothing else happens.
- **When the data changes:**
  - it pushes `rewards-sync/<rewardsUntil>-<root>` and dispatches Validate on it;
  - it opens an **issue** titled *Sync published rewards through …*, or updates the open one with the same title;
  - the issue has a **Create the pull request** link, with the title and `Closes #<issue>` filled in.

  Opening that pull request starts Validate and Preview like any other, and merging it closes the issue.
- **Why an issue, not a pull request:** the `safe-research` organization does not let GitHub Actions create pull requests. A person opening the pull request also means its checks run normally.
- **An open pull request for the branch:** the sync updates the branch and dispatches that pull request's preview, because pushes made with `GITHUB_TOKEN` start no workflows.
- **Credentials:** it uses `GITHUB_TOKEN` and writes only its own branch, through the API so the commit is signed. It deliberately does not use the CI App, which bypasses `main`'s ruleset (step 4 above).

No setup is needed. Optional secrets `GNOSIS_RPC_URL` and `ETHEREUM_RPC_URL` are used if set.

## Local use

Requires Node.js 22.18 or later (`.nvmrc`); Node runs the TypeScript sources directly.

```sh
npm ci
npm test                    # unit tests, including deploys against a fake Dune API
npm run validate            # offline checks of dune/
export DUNE_API_KEY=...     # a safe team key
npm run dune -- whoami
npm run plan                # dry run against Dune
npm run verify:transaction-checks
```

Deploy from CI rather than locally, so `dune/state.json` on `main` stays the record of what is deployed. If you do deploy locally, commit the updated `dune/state.json`.
