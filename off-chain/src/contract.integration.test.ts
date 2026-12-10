import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, TandaContract } from "./contract.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";
import type { BuiltTx, UTxO } from "@meshsdk/core";

import { chainTime, launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end integration test against a real local devnet (Yaci DevKit): a
// full 3-member tanda — launch Settings, create a circle (refused while
// paused), all members join locking collateral, round 0 pays out, round 1 a
// member defaults and anyone settles from their collateral, round 2 pays out
// and closes the circle with refunds and the thread burn. It is gated so it
// runs ONLY when a devnet is available and the blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file
// ends in `.test.ts`, so it is excluded from the library build (tsconfig)
// and never reaches the importable package.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Tanda + Settings on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

(canRun ? describe : describe.skip)("Tanda + Settings on a Yaci devnet", () => {
  it("runs a 3-member circle with a default settlement", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    // Fresh throwaway wallets — no seed phrases needed, the faucet funds them.
    const makeWallet = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      // NOTE: Yaci's topup amount is in ADA, not lovelace.
      await provider.addressTopup(address, "10"); // collateral
      await provider.addressTopup(address, "10000");
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= 2,
      );
      return { wallet, address, words };
    };

    const organizer = await makeWallet();
    const members = [await makeWallet(), await makeWallet(), await makeWallet()];

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: organizer.words,
      },
      provider,
    );
    const settingsInput = { provider, wallet: organizer.wallet, network };

    // Launch the Settings instance, unpaused.
    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await waitForTx(provider, await signAndSubmit(launch.built));
    const settings = new ProtocolSettings({
      ...settingsInput,
      deployment: launch.deployment,
    });
    expect(await settings.read()).toEqual({ paused: false, pending: null });

    const contractFor = (wallet: MeshWallet) =>
      new TandaContract({ provider, network, wallet, settings: settings.ref });
    const organizerContract = contractFor(organizer.wallet);
    const memberContracts = members.map((m) => contractFor(m.wallet));

    const setPaused = async (paused: boolean) => {
      const proposal = await settings.proposePaused(paused);
      await waitForTx(provider, await signAndSubmit(proposal.built));
      await waitUntil(provider, proposal.applyAfter);
      await waitForTx(provider, await signAndSubmit(await settings.apply()));
      expect(await settings.read()).toEqual({ paused, pending: null });
    };

    const circleParams = {
      members: members.map((m) => m.address),
      contribution: 10_000_000n, // 10 ADA/round; collateral defaults to 30
      roundDurationMs: 120_000n, // 2-minute rounds on the devnet
    };

    // Paused: creating a circle is refused (thread mint reads Settings).
    await setPaused(true);
    await expect(organizerContract.createCircle(circleParams)).rejects.toThrow();
    await setPaused(false);

    // Create, then every member joins locking 30 ADA collateral.
    const create = await organizerContract.createCircle(circleParams);
    await waitForTx(provider, await signAndSubmit(create.built));
    let circleUtxo: UTxO | undefined = await organizerContract.getCircleUtxo(
      create.built.txHash,
    );
    expect(circleUtxo, "create tx should produce a circle UTxO").toBeDefined();
    expect(organizerContract.getCircleState(circleUtxo!).phase).toBe("Filling");

    for (let i = 0; i < 3; i++) {
      const joined = await memberContracts[i]!.joinCircle(
        circleUtxo!,
        i,
        await chainTime(provider),
      );
      await waitForTx(provider, await signAndSubmit(joined));
      circleUtxo = await organizerContract.getCircleUtxo(joined.txHash);
      expect(circleUtxo).toBeDefined();
    }
    let state = organizerContract.getCircleState(circleUtxo!);
    expect(state.phase).toBe("Active");
    expect(state.round).toBe(0);

    const contributeAll = async (indexes: number[]) => {
      for (const i of indexes) {
        const built = await memberContracts[i]!.contribute(circleUtxo!, i);
        await waitForTx(provider, await signAndSubmit(built));
        circleUtxo = await organizerContract.getCircleUtxo(built.txHash);
        expect(circleUtxo).toBeDefined();
      }
    };

    // Round 0: everyone contributes, anyone triggers the payout to member 0.
    await contributeAll([0, 1, 2]);
    const payout0 = await organizerContract.payout(
      circleUtxo!,
      await chainTime(provider),
    );
    await waitForTx(provider, await signAndSubmit(payout0));
    circleUtxo = await organizerContract.getCircleUtxo(payout0.txHash);
    state = organizerContract.getCircleState(circleUtxo!);
    expect(state.round).toBe(1);
    expect(state.contributed).toEqual([false, false, false]);

    // Round 1: member 1 defaults. After the deadline anyone settles; the pot
    // still pays member 1 in full, slashed from their collateral.
    await contributeAll([0, 2]);
    state = organizerContract.getCircleState(circleUtxo!);
    await waitUntil(provider, Number(state.roundDeadline) + 1000);
    const settle = await organizerContract.settleDefault(
      circleUtxo!,
      await chainTime(provider),
    );
    await waitForTx(provider, await signAndSubmit(settle));
    circleUtxo = await organizerContract.getCircleUtxo(settle.txHash);
    state = organizerContract.getCircleState(circleUtxo!);
    expect(state.round).toBe(2);
    expect(state.collaterals).toEqual([30_000_000n, 20_000_000n, 30_000_000n]);

    // Round 2 (last): everyone contributes, final payout closes the circle —
    // refunds, buffer back, thread burned, no circle UTxO left.
    await contributeAll([0, 1, 2]);
    const finalPayout = await organizerContract.payout(
      circleUtxo!,
      await chainTime(provider),
    );
    await waitForTx(provider, await signAndSubmit(finalPayout));
    expect(await organizerContract.getCircleUtxo(finalPayout.txHash)).toBeUndefined();
    expect(await organizerContract.listCircles()).toEqual([]);
  }, 600_000);
});
