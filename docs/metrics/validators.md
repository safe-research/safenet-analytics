# Validators

The **Validators** section of [dune.com/safe/safenet](https://dune.com/safe/safenet) shows who attests for Safenet Aegis. It covers:

- membership of the attestation set and Ethereum staking registration, which are separate;
- stake, with self-stake, delegated stake and stake shares;
- observed signing participation;
- published rewards;
- outstanding withdrawals per validator.

Stake and withdrawals reuse the [Staking](staking.md) models and definitions unchanged.

## Panels

| Panel | Query / visualization | Scope |
| --- | --- | --- |
| Data as of | `validator_overview/freshness` | Gnosis Chain block and time |
| Validator overview | `validator_overview/table` | now |
| Stake by validator status | `validator_stake_status/table` | now |
| Signing participation by window | `validator_participation_windows/table` | rolling 24 h, 7 d, 30 d, Aegis |
| Participation history | `validator_participation_daily/heatmap` (pivot table, validator × day) | last 30 days |
| Stake distribution history | `validator_stake_daily/area` (stacked by validator), `validator_stake_split_daily/area` (self / delegated / unattributed) | all time, Beta then Aegis |
| Reward history | `validator_rewards_periods/bars` and `/table` | published periods |
| Realized APR by validator | `staking_rewards_apr_by_validator/table` (shared with Staking, [staking.md](staking.md#realized-apr)) | completed reward periods |
| Validator staker rewards | `validator_rewards_by_staker/table` | latest published root |
| Withdrawal exposure | `validator_withdrawal_exposure/bars` (horizontal, stacked) | now |

Panels titled *now* show current state. The others are history, and the two are never mixed in one panel.

Each validator has one colour in every chart and image (`src/validators.ts`, checked by `test/validators.test.ts`). Names come from [safenet-data](https://github.com/safe-fndn/safenet-data/blob/main/assets/validator-info.json) through `safenet_participant_labels`; unknown validators show their address. Validator addresses link to gnosisscan, staker addresses to Etherscan, and ceremony and share transactions to gnosisscan.

## How Aegis attests

Sources are `safe-research/safenet` at `4ed5101`: `contracts/src/Consensus.sol`, `FROSTCoordinator.sol` and `interfaces/IConsensus.sol`.

- **Epochs and groups.** Each epoch has its own FROST signing group.
  - Epoch 0 uses the *genesis group* given to the Consensus constructor (`getEpochGroupId(0)` = `0x965f…0000`).
  - Every later epoch is staged by `EpochStaged(activeEpoch, proposedEpoch, rolloverBlock, groupId, …)`. It becomes active at its `rolloverBlock` (`_epochsWithRollover`); `EpochRolledOver` is lazy bookkeeping.
  - An epoch lasts until the next one's rollover block, which is a few hours.
  - At block 48971624 (2026-10-27) there were 155 epochs, and 34008 was active.
- **Members.** Members of a group are the participants that confirmed its key generation: `FROSTCoordinator.KeyGenConfirmed(gid, participant, …)`.
  - The coordinator (`0xc6b3…5b78`, deployed at Gnosis block 48617821) is shared with the Aegis testnet. Only groups named by Aegis Consensus count; testnet and failed key generations never do.
  - The genesis group's key was generated on 2026-10-14, with context 0. Its `KeyGen` therefore does not name Consensus, which is why groups are taken from Consensus, not from the KeyGen context.
  - Nothing could be attested before 2026-10-14, consistent with the first Aegis request that day.
- **Ceremonies.**
  - `Sign(initiator, gid, message, sid, sequence)` starts a ceremony, and `SignCompleted(sid, selectionRoot, signature)` completes it.
  - `SignShared(sid, selectionRoot, participant, z)` is one validator's share. The contract warns that a share is evidence of signing only under a selection root the consumer recognises.
  - Rule: **a validator signed a ceremony if and only if it has a `SignShared` with the selection root of that ceremony's `SignCompleted`.** This is also how safenet-data's `participation_rate_14d` and the Safenet explorer count.
  - An aggregate attestation (`TransactionAttested`) never counts for an individual validator.
- **Aegis ceremonies** are those whose `Sign` initiator is Aegis Consensus.
  - Anyone can call `sign()` on any group. One ceremony on epoch 33994's group was started by the Core Contributors validator address itself; it is not an attestation and is excluded.
  - The purpose is *transaction* when the signature id appears in a `TransactionAttested`, as the reward scripts count it. It is *epoch_rollover* when the id appears in an `EpochStaged`.

## Definitions

### Attestation set and staking registration

They are separate attributes.

- **Attestation set**: membership of the active epoch's group, now. For history, it is the epoch's own group at the time, never today's set applied backwards.
- **Staking registration**: `staking_validators.staking_status` from the Staking section: registered, deregistered or never registered.

Being listed in safenet-data establishes neither.

At block 48971624:

| Validator | Attestation set | Staking registration |
| --- | --- | --- |
| Gnosis, Greenfield, Core Contributors, Safe Labs | member (epoch 34008) | registered |
| RockawayX | left: last member in epoch 33924, out from 33925 (block 48852000) | registered |
| Blockchain Capital | never a member | deregistered on 2026-10-23, 2.8M SAFE still staked |

### Stake backing the live set

Stake comes from the Staking section (`staking_validators`): active stake, and self-stake from the Aegis registered staker.

- **Total contract stake** is the Staking headline.
- **Stake backing the live set** is stake on validators both registered for staking *and* in the current attestation set.
- `validator_stake_status` splits the total into:
  - backing the live set;
  - registered but not in the set;
  - on deregistered validators.

  The rows add up to the total.
- Shares in the overview have explicit denominators:
  - **share of contract stake** = validator stake / total contract stake;
  - **share of live-set stake** = validator stake / stake backing the live set, blank for validators outside it.

### Observed signing participation

Observed signing participation = recognised signature shares ÷ completed Aegis ceremonies of the validator's groups.

- Ceremonies are counted by completion time.
- Pending ceremonies (no `SignCompleted`) are no opportunity.
- With no eligible ceremony (not a member, or none happened) the rate is *n/a*: blank in the per-day pivot table, "n/a" in the overview, no row in the windows table. It is never 0%.
- **Last signature share** is the time and transaction of the last recognised share. It never reflects staking activity.

Aegis all time, at block 48971624:

| Validator | Signed / eligible |
| --- | --- |
| Gnosis, Greenfield, Safe Labs | 617 / 617 |
| Core Contributors | 616 / 617 |
| RockawayX | 122 / 126 (member until epoch 33924) |

### Participation used for rewards

This follows the reward scripts (`safe-fndn/safenet-staking-scripts`, `src/data/attestations.ts`): recognised shares on transaction ceremonies ÷ **all** attested transaction ceremonies completed in the period, member or not, counted up to the period's settlement block.

- The overview shows it for the current, unsettled two-week period, and the windows table as *reward basis*.
- Payouts use settled periods, a 75% threshold and a 3.5M SAFE minimum self-stake for commission. These are part of the rewards proposal pending SafeDAO approval; the dashboard shows the rates, not payout decisions.

### Stake history

`validator_stake_daily` applies the Staking rules (deposits − withdrawal requests, `staking_events`) per validator and UTC day, from 2026-03-04. A day's rows add up to `staking_daily.active_stake`.

`validator_stake_split_daily` splits each day into three parts, using the staker registered at the end of that day (`validator_staker_history`):

| Part | Meaning |
| --- | --- |
| self-stake | stake of the validator's registered staker that day |
| delegated | everyone else's stake |
| unattributed | stake on a validator with no registered staker that day; the split is unknown |

Registrations are by era: `ValidatorStakerSet` on the Beta Consensus `0x2236…cEE9` before the Aegis start (2026-10-07 13:51:55 UTC), and on Aegis Consensus after. Days from 2026-10-07 are Aegis.

### Rewards

`npm run sync:validator-rewards` is incremental: it reuses what is recorded and downloads only rewards DBs whose CID is new, with the previous period's DB to compare against. A run without a new ENS contenthash downloads nothing and leaves every file unchanged. A new validator staker or beneficiary, or `--full`, reads everything again. It copies the published rewards into `dune/data/validator-rewards.json` and the `safenet_validator_rewards` and `safenet_reward_breakdown` queries. There are two sources:

- **Beta:** [safenet-data `assets/rewards`](https://github.com/safe-fndn/safenet-data/tree/main/assets/rewards), at its last rewards commit `276526f` (`BETA_REWARDS_REF`). The mirror is frozen and will not be updated.
- **Aegis:** the source of truth on chain. The resolver's `ContenthashChanged` history for the ENS name `rewards.safenet-gov.eth` pins each rewards DB on IPFS, which is fetched as a CAR (`src/rewards-ipfs.ts`). Every block is verified against its CID, and the root CID must equal the contenthash. The first pinned DB is the Beta-final one (root `0x6689…`, the same as git). The second and third are the first two Aegis periods. Gateways are tried in order (`IPFS_GATEWAY_URL`, default Filebase then Pinata), because Pinata's public gateway refuses content not pinned with it. Each attempt times out after 120 s. With `IPFS_CACHE_DIR` set (CI caches `.cache/ipfs` across runs), verified CARs are kept by CID and verified again when read, so only new CIDs are downloaded.

- **Periods.**
  - Each published `latest.json` is a Merkle root of the Ethereum distributor.
  - Roots since the launch reset (the last index with `tokenTotal` 0, "Clear rewards of test data for launch") are recorded; earlier ones were test data.
  - A root with a new `rewardsUntil` ends a period. A root with the same `rewardsUntil` is a re-issue, such as a KYC release, and is merged into its period.
  - So far: 18 roots. There are 13 Beta periods from 2026-04-07 to 2026-10-06, of about 346,151 SAFE each, and two Aegis periods:
    - 2026-10-13 to 2026-10-27: 223,076.92 SAFE, of which 192,307.69 are staking rewards and 30,769.23 are Sentinel grants. Root `0xab63…711e`, set on chain on 2026-11-04.
    - 2026-10-27 to 2026-11-10: also 223,076.92 SAFE, with 192,307.69 of staking rewards and 30,769.23 of Sentinel grants. Root `0xe65e…c23d`, pinned by ENS in Ethereum block 26442342 on 2026-11-18.
  - Aegis periods are two weeks from 2026-10-13. 2026-10-06 to 2026-10-13 is the gap between the programmes.
  - An ended Aegis period that is not published appears as *not yet published*, with no amounts.
- **Allocated** in a period = change in cumulative published amounts (cumulative + KYC-withheld) from the previous period's last root. It splits by recipient:

  | Recipient | Allocation |
  | --- | --- |
  | Validator stakers | addresses registered as a validator's staker during the period, Beta or Aegis, and the **commission beneficiaries** of a verified split: their **commission and own-stake reward together**; the published files do not split them. Greenfield's commission goes to its DelegateRegistry delegate `0xafb0…a56d`, which would otherwise count as a delegator. |
  | Delegators | the rest, minus Sentinel grants |
  | Sentinel grants | from `sentinelTokenTotal`; none in Beta |

- **Commission.** Not published. The sync derives the split from the published payouts and chain data, and records it only if it reproduces every published payout ([staking.md](staking.md#commission-split)). This covers Beta and Aegis: all 13 Beta periods are derived, with Beta's 1-SAFE minimum payout. A period whose payouts cannot be reproduced reads *split not verified* (Beta: *Beta: split not derivable*).
  - 2026-10-13 to 2026-10-27 is derived with every payout reproduced exactly, and equals the reward scripts' own split for all 846 recipients (test fixture). Commission is 5,574.52 SAFE. The per-validator rewards and APR are in [staking.md](staking.md#first-Aegis-period-2026-10-13-to-2026-10-27).
  - 2026-10-27 to 2026-11-10 is derived with all 879 payouts reproduced exactly (849 recipients). Commission is 7,372.56 SAFE.
  - A later period without a verified split reads *split not verified*.
- **Claimed / claimable.**
  - Claims are the distributor's `Claimed(account, amount)` events (`safenet_reward_events`), attributed by **address only**.
  - Claimable = published cumulative (not withheld) − claimed, shown when the latest root is set on chain.
  - A validator staker's amount may also include rewards on its delegations to other validators.
  - Delegators' claims are not attributed to validators.

### Withdrawal exposure

Outstanding withdrawal requests per validator now come from `staking_withdrawals`: waiting and claimable, as in the Staking section. Labels add *(not in attestation set)* or *(deregistered)*.

## Models

All are shared, with `refresh: none`. They read Dune's decoded Consensus and FROSTCoordinator tables, Aegis and Beta (see [decoding.md](../decoding.md)).

### validator_epochs

One row per Aegis epoch:

- `epoch`, `group_id`;
- `active_from_block`, `active_to_block` (exclusive);
- `active_from`, `active_to`;
- `status`: active, past or staged;
- `rollover_signature_id`, `staged_at`, `staged_tx`;
- `as_of_block`, `as_of_time`.

### validator_membership

One row per (epoch, validator) in its group: the epoch's fields, plus `confirmed_at` and `epoch_status`.

### validator_ceremonies

One row per Aegis ceremony and member of its group:

- `sid`, `group_id`, `epoch`, `validator`, `initiated_at`;
- `completed`, `completed_at`, `completed_block`, `completed_tx`, `completed_tx_url`;
- `purpose`, `attested_at`, `attested_block`;
- `signed` (share under the completed root), `signed_at`, `share_tx`, `share_tx_url`;
- `first_row`: one row per ceremony, for counting ceremonies.

### validator_staker_history

One row per `ValidatorStakerSet` on Beta or Aegis Consensus: `era`, `validator`, `staker`, `valid_from`, `valid_to` (exclusive), `tx_url`.

### safenet_validator_rewards

Generated. `kind_row` is `root` or `entry`:

- **roots**: `root_order`, `merkle_root`, `rewards_until`, `root_kind` (period / reissue), `source_commit` (safenet-data commit for Beta, IPFS CID for Aegis), `token_total`, `sentinel_amount` (sentinelTokenTotal), `unpaid_amount`;
- **entries**: per validator staker address and verified commission beneficiary, `cumulative_amount` and `kyc_amount` under each root.

`safenet_reward_breakdown` (period totals and verified per-validator rewards) is described in [staking.md](staking.md#safenet_reward_breakdown).

## Freshness and empty states

- `validator_overview` reports `as_of_time` and `through_block`: the Gnosis Chain head Dune had at execution.
- `validator_participation_daily` and `validator_participation_windows` report `through_block`: the block of the last completed ceremony they count.
- `validator_rewards_by_staker` reports `through_block` (hidden column): the Ethereum head Dune had at execution, through which claims are counted.
- Stake columns follow the Staking queries' Ethereum data of the same refresh.
- Empty or not-applicable states:

  | Case | Shown as |
  | --- | --- |
  | no eligible ceremonies | n/a, or blank in the per-day pivot table |
  | unpublished periods | *not yet published*, no amounts |
  | no outstanding withdrawals | no bars |
  | no registered staker | *none registered*; self-stake blank |

## Decoding and coverage

- **Decoded tables** (since 2026-11-02):
  - `safe_gnosis.SafenetAegisConsensus_evt_*` (`EpochStaged`, `TransactionAttested`, `ValidatorStakerSet`) from block 48635843 (2026-10-07), filtered to Aegis Consensus.
  - `safe_gnosis.SafenetAegisFROSTCoordinator_evt_*` (`KeyGenConfirmed`, `Sign`, `SignShared`, `SignCompleted`) from block 48617821 (2026-10-06). The coordinator is shared with the Aegis testnet: ceremonies need a `Sign` with `initiator` = Aegis Consensus, and members a group named by it.
  - `decoded-parity` showed every decoded event table equal to the raw logs, log by log, from the deploy blocks ([decoding.md](../decoding.md#switches)). Output columns are the same as when the models decoded raw logs.
- **Beta:** `safe_gnosis.SafenetBetaConsensus_evt_ValidatorStakerSet` from block 45210396 (2026-03-18), in `validator_staker_history`, restricted to the Beta Consensus.

## Validation

`npm run verify:validators` (`scripts/verify-validators.ts`, `scripts/lib/validators.ts`) runs in every preview and in the daily *Refresh*.

1. **Membership against contract state** at a pinned Gnosis block B:
   - `Consensus.getActiveEpoch()` = rebuilt active epoch and group;
   - `getEpochGroupId(e)` = rebuilt group for every epoch;
   - `FROSTCoordinator.participantKey(gid, v)` succeeds exactly for the rebuilt members of every group, for every known validator (it reverts for non-members);
   - `groupSignCount(gid)` = `Sign` events per group.

   Reads are batched through Multicall3.
2. **Participation**: every validator-day of `validator_participation_daily` and the Aegis-wide window of `validator_participation_windows` are recounted from logs, each at its own query's `through_block` (the block of the last completed ceremony in the result). Refresh executes the queries one after another, so a ceremony can complete between them.
3. **Stake**:
   - overview stake columns = `staking_by_validator` of the same refresh;
   - stake-status rows add up to the total, and the total = the Staking headline;
   - outstanding withdrawals per validator = the Staking replay (`scripts/lib/staking.ts`) at the Staking `through_block`.
4. **Rewards**:
   - the latest root's proof files (882 for 2026-11-10) add up exactly to `tokenTotal` (cumulative + KYC-withheld);
   - `tokenTotal` never decreases;
   - each period's final root appears in the distributor's on-chain root updates;
   - no staker has claimed more than its published amount. While a newer root, pinned by ENS and set on chain in the last 7 days, waits for the `rewards-sync/*` pull request, claims are checked against that root's published proofs instead, with a warning (`scripts/lib/rewards-sync.ts`);
   - Dune rows match the published amounts and the on-chain claims, replayed through the Ethereum block the result covers (`through_block` of `validator_rewards_by_staker`), so claims after the refresh do not count as mismatches.
5. **Representative cases** with gnosisscan links: RockawayX leaving after epoch 33924, ceremonies a member did not sign, an epoch-rollover ceremony, and the excluded self-initiated ceremony.

Result on 2026-11-05 (`verification/validators.json`, without Dune): every membership and reward check passed at block 49121646, including 14 periods with their final roots set on chain. The Dune comparison runs in the pull request's preview comment. The realized APR and the commission split are verified by `npm run verify:rewards-apr` ([staking.md](staking.md#realized-apr-verificationrewards_aprjson)).

## Limitations

- **Commission splits are recorded per period by hand.** They are recorded with the reward scripts and checked exactly against the published payouts. Beta has none.
- **Claims are attributed by address.** A validator staker's claim also covers its own delegations, and delegators' claims are not attributed to validators.
- **The reward methodology is a proposal pending SafeDAO approval.** Rates are shown, not payout decisions.
- **Status is as of the refresh.** Current-state panels are as of the latest refresh. The overview's reward-basis rate covers an unsettled period.
- **Coordinator events are shared with the testnet.** Attribution relies on Aegis Consensus naming the groups and initiating the ceremonies.
- **No USD values or reward estimates.** The APR is realized only: completed, published periods ([staking.md](staking.md#realized-apr)).
