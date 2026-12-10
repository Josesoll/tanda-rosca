import {
  applyParamsToScript,
  BlockfrostProvider,
  BrowserWallet,
  KoiosProvider,
  serializePlutusScript,
  type BuiltTx,
  type UTxO,
} from "@meshsdk/core";

// The transaction builders are reused, not reimplemented: createCircle /
// joinCircle / contribute / payout / settleDefault / cancelCircle and the
// datum codec all come from the off-chain component, which is
// framework-agnostic and browser-safe by design. See vite.config.ts for
// the two aliases that make this import work from a fresh clone.
import {
  decodeCircleDatum,
  getBundledValidators,
  hasBundledBlueprint,
  LANGUAGE_VERSION,
  TandaContract,
  type CircleDatum,
  type SettingsRef,
  type TandaProvider,
} from "../../off-chain/src/contract.ts";

import { NETWORK, NETWORK_ID, type AppConfig } from "./config.ts";

export {
  hasBundledBlueprint,
  TandaContract,
  type CircleDatum,
  type SettingsRef,
  type TandaProvider,
  type UTxO,
};

/** A live circle: its UTxO on Preprod plus the decoded datum state. */
export type Circle = { utxo: UTxO; datum: CircleDatum };

/**
 * Build the chain provider from configuration. Blockfrost needs the
 * user's own free Preprod key; Koios works keyless on its public tier
 * (rate-limited), so the app can read Preprod with zero setup.
 */
export function createProvider(config: AppConfig): TandaProvider {
  if (config.providerKind === "blockfrost") {
    if (config.blockfrostApiKey === null) {
      throw new Error(
        "No Blockfrost API key configured (VITE_BLOCKFROST_API_KEY in " +
          "frontend/.env). See frontend/.env.example for how to get a free one.",
      );
    }
    return new BlockfrostProvider(config.blockfrostApiKey);
  }
  // Mesh only omits the Authorization header when the token is not a
  // string, so pass undefined (typed as string) for the public tier.
  const token = config.koiosApiKey ?? (undefined as unknown as string);
  return new KoiosProvider("preprod", token);
}

export function providerLabel(config: AppConfig): string {
  if (config.providerKind === "blockfrost") {
    return config.blockfrostApiKey === null
      ? "Blockfrost (no key set)"
      : "Blockfrost";
  }
  return config.koiosApiKey === null ? "Koios (public tier)" : "Koios";
}

/**
 * The address every circle lives at. It depends only on the Settings
 * instance (the circle validator is parameterised by the Settings NFT),
 * which is why listing circles needs the deployment reference.
 *
 * This is the one piece of derivation replicated here: TandaContract
 * requires a wallet, but listing must work read-only, before any wallet
 * connects. It mirrors `circleCbor()` + `builder.scriptAddress(...)` in
 * off-chain/src/contract.ts exactly (same parameter application, same
 * enterprise script address on network id 0).
 */
export function circleAddress(settings: SettingsRef): string {
  const { circle } = getBundledValidators();
  const circleScript = applyParamsToScript(circle, [
    settings.policyId,
    settings.tokenName,
  ]);
  const { address } = serializePlutusScript(
    { code: circleScript, version: LANGUAGE_VERSION },
    undefined,
    NETWORK_ID,
  );
  return address;
}

/**
 * Every live circle on Preprod, read-only (no wallet needed). Mirrors
 * TandaContract.listCircles, minus the wallet requirement: foreign UTxOs
 * at the circle address whose datum does not decode are skipped.
 */
export async function listCircles(
  provider: TandaProvider,
  settings: SettingsRef,
): Promise<Circle[]> {
  const utxos = await provider.fetchAddressUTxOs(circleAddress(settings));
  const circles: Circle[] = [];
  for (const utxo of utxos) {
    if (utxo.output.plutusData === undefined) continue;
    try {
      circles.push({ utxo, datum: decodeCircleDatum(utxo.output.plutusData) });
    } catch {
      // Not a circle UTxO; ignore.
    }
  }
  return circles;
}

/** A TandaContract bound to the connected CIP-30 wallet as payer/signer. */
export function makeContract(
  provider: TandaProvider,
  wallet: BrowserWallet,
  settings: SettingsRef,
): TandaContract {
  return new TandaContract({
    provider,
    network: NETWORK,
    wallet,
    settings,
  });
}

/**
 * Sign a built transaction with the connected wallet and submit it.
 * Returns the transaction hash. The wallet popup is the confirmation:
 * nothing is signed or sent without the user approving there.
 */
export async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Preprod explorer link for a transaction. */
export function explorerTxUrl(txHash: string): string {
  return `https://preprod.cardanoscan.io/transaction/${txHash}`;
}
