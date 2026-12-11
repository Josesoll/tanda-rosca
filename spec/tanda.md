# Tanda — Rotating Savings Circles on Cardano

## What it is

A **tanda** (also known as a ROSCA — rotating savings and credit association;
*susu*, *chit fund*, *hui*, *cundina*) is one of the oldest financial
instruments on Earth: a group of people each contribute a fixed amount every
round, and each round one member takes the whole pot, rotating until everyone
has received it once. Billions of people use tandas today, mostly in cash,
mostly on trust.

The classic failure mode is equally old: a member who receives the pot early
stops contributing, and the rest of the group absorbs the loss. Tanda removes
that trust requirement. Every member locks **collateral sized to their
worst-case default** before the circle starts; if a member misses a round,
the protocol covers their contribution from their collateral automatically.
Honest members get every lovelace of collateral back at the end.

## Actors

- **Organizer** — creates a circle: fixes the member list, the payout order
  (the order of the list), the contribution per round, the collateral each
  member must lock, and the round duration.
- **Members** — the people in the circle. Each joins by locking collateral,
  contributes once per round, and receives the pot in their assigned round.
- **Anyone** — payout and default settlement are permissionless: once the
  conditions hold, any wallet can trigger them. No keeper, no operator.

## State machine

One UTxO per circle, identified by a one-shot thread NFT minted at creation.
The datum carries the full state:

```
CircleDatum {
  organizer, members[], collaterals[], contribution, collateral_required,
  buffer, round, contributed[], round_deadline, round_duration, phase,
  thread_policy, thread_name, seed_tx_hash, seed_index
}
phase ∈ { Filling, Active, Finished }
```

The UTxO value is always exactly
`sum(collaterals) + contributions collected this round + min-ADA buffer`,
plus the thread NFT. Every transition checks value conservation against the
datum, so the validator — not the off-chain code — is the source of truth.

| Transition | Who | Preconditions | Effect |
|---|---|---|---|
| Create | organizer | protocol not paused | mint thread NFT, phase `Filling`, value = buffer |
| Join | member (signs) | `Filling`, not paused, member in list, not yet joined | adds exactly `collateral_required`; when all joined → `Active`, round 0, deadline set |
| Cancel | organizer or any joined member (signs) | `Filling` | refunds every joined member's collateral, buffer to organizer, burns thread NFT |
| Contribute | member (signs) | `Active`, member not yet contributed this round (the deadline is when default settlement becomes possible, not a hard cutoff) | adds exactly `contribution`, marks them in the `contributed` list |
| Payout | anyone | `Active`, every member contributed | pot (`n × contribution`) to `members[round]`; advance round, reset the list, extend deadline; after last round → `Finished`: all collateral refunded, thread NFT burned |
| Settle default | anyone | `Active`, past deadline, not every member contributed | each missing member's contribution is deducted from their collateral; pot paid as in Payout; advance round (or finish + refund as above) |

## Invariants

1. **Solvency.** At every step the UTxO holds at least the sum of remaining
   collateral obligations plus the current round's collected contributions.
   A circle can never owe more than it holds.
2. **Worst-case collateral.** `collateral_required ≥ n × contribution` is
   enforced by the validator, so even a member who takes the first pot and
   defaults on every one of the n rounds is fully covered by their own
   collateral (each default slashes exactly one contribution).
3. **Rotation integrity.** The pot of round `r` can only go to
   `members[r]`, in the order fixed at creation. Nobody can reorder, skip,
   or double-claim.
4. **No double contribution, no fake contribution.** Each member contributes
   at most once per round, and the contribution transaction must be signed
   by that member.
5. **Exit is always open.** Payout, default settlement, cancellation refunds
   and final collateral refunds are never blocked — including while the
   protocol is paused (see below). Funds in a circle can always leave
   according to the rules; they can never be frozen by an operator.
6. **One circle per transaction, obligations summed per payee.** A
   transaction may spend at most one circle UTxO, and amounts owed to the
   same key hash (pot + collateral refund, refund + buffer) are summed
   before checking payment — one output can never satisfy two obligations.
7. **Thread-token uniqueness.** The circle UTxO is identified by a one-shot
   NFT (minted only when a specific UTxO is spent, burned at the end), so
   state cannot be forged or duplicated. The seed UTxO reference is carried
   in the datum, so anyone can re-derive the thread script from chain state
   alone and burn it when the circle closes — no off-chain registry needed.

## Composition with ContractsLibrary

Tanda is scaffolded with `cardano-init --contracts-library` and composes the
library's **Settings** protocol: the circle validator reads the Settings UTxO
as a reference input (via `contracts_library/settings/utils.get_settings_datum`
from `contracts-library-aiken`) and refuses **Create** and **Join** while
`pause_protocol` is true. This gives the protocol an emergency stop for new
exposure without ever trapping existing members' funds (invariant 5) — the
pause deliberately does not gate Contribute, Payout, Settle or refunds.
Off-chain, Settings is deployed and toggled through `@contracts-library/meshjs`.

## Why Cardano

- **Deterministic fees**: members know the exact cost of every round before
  signing — essential for small, regular contributions.
- **Native assets**: the thread NFT needs no token contract.
- **Staking while locked**: a script address can carry a stake credential,
  so collateral and pot can earn staking rewards while locked (roadmap:
  rewards distributed to members at circle end, turning the collateral cost
  into yield).
- **eUTxO state machine**: one UTxO, one datum, auditable transitions — the
  whole circle history is a chain of UTxOs anyone can replay.

Round deadlines are derived from the transaction validity **upper** bound,
so a round always lasts a full `round_duration` from submission; default
settlement requires the validity lower bound to be past the deadline.

## Roadmap beyond the hackathon

- Staking-reward distribution on locked collateral.
- Bidding rounds (members bid a discount for earlier payout — the *chit fund*
  auction variant), turning rotation order into a market.
- Stablecoin-denominated circles (USDM / DJED) for inflation-proof tandas.
- Reputation: completed circles mint a non-transferable completion credential,
  enabling lower collateral for proven members.
