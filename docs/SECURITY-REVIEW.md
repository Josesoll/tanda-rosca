# Tanda — Security review (2026-12-11)

Scope: the Aiken validators (`tanda.circle`, `tanda.thread`), the MeshJS
builders in `off-chain/src/contract.ts`, and the frontend
(`frontend/src/`). Method: manual review of every transition against the
spec in `spec/tanda.md`, with the classic eUTxO failure modes as a checklist
(double satisfaction, value conservation, datum forgery, thread-token
uniqueness, pause trapping funds, validity-interval abuse, min-ADA, address
credentials). This is a self-review by the builder, not an external audit.

## Findings fixed in this review

### 1. Double satisfaction in the final payout — CRITICAL, fixed

The last-round payout checked each obligation separately against
`paid_to(tx, pkh)`: pot to the recipient, collateral refund to every member,
buffer to the organizer. The pot recipient is *also* owed a collateral
refund (and the organizer may be a member), so a single output of
`max(pot, refund)` satisfied both checks. Payout is permissionless, so any
third party triggering the final round could pocket the smaller obligation.

Fix: obligations are summed per payee before comparing against what that
payee receives (`obligations_paid`), in both the final payout and Cancel.
Regression test: `fail_final_payout_double_counts_recipient_refund`. (The
pre-existing final-payout test itself paid the recipient only the pot —
exactly the bug — and now pays pot + refund.)

### 2. Double satisfaction across circles — HIGH, fixed

Nothing stopped one transaction from spending two circle UTxOs. For
continuing transitions the single-continuing-output check happened to block
batching, but two *terminal* transitions (final payout / cancel) could share
payment outputs and underpay one circle.

Fix: the circle validator refuses any transaction with more than one input
from the circle script address. Batching circles is deliberately not
supported. Regression test: `fail_two_circles_in_one_transaction`.

### 3. Forged / inconsistent datum states — HIGH, fixed

Create is a mint, not a spend, so the initial datum is whatever the minter
writes; `valid_datum` is the only gate a joiner relies on. It did not check
phase consistency:

- A `Filling` datum with contributions preset as collected inflated the
  UTxO value, but Cancel only accounts for collateral + buffer — the
  organizer could pocket the difference.
- A `Finished` datum could never move (no transition accepts it): funds
  trapped.
- An `Active` datum with collateral below the remaining rounds' worst case
  could reach a state where default settlement is impossible and funds are
  trapped if a member refuses to contribute.
- Malformed (non-28-byte) member key hashes could never sign or be paid.

Fix: `valid_datum` now enforces phase consistency (Filling: round 0, nobody
marked contributed, collateral either 0 or exactly `collateral_required`;
Active: collateral covers every remaining round; Finished: rejected) and
hash/policy/seed lengths. Regression tests:
`fail_finished_phase_datum`, `fail_filling_datum_with_contributions_preset`.

### 4. Round deadline from the validity lower bound — MEDIUM, fixed

The activating Join set `round_deadline = lower_bound(tx) + round_duration`.
A validity lower bound can lie in the past, so the last joiner could make
round 0 settleable immediately, forcing defaults on everyone. The same
applied to the next round's deadline after a late payout.

Fix: deadlines are derived from the validity **upper** bound (the latest
moment the transaction can be submitted), so members always get a full
round duration from submission. Builders updated to match. SettleDefault
still requires `lower_bound > round_deadline`.

### 5. Vanished organizer traps a filling circle — MEDIUM, fixed

Only the organizer could Cancel. If the organizer disappeared before the
circle filled, joined members' collateral was locked forever.

Fix: any member who has locked collateral can also cancel a filling circle;
refunds and buffer still go to their owners. Builder and frontend updated.
Regression test: `joined_member_can_cancel_filling_circle`.

### 6. Extra native assets in the circle UTxO — LOW, fixed

Value conservation checked lovelace and the thread NFT quantity, but any
other native asset sitting in the circle UTxO was not required to survive a
transition and could be skimmed by whoever triggered it.

Fix: the spent and continuing UTxO values must equal exactly the expected
lovelace plus the thread NFT, nothing else.

## Checked and found sound

- **Thread NFT**: one-shot (seed UTxO must be spent to mint), exactly one
  asset name and amount `+1` on mint / `-1` on burn; burning always allowed
  so closure can never be blocked.
- **Settings pause**: only Create (mint) and Join read the Settings UTxO.
  Contribute, Payout, SettleDefault, Cancel and refunds never read it, so
  pausing cannot trap existing funds. Settings policy/name come from
  validator parameters, never from datum or redeemer.
- **Value conservation** on Join/Contribute/Payout: the continuing output
  carries the exact datum and exact value the transition implies; the
  contribution/collateral must actually be added for the datum to advance.
- **Signatures**: Join and Contribute require the member's signature; no
  double join, no double contribution, no contributing for someone else.
- **Rotation integrity**: pot recipient is `members[round]`, order fixed in
  the datum, members unique, `collateral_required >= n × contribution`
  enforced on every spend.
- **Payments by payment credential**: `paid_to` counts outputs to the
  member's verification-key credential (enterprise or base address alike);
  staking credentials cannot redirect the pot.
- **Builders**: required signers via `guard.pubKey`, Settings reference
  input only on create/join, whole-second validity bounds, exact payment
  outputs (pot and refunds as separate outputs summing to the full
  obligation).
- **Frontend**: datum-derived strings are HTML-escaped before interpolation;
  provider keys come from the runner's own `.env` (the Blockfrost key is
  checked to be a Preprod key); signing stays in the CIP-30 wallet.

## Known limits (honest, not fixed here)

- **Min-ADA**: pot/refund outputs are exact amounts. With very small
  contributions a refund can fall below min-ADA and the builder must top it
  up (the validator allows overpayment); contributions of ≥ 1 ADA with
  n ≥ 2 are unaffected. The organizer buffer is at least 3 ADA in the
  builders (validator floor 2 ADA).
- **Datum terms are the contract**: round duration, contribution and member
  order are fixed at creation and visible in the datum. Joining is consent
  to those terms — a circle with a 1-minute round is legal and members
  should not join it. The frontend displays the terms before joining.
- **Late contribution race**: contributing after the deadline is allowed
  until someone settles; whichever transaction lands first wins. This is
  documented in the spec and cannot steal funds either way.
- **No batching**: one circle per transaction (see finding 2). Liveness is
  unaffected; each transition is its own transaction.
- **ContractsLibrary is beta** and unaudited upstream; the Settings
  validator ships precompiled in `@contracts-library/meshjs`. Versions are
  pinned.
- **No external audit, no fuzzing campaign yet**: 23 on-chain tests and 21
  off-chain tests cover the transitions and the regressions above; property
  based datum fuzzing is future work before any mainnet deployment.

## Verification after fixes (2026-12-11)

- `aiken check`: **23 checks, 0 errors** (18 original + 5 regression tests).
- Off-chain vitest: **21 passed, 1 skipped** (gated devnet e2e);
  `tsc --noEmit` clean.
- The validator change moves the circle script address; the Preprod
  Settings instance is unchanged. New circle address (bound to the live
  Settings instance): `addr_test1wptt5pqzvravvm0h2mpy2se5s73l2kttzc3exantz9eqh5g3xkdks`.
