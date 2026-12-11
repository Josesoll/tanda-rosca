# Tanda — Rotating Savings Circles on Cardano

**The oldest savings instrument on Earth, enforced by Cardano instead of trust.**

A *tanda* (ROSCA — rotating savings and credit association; also *susu*,
*chit fund*, *hui*, *cundina*) is simple: a group contributes a fixed amount
every round, and each round one member takes the whole pot, rotating until
everyone has received it once. Billions of people save this way, mostly in
cash, mostly on trust — and the classic failure is a member who takes an
early pot and stops paying.

Tanda removes the trust requirement. Every member locks **collateral sized to
their worst-case default** (`n × contribution`, enforced by the validator)
before the circle starts. Miss a round and the protocol covers your
contribution from your collateral automatically — the pot is always paid in
full, on time. Honest members get every lovelace of collateral back.

## How it works

One UTxO per circle, identified by a one-shot thread NFT; the datum is the
full state and every transition checks value conservation against it.

1. **Create** — organizer fixes members, payout order, contribution,
   collateral and round duration. Thread NFT minted.
2. **Join** — each member signs and locks collateral. When all are in, the
   circle activates.
3. **Contribute** — each member pays exactly one contribution per round
   (signed by the member; no double or fake contributions).
4. **Payout** — permissionless once everyone contributed: pot to this
   round's member, rotation advances.
5. **Settle default** — permissionless after the deadline: missing
   contributions are slashed from collateral, pot still paid in full.
6. **Finish** — after the last round, all remaining collateral is refunded
   and the thread NFT burns. Cancellation before start (organizer or any
   joined member) refunds everyone.

Full specification, invariants and security argument: [`spec/tanda.md`](spec/tanda.md).
Security self-review (2026-12-11), findings and fixes: [`docs/SECURITY-REVIEW.md`](docs/SECURITY-REVIEW.md).

## Built on the Cardano DevX toolkit

- Scaffolded with [`cardano-init`](https://github.com/input-output-hk/cardano-init)
  (`--contracts-library --devnet yaci`): Aiken on-chain, MeshJS off-chain,
  Yaci DevKit local devnet, wired through the CIP-57 blueprint.
- Composes [**ContractsLibrary**](https://github.com/input-output-hk/contracts-library)
  **Settings**: Create and Join read the Settings UTxO as a reference input
  and refuse while `pause_protocol` is true — an emergency stop for new
  exposure that can never trap existing members' funds, because Payout,
  Settle, Cancel and refunds are deliberately never paused. On-chain via
  `contracts-library-aiken`; off-chain Settings is driven through
  `@contracts-library/meshjs`.

## Team

- **sollworks** (Josesoll) — solo builder. Web3 developer and community
  strategist from Caracas, Venezuela; building on-chain agent systems
  (AgentPact, Mandate) and now DeFi on Cardano.

## Quick start

```bash
just build    # Build on-chain (Aiken → blueprint) and off-chain (MeshJS)
just test     # Validator tests + off-chain tests (devnet e2e gated, see below)
just clean
```

Requirements: `just`, Aiken v1.1.24, Node.js ≥ 22, Yaci DevKit (devnet tests).

## Preprod deployment

| Item | Value |
|---|---|
| Network | Cardano Preprod |
| Circle validator script address | `addr_test1wptt5pqzvravvm0h2mpy2se5s73l2kttzc3exantz9eqh5g3xkdks` |
| Thread NFT policy ID | per-circle (one-shot, parameterized by the seed UTxO) |
| Settings NFT policy ID | `9f96fb6665a731f6ba4f4491b86a36411f53ead16dbbea9a1e9fee9d` |
| Settings NFT asset name | `73657474696e6773` ("settings") |
| Settings script address | `addr_test1wz0ed7mxvknnra46fazfrwr2xeq375l269kmh656r607a8g6d3v5r` |
| Settings launch transaction | [`9ed1e0cc1760de421def56fbf7751109f8bea71009a4222eb0db39373d2468e9`](https://preprod.cardanoscan.io/transaction/9ed1e0cc1760de421def56fbf7751109f8bea71009a4222eb0db39373d2468e9) |

The Settings instance above is live on Preprod (`pause_protocol = false`);
its deployment record is [`off-chain/settings.json`](off-chain/settings.json).
Every circle lives at the one circle address, told apart by its thread NFT.

The frontend runs against Preprod with one command (provider key supplied by
whoever runs it — copy [`frontend/.env.example`](frontend/.env.example) to
`frontend/.env` and add a free Blockfrost Preprod key, or use Koios):

```bash
just frontend   # installs deps if needed, serves http://127.0.0.1:5173
```

List circles, create, join, contribute and payout from the browser, signed
with a CIP-30 wallet (Lace/Eternl/Vespr) on Preprod. Details:
[`frontend/README.md`](frontend/README.md).

## Repository layout

```
tanda/
├── on-chain/    # Aiken validators (circle state machine + thread policy)
├── off-chain/   # MeshJS transaction builders + Settings bindings
├── frontend/    # Vite + TypeScript dApp against Preprod (just frontend)
├── devnet/      # Yaci DevKit local chain + integration tests
├── blueprint/   # CIP-57 blueprint (built from on-chain/)
├── spec/        # Protocol specification (spec/tanda.md)
└── Justfile     # just build / just test / just clean
```

## Roadmap

- Staking rewards on locked collateral (script addresses can delegate on
  Cardano — collateral that earns while it protects).
- Bidding rounds: members bid a discount for earlier payout (chit-fund
  auction variant).
- Stablecoin-denominated circles (USDM/DJED) for inflation-proof tandas.
- Completion credentials: finished circles mint a non-transferable badge,
  enabling lower collateral for proven members.

---

中文摘要见 [`README.zh-CN.md`](README.zh-CN.md).

## Testing

- `just test` — Aiken validator tests (23) + off-chain unit tests (21).
  The devnet integration test is gated: it runs only when a Yaci devnet is
  live (`INDEXER_URL` set), and skips otherwise.
- `just -f off-chain/Justfile e2e-devnet` — the same scenario run for real
  against a local devnet chain (cardano-node + Ogmios + Kupo): Settings
  launch, create refused while paused, then a full 3-member circle with a
  round-1 default settled from collateral and closing refunds. Verified
  end-to-end on 2026-12-10 (`E2E OK`).
