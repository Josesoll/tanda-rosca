import type { SettingsRef } from "../../off-chain/src/contract.ts";

// Runtime configuration, read from frontend/.env (see .env.example).
// Nothing here is required to load the page: missing pieces become clear
// status messages in the UI instead of a broken app.

/** The only network this frontend targets. */
export const NETWORK = "preprod" as const;
/** Preprod (and Preview) share network id 0; mainnet is 1. */
export const NETWORK_ID = 0;

export type ProviderKind = "blockfrost" | "koios";

export type AppConfig = {
  providerKind: ProviderKind;
  /** Blockfrost project id, when the Blockfrost provider is selected. */
  blockfrostApiKey: string | null;
  /** Koios token; null means the public, rate-limited tier. */
  koiosApiKey: string | null;
  /**
   * The contracts-library Settings instance circles are bound to, or null
   * when the Preprod deployment reference has not been configured yet.
   * Without it the circle script address cannot be derived, so circles
   * can neither be listed nor created.
   */
  settings: SettingsRef | null;
  /** Human-readable configuration problems, shown in the UI. */
  problems: string[];
};

/** contracts-library's default Settings NFT name: hex for "settings". */
const DEFAULT_SETTINGS_TOKEN_NAME = "73657474696e6773";

function clean(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed === "" ? null : trimmed;
}

export function loadConfig(env: ImportMetaEnv = import.meta.env): AppConfig {
  const problems: string[] = [];

  const blockfrostApiKey = clean(env.VITE_BLOCKFROST_API_KEY);
  const koiosApiKey = clean(env.VITE_KOIOS_API_KEY);
  const forced = clean(env.VITE_PROVIDER)?.toLowerCase();

  let providerKind: ProviderKind;
  if (forced === "blockfrost" || forced === "koios") {
    providerKind = forced;
  } else {
    if (forced !== null) {
      problems.push(
        `VITE_PROVIDER="${forced}" is not understood (use blockfrost or koios); ` +
          "falling back to the default choice.",
      );
    }
    providerKind = blockfrostApiKey !== null ? "blockfrost" : "koios";
  }

  if (providerKind === "blockfrost") {
    if (blockfrostApiKey === null) {
      problems.push(
        "Blockfrost is selected but VITE_BLOCKFROST_API_KEY is empty. " +
          "Add a free Preprod key to frontend/.env (see .env.example), " +
          "or set VITE_PROVIDER=koios.",
      );
    } else if (!blockfrostApiKey.startsWith("preprod")) {
      problems.push(
        "VITE_BLOCKFROST_API_KEY does not start with \"preprod\" — it looks " +
          "like a key for another network. Create a Cardano Preprod project " +
          "at blockfrost.io and use its project id.",
      );
    }
  }

  const policyId = clean(env.VITE_SETTINGS_POLICY_ID)?.toLowerCase() ?? null;
  const tokenName =
    clean(env.VITE_SETTINGS_TOKEN_NAME)?.toLowerCase() ??
    DEFAULT_SETTINGS_TOKEN_NAME;
  const address = clean(env.VITE_SETTINGS_ADDRESS);

  let settings: SettingsRef | null = null;
  if (policyId !== null && address !== null) {
    if (!/^[0-9a-f]{56}$/.test(policyId)) {
      problems.push(
        "VITE_SETTINGS_POLICY_ID is not a 56-hex-character policy id; " +
          "check frontend/.env against the deployment table in the root README.",
      );
    } else if (!address.startsWith("addr_test1")) {
      problems.push(
        "VITE_SETTINGS_ADDRESS does not look like a Preprod address " +
          "(expected addr_test1…); check frontend/.env.",
      );
    } else {
      settings = { policyId, tokenName, address };
    }
  }

  return { providerKind, blockfrostApiKey, koiosApiKey, settings, problems };
}
