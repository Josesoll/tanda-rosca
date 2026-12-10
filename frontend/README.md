# Tanda frontend

The dApp for [Tanda](../README.md) — rotating savings circles with
collateral-backed default protection — running against **Cardano
Preprod**. Vite + vanilla TypeScript, CIP-30 wallet signing (Lace,
Eternl, Vespr…), MeshJS transaction builders reused from
[`../off-chain`](../off-chain).

## Run it (one command)

From the repo root:

```bash
just frontend
```

That installs dependencies if needed and starts the dev server at
<http://127.0.0.1:5173>. Equivalently, from this directory:
`just -f frontend/Justfile dev`, or `npm install && npm run dev`.

Prerequisite for transactions: the on-chain blueprint. If
`../blueprint/plutus.json` does not exist yet, run `just build` at the
repo root first (the app loads either way and tells you if it is
missing).

## Configure your provider key

Copy the example env file and fill in what you have:

```bash
cp frontend/.env.example frontend/.env
```

`frontend/.env` is gitignored; keys never enter the repo.

- **Blockfrost (recommended):** sign up free at
  <https://blockfrost.io>, create a project on the **Cardano preprod**
  network, and paste its project id (starts with `preprod`) as
  `VITE_BLOCKFROST_API_KEY`. The free tier is plenty for this dApp.
- **Koios (alternative):** set `VITE_PROVIDER=koios`. It works with no
  key on the public tier (rate-limited); a free token from
  <https://koios.rest> as `VITE_KOIOS_API_KEY` raises the limits. With
  no Blockfrost key set, Koios is the default, so the app can read
  Preprod with zero setup.

You also need the **Settings deployment reference**
(`VITE_SETTINGS_POLICY_ID` + `VITE_SETTINGS_ADDRESS`): circles are bound
to one contracts-library Settings instance — the circle script address
is derived from its NFT and Create/Join read its pause flag. Copy the
values from the "Preprod deployment" table in the
[root README](../README.md). They are public on-chain identifiers, not
secrets. Until they are set, the app loads and explains exactly that
instead of failing.

Finally, connect a CIP-30 wallet switched to **Preprod** and fund it
with test ADA from a Preprod faucet. The page never sees your keys:
every transaction is signed in the wallet popup.

## What you can do

- **List circles** live on Preprod (read-only, no wallet needed):
  phase, round, contribution, pot, collateral, deadline, and each
  member's joined/contributed state.
- **Create a circle**: members in payout order (Preprod addresses or
  payment key hashes), contribution per round, round duration, optional
  collateral (defaults to members × contribution, the worst-case
  default the validator enforces).
- **Join** a filling circle (locks your collateral; the circle
  activates when everyone is in), **contribute** each round, trigger
  **payout** when everyone contributed (permissionless), **settle a
  default** after the deadline (missing contributions are slashed from
  collateral, pot paid in full), and **cancel** a filling circle as its
  organizer (full refunds).
- Every state that cannot transact — no wallet, wrong network, no
  provider key, Settings not configured, blueprint not built — is shown
  as a clear status with the fix, and the relevant buttons disable with
  the reason.

## How it is wired

- Transaction building is **not reimplemented here**: `createCircle`,
  `joinCircle`, `contribute`, `payout`, `settleDefault`, `cancelCircle`,
  datum decoding and the transition mirrors are imported from
  [`../off-chain/src/contract.ts`](../off-chain/src/contract.ts), which
  is framework-agnostic and browser-safe by design. Duplicating ~900
  lines of validator-mirroring logic would only drift.
- Two Vite aliases (see [`vite.config.ts`](vite.config.ts)) make that
  import work from a fresh clone without writing into `off-chain/`:
  the blueprint bundle is generated into `src/blueprint.generated.ts`
  by [`scripts/bundle-blueprint.mjs`](scripts/bundle-blueprint.mjs)
  (null placeholder + clear UI state if the blueprint is unbuilt), and
  `@meshsdk/core` is pinned to this package's copy (same exact version
  as off-chain).
- The one replicated derivation is the circle script address
  ([`src/tanda.ts`](src/tanda.ts)), because `TandaContract` requires a
  wallet and listing must work read-only before connecting. It mirrors
  the off-chain parameter application exactly.
- No social login, no payments, no secrets in the repo: chain access is
  your own Blockfrost/Koios key in local `.env`, signing is your wallet.

## Commands

```bash
just frontend                          # from repo root: install if needed + dev server
just -f frontend/Justfile build        # type-check + production bundle (dist/)
just -f frontend/Justfile test         # type-check + build (logic tests live in off-chain)
npm run build                          # same, from this directory
```
