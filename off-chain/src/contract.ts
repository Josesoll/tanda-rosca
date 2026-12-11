import {
  applyParamsToScript,
  builtinByteString,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  type IFetcher,
  type ISubmitter,
  mConStr,
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  networkConfig,
  type NetworkInput,
  output,
  outputReference,
  pubKeyAddress,
  referenceInput,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  stringToHex,
  TxBuilder,
  type TxPart,
  type TxWallet,
  type UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Tanda protocol (rotating savings
// circles with collateral-backed default protection; see ../../spec/tanda.md),
// composed with the contracts-library Settings protocol (beta). This module
// has no Node-only dependencies (no `fs`), so it is safe to import in a
// browser frontend as well as a backend. The on-chain blueprint is bundled in
// at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validators —
// consumers never supply them.
//
// One UTxO per circle, identified by a one-shot thread NFT. The datum is the
// full state; every builder here mirrors the validator's transition rules so
// the transaction it produces is exactly the one the validator expects
// (continuing output value and datum, payments, required signers, validity
// lower bound). The validator remains the source of truth: a builder bug can
// only produce a transaction the chain rejects, never move funds wrongly.
//
// Settings composition: Create (thread mint) and Join read the Settings UTxO
// as a reference input and refuse while `pause_protocol` is true. Contribute,
// Payout, SettleDefault, Cancel and refunds are never paused.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/** Asset name of every circle's thread NFT (the policy differs per circle). */
export const THREAD_TOKEN_NAME = "TANDA";
export const THREAD_TOKEN_NAME_HEX = stringToHex(THREAD_TOKEN_NAME);

/**
 * Buffer a circle locks at creation, returned to the organizer at the end.
 * The validator accepts any buffer >= 2 ADA, but the circle output (thread
 * NFT + inline datum) needs ~2.09 ADA of min-ADA at current parameters, so
 * the builder default sits safely above that.
 */
export const MIN_BUFFER = 3_000_000n;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The two compiled validators the Tanda flow needs. */
export type TandaValidators = {
  /** Compiled code of the `thread` one-shot minting policy. */
  thread: string;
  /** Compiled code of the `circle` spending validator. */
  circle: string;
};

/** A reference to the seed UTxO that parameterises a circle's thread policy. */
export type SeedUtxo = {
  txHash: string;
  outputIndex: number;
};

/**
 * The Settings instance the circles are gated by: the settings NFT (policy id
 * + hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "tanda.circle.spend". We match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the thread (mint) and circle (spend) validators out of a blueprint. */
export function getTandaValidators(blueprint: Blueprint): TandaValidators {
  return {
    thread: findValidator(blueprint, "thread.mint"),
    circle: findValidator(blueprint, "circle.spend"),
  };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The Tanda validators bundled at build time. Throws if none was bundled —
 * build the on-chain component and run the off-chain `just build`.
 */
export function getBundledValidators(): TandaValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getTandaValidators(bundledBlueprint);
}

/**
 * Where the contracts read the chain and send transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both. Give a MeshWallet
 * the same provider object: its UTxO reads are cached for 10 s, and a submit
 * clears that cache.
 */
export type TandaProvider = IFetcher & ISubmitter;

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

// ---------------------------------------------------------------------------
// Circle state (the datum), as a plain TypeScript value
// ---------------------------------------------------------------------------

export type Phase = "Filling" | "Active" | "Finished";

/** Mirror of the on-chain `CircleDatum`. Lovelace amounts are bigint. */
export type CircleDatum = {
  /** Organizer payment key hash (hex). */
  organizer: string;
  /** Member payment key hashes (hex), in payout order. */
  members: string[];
  /** Parallel to `members`: 0 until joined, reduced by slashing. */
  collaterals: bigint[];
  /** Lovelace each member contributes per round. */
  contribution: bigint;
  /** Lovelace each member locks on joining (>= members × contribution). */
  collateralRequired: bigint;
  /** Min-ADA buffer locked by the organizer, returned at the end. */
  buffer: bigint;
  /** Current round, 0-based; the pot goes to `members[round]`. */
  round: number;
  /** Parallel to `members`: who has contributed this round. */
  contributed: boolean[];
  /** POSIX ms after which default settlement becomes possible. */
  roundDeadline: bigint;
  /** Round length in ms. */
  roundDuration: bigint;
  phase: Phase;
  /** Thread NFT policy id (hex) and asset name (hex). */
  threadPolicy: string;
  threadName: string;
  /** One-shot seed UTxO the thread policy is parameterised by. */
  seed: SeedUtxo;
};

const PHASES: Phase[] = ["Filling", "Active", "Finished"];

/** Encode a circle datum as Plutus data (inline datum of the circle UTxO). */
export function circleDatumData(d: CircleDatum): Data {
  return mConStr0([
    d.organizer,
    d.members,
    d.collaterals,
    d.contribution,
    d.collateralRequired,
    d.buffer,
    BigInt(d.round),
    d.contributed.map((c) => (c ? mConStr1([]) : mConStr0([]))),
    d.roundDeadline,
    d.roundDuration,
    mConStr(PHASES.indexOf(d.phase), []),
    d.threadPolicy,
    d.threadName,
    d.seed.txHash,
    BigInt(d.seed.outputIndex),
  ]);
}

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  bytes?: string;
  int?: number | bigint;
  list?: PlutusJson[];
};

function constrIndex(value: PlutusJson | undefined): number {
  const index = value?.constructor;
  if (typeof index !== "number" && typeof index !== "bigint") {
    throw new Error("Not a Plutus constructor");
  }
  return Number(index);
}

function asBytes(value: PlutusJson | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("Not Plutus bytes");
  return value.bytes;
}

function asInt(value: PlutusJson | undefined): bigint {
  if (typeof value?.int !== "number" && typeof value?.int !== "bigint") {
    throw new Error("Not a Plutus integer");
  }
  return BigInt(value.int);
}

function asList(value: PlutusJson | undefined): PlutusJson[] {
  if (!Array.isArray(value?.list)) throw new Error("Not a Plutus list");
  return value.list;
}

/** Decode a circle UTxO's inline datum (CBOR hex) into a `CircleDatum`. */
export function decodeCircleDatum(datumCbor: string): CircleDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  if (constrIndex(json) !== 0 || (json.fields?.length ?? 0) !== 15) {
    throw new Error("Datum is not a CircleDatum");
  }
  const f = json.fields!;
  const phase = PHASES[constrIndex(f[10])];
  if (phase === undefined) throw new Error("CircleDatum has an unknown phase");
  return {
    organizer: asBytes(f[0]),
    members: asList(f[1]).map(asBytes),
    collaterals: asList(f[2]).map(asInt),
    contribution: asInt(f[3]),
    collateralRequired: asInt(f[4]),
    buffer: asInt(f[5]),
    round: Number(asInt(f[6])),
    contributed: asList(f[7]).map((c) => constrIndex(c) === 1),
    roundDeadline: asInt(f[8]),
    roundDuration: asInt(f[9]),
    phase,
    threadPolicy: asBytes(f[11]),
    threadName: asBytes(f[12]),
    seed: { txHash: asBytes(f[13]), outputIndex: Number(asInt(f[14])) },
  };
}

/**
 * Lovelace the circle UTxO must hold for a datum: buffer + locked collateral
 * + this round's collected contributions. Mirrors `expected_value` on chain;
 * the continuing output of every transition carries exactly this.
 */
export function expectedValue(d: CircleDatum): bigint {
  const collected =
    BigInt(d.contributed.filter(Boolean).length) * d.contribution;
  return d.buffer + d.collaterals.reduce((a, c) => a + c, 0n) + collected;
}

/** The thread NFT unit (policy id + hex asset name) identifying a circle. */
export function threadUnit(d: CircleDatum): string {
  return d.threadPolicy + d.threadName;
}

// ---------------------------------------------------------------------------
// Pure transition mirrors (what the validator will check). Exported so a
// frontend can preview the next state and tests can pin the rules down
// without a chain.
// ---------------------------------------------------------------------------

/**
 * Datum after `members[memberIndex]` joins. When the last member joins the
 * circle activates: round 0 starts and the deadline is the transaction's
 * validity UPPER bound + round duration, so members always get a full
 * round from submission (a lower bound can lie in the past).
 */
export function datumAfterJoin(
  d: CircleDatum,
  memberIndex: number,
  validityUpperBoundMs: bigint,
): CircleDatum {
  const collaterals = d.collaterals.map((c, i) =>
    i === memberIndex ? d.collateralRequired : c,
  );
  if (collaterals.every((c) => c > 0n)) {
    return {
      ...d,
      collaterals,
      phase: "Active",
      round: 0,
      contributed: d.members.map(() => false),
      roundDeadline: validityUpperBoundMs + d.roundDuration,
    };
  }
  return { ...d, collaterals };
}

/** Datum after `members[memberIndex]` contributes this round. */
export function datumAfterContribute(
  d: CircleDatum,
  memberIndex: number,
): CircleDatum {
  return {
    ...d,
    contributed: d.contributed.map((c, i) => (i === memberIndex ? true : c)),
  };
}

export type PayoutOutcome = {
  /** Pot recipient payment key hash: `members[round]`. */
  recipient: string;
  /** Pot size: members × contribution, always paid in full. */
  pot: bigint;
  /** Collaterals after slashing members who did not contribute. */
  collateralsAfterSlash: bigint[];
  /** True on the last round: circle closes, refunds + thread burn. */
  isLastRound: boolean;
  /** Continuing datum, or null when the circle closes. */
  nextDatum: CircleDatum | null;
};

/**
 * What Payout (everyone contributed) or SettleDefault (deadline passed,
 * missing contributions slashed from collateral) does to a circle.
 * `validityUpperBoundMs` is the transaction's validity upper bound, which
 * the next deadline is derived from (never shortening the round).
 */
export function payoutOutcome(
  d: CircleDatum,
  validityUpperBoundMs: bigint,
): PayoutOutcome {
  const n = d.members.length;
  const collateralsAfterSlash = d.collaterals.map((c, i) =>
    d.contributed[i] ? c : c - d.contribution,
  );
  const isLastRound = d.round === n - 1;
  const nextDatum = isLastRound
    ? null
    : {
        ...d,
        collaterals: collateralsAfterSlash,
        round: d.round + 1,
        contributed: d.members.map(() => false),
        roundDeadline:
          d.roundDeadline + d.roundDuration >
          validityUpperBoundMs + d.roundDuration
            ? d.roundDeadline + d.roundDuration
            : validityUpperBoundMs + d.roundDuration,
      };
  return {
    recipient: d.members[d.round]!,
    pot: BigInt(n) * d.contribution,
    collateralsAfterSlash,
    isLastRound,
    nextDatum,
  };
}

// ---------------------------------------------------------------------------
// The contract: script derivation + transaction builders
// ---------------------------------------------------------------------------

/**
 * The parameterised scripts and derived identifiers for one circle. Useful on
 * a frontend to display the thread policy / circle address without building
 * a transaction.
 */
export type CircleScripts = {
  threadScript: string;
  threadPolicy: string;
  circleScript: string;
  circleAddress: string;
  /** The full asset unit (policy id + hex token name) of the thread NFT. */
  threadUnit: string;
};

export type TandaContractInput = {
  /** Reads chain state (UTxOs, protocol parameters, cost models) and submits. */
  provider: TandaProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /** The Settings instance that can pause creating/joining circles. */
  settings: SettingsRef;
};

export type CreateCircleParams = {
  /**
   * Members in payout order, as bech32 payment addresses or 56-hex payment
   * key hashes. At least 2, all distinct.
   */
  members: string[];
  /** Lovelace each member contributes per round. */
  contribution: bigint;
  /**
   * Lovelace each member locks on joining. Defaults to the worst case,
   * members × contribution (the validator's minimum).
   */
  collateralRequired?: bigint;
  /** Min-ADA buffer locked by the organizer. Defaults to `MIN_BUFFER`. */
  buffer?: bigint;
  /** Round length in milliseconds. */
  roundDurationMs: bigint;
  /**
   * Organizer payment key hash or address. Defaults to the wallet's payment
   * key. The organizer signs Create (and later Cancel) and gets the buffer
   * back when the circle closes.
   */
  organizer?: string;
};

/**
 * How long a built transaction stays valid, from its lower bound. Kept under
 * the 300-slot safe zone of a Yaci devnet (600-slot epochs): a longer upper
 * bound is past the ledger's foreseeable horizon there and submission fails
 * with PastHorizon. On public networks 4 minutes is ample.
 */
export const TX_TTL_MS = 4 * 60_000;

/**
 * The validity lower bound builders use: the next whole second at or after
 * `nowMs`. Slot starts on every supported network fall on whole seconds, so
 * the lower bound the validator reads (`lower_bound(tx)`) is exactly this
 * value — which the next round deadline is computed from.
 */
export function validityLowerBound(nowMs: number): bigint {
  return BigInt(Math.ceil(nowMs / 1000) * 1000);
}

/** Normalise a member/organizer given as address or key hash to a key hash. */
export function toKeyHash(addressOrKeyHash: string): string {
  if (/^[0-9a-fA-F]{56}$/.test(addressOrKeyHash)) {
    return addressOrKeyHash.toLowerCase();
  }
  const { pubKeyHash } = deserializeAddress(addressOrKeyHash);
  if (!pubKeyHash) {
    throw new Error(`"${addressOrKeyHash}" has no payment key hash`);
  }
  return pubKeyHash;
}

export class TandaContract {
  private readonly provider: TandaProvider;
  private readonly wallet: TxWallet;
  private readonly settings: SettingsRef;
  private readonly networkId: number;
  private readonly builder: TxBuilder;
  private readonly threadCompiledCode: string;
  private readonly circleCompiledCode: string;

  constructor(input: TandaContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.networkId = networkConfig(input.network).networkId;
    // One builder builds every Tanda transaction. It reads protocol
    // parameters and cost models from the provider, and works out the
    // scripts' execution units with Mesh's local evaluator.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    const validators = getBundledValidators();
    this.threadCompiledCode = validators.thread;
    this.circleCompiledCode = validators.circle;
  }

  /** Apply the (seed UTxO, settings policy, settings token name) parameters. */
  private threadCbor(seed: SeedUtxo): string {
    return applyParamsToScript(
      this.threadCompiledCode,
      [
        outputReference(seed.txHash, seed.outputIndex),
        builtinByteString(this.settings.policyId),
        builtinByteString(this.settings.tokenName),
      ],
      "JSON",
    );
  }

  /** Apply the (settings policy, settings token name) parameters. */
  private circleCbor(): string {
    return applyParamsToScript(this.circleCompiledCode, [
      this.settings.policyId,
      this.settings.tokenName,
    ]);
  }

  /**
   * Derive the parameterised scripts, thread policy, and circle address for
   * a circle seeded by `seed`. Pure: no wallet or network access, so it is
   * safe to call from a frontend to preview an address. The circle address
   * depends only on the Settings instance, so every circle lives at the
   * same address, told apart by its thread NFT.
   */
  getScripts(seed: SeedUtxo): CircleScripts {
    const threadScript = this.threadCbor(seed);
    const threadPolicy = resolveScriptHash(threadScript, LANGUAGE_VERSION);
    const circleScript = this.circleCbor();
    return {
      threadScript,
      threadPolicy,
      circleScript,
      circleAddress: this.builder.scriptAddress({
        code: circleScript,
        version: LANGUAGE_VERSION,
      }),
      threadUnit: threadPolicy + THREAD_TOKEN_NAME_HEX,
    };
  }

  /** Enterprise (payment-only) address for a key hash on this network. */
  private addressOf(keyHash: string): string {
    return serializeAddressObj(pubKeyAddress(keyHash), this.networkId);
  }

  private async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    return utxo;
  }

  private async walletKeyHash(): Promise<string> {
    const { changeAddress } = await this.builder.readPayer(this.wallet);
    return toKeyHash(changeAddress);
  }

  /**
   * Build a transaction that creates a circle: mint the one-shot thread NFT
   * (seeded by a wallet UTxO) and lock the buffer at the circle address with
   * the initial `Filling` datum. Refused while the protocol is paused (the
   * Settings UTxO rides along as a reference input). Returns the built,
   * UNSIGNED transaction (`await built.sign()` then `await built.submit()`)
   * plus the initial datum and scripts, so callers can track the circle.
   */
  createCircle = async (
    params: CreateCircleParams,
  ): Promise<{ built: BuiltTx; datum: CircleDatum; scripts: CircleScripts }> => {
    const members = params.members.map(toKeyHash);
    if (members.length < 2) throw new Error("A circle needs at least 2 members");
    if (new Set(members).size !== members.length) {
      throw new Error("Circle members must be distinct");
    }
    if (params.contribution <= 0n) throw new Error("Contribution must be positive");
    const collateralRequired =
      params.collateralRequired ?? BigInt(members.length) * params.contribution;
    if (collateralRequired < BigInt(members.length) * params.contribution) {
      throw new Error(
        "Collateral must cover the worst case: members × contribution",
      );
    }
    const buffer = params.buffer ?? MIN_BUFFER;
    if (buffer < MIN_BUFFER) throw new Error(`Buffer must be at least ${MIN_BUFFER}`);
    if (params.roundDurationMs <= 0n) throw new Error("Round duration must be positive");
    const organizer = params.organizer
      ? toKeyHash(params.organizer)
      : await this.walletKeyHash();

    // The one-shot thread policy is parameterised by a UTxO the transaction
    // spends, so the NFT can never be minted again: take one of the wallet's.
    const { utxos } = await this.builder.readPayer(this.wallet);
    const seedUtxo = utxos[0];
    if (seedUtxo === undefined) throw new Error("No UTxOs found in wallet");
    const seed: SeedUtxo = {
      txHash: seedUtxo.txHash,
      outputIndex: seedUtxo.outputIndex,
    };
    const scripts = this.getScripts(seed);
    const datum: CircleDatum = {
      organizer,
      members,
      collaterals: members.map(() => 0n),
      contribution: params.contribution,
      collateralRequired,
      buffer,
      round: 0,
      contributed: members.map(() => false),
      roundDeadline: 0n,
      roundDuration: params.roundDurationMs,
      phase: "Filling",
      threadPolicy: scripts.threadPolicy,
      threadName: THREAD_TOKEN_NAME_HEX,
      seed,
    };

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seedUtxo, label: "seed" }),
        mint.plutus({
          script: { code: scripts.threadScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) }, // MintThread
          assets: { [THREAD_TOKEN_NAME_HEX]: 1n },
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        validity({ until: Number(validityLowerBound(Date.now())) + TX_TTL_MS }),
        guard.pubKey({ keyHash: organizer }),
        output({
          address: scripts.circleAddress,
          value: { lovelace: buffer, [scripts.threadUnit]: 1n },
          datum: { type: "inline", data: circleDatumData(datum) },
          label: "circle",
        }),
      ],
      { payer: this.wallet },
    );
    return { built, datum, scripts };
  };

  /** The decoded state of a circle UTxO (its inline datum). */
  getCircleState = (circleUtxo: UTxO): CircleDatum => {
    if (circleUtxo.output.plutusData === undefined) {
      throw new Error("Circle UTxO has no inline datum");
    }
    return decodeCircleDatum(circleUtxo.output.plutusData);
  };

  /**
   * Find the circle UTxO produced by a `createCircle` transaction (or by any
   * transition that keeps the circle alive): the output carrying an inline
   * datum that decodes as a CircleDatum.
   */
  getCircleUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find((u) => {
      if (u.output.plutusData === undefined) return false;
      try {
        decodeCircleDatum(u.output.plutusData);
        return true;
      } catch {
        return false;
      }
    });
  };

  /**
   * Every live circle at the circle address, with decoded state. Circles
   * whose datum does not decode (foreign UTxOs sent to the address) are
   * skipped.
   */
  listCircles = async (): Promise<{ utxo: UTxO; datum: CircleDatum }[]> => {
    const { circleAddress } = this.getScripts({ txHash: "00".repeat(32), outputIndex: 0 });
    const utxos = await this.provider.fetchAddressUTxOs(circleAddress);
    const circles: { utxo: UTxO; datum: CircleDatum }[] = [];
    for (const utxo of utxos) {
      if (utxo.output.plutusData === undefined) continue;
      try {
        circles.push({ utxo, datum: decodeCircleDatum(utxo.output.plutusData) });
      } catch {
        // Not a circle UTxO; ignore.
      }
    }
    return circles;
  };

  /**
   * Build a Join transaction: `members[memberIndex]` locks exactly
   * `collateralRequired`. The member must sign (the wallet should be the
   * member's). Refused while paused. When the last member joins, the circle
   * activates and round 0's deadline starts at the validity upper bound.
   * `nowMs` defaults to the local clock; pass chain time on a devnet whose
   * clock differs.
   */
  joinCircle = async (
    circleUtxo: UTxO,
    memberIndex: number,
    nowMs: number = Date.now(),
  ): Promise<BuiltTx> => {
    const datum = this.getCircleState(circleUtxo);
    const member = datum.members[memberIndex];
    if (member === undefined) throw new Error(`No member at index ${memberIndex}`);
    const lowerBound = validityLowerBound(nowMs);
    const next = datumAfterJoin(datum, memberIndex, lowerBound + BigInt(TX_TTL_MS));
    const scripts = this.getScripts(datum.seed);
    return this.builder.build(
      [
        spend.plutus({
          utxo: circleUtxo,
          script: { code: scripts.circleScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([BigInt(memberIndex)]) }, // Join
          label: "circle",
        }),
        referenceInput({ utxo: await this.settingsUtxo(), label: "settings" }),
        guard.pubKey({ keyHash: member }),
        validity({ from: lowerBound, until: lowerBound + BigInt(TX_TTL_MS) }),
        output({
          address: scripts.circleAddress,
          value: { lovelace: expectedValue(next), [threadUnit(next)]: 1n },
          datum: { type: "inline", data: circleDatumData(next) },
          label: "circle",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a Contribute transaction: `members[memberIndex]` pays this round's
   * contribution into the circle. The member must sign. Never paused; the
   * deadline is when default settlement becomes possible, not a cutoff, so
   * late contributions still count until someone settles.
   */
  contribute = async (
    circleUtxo: UTxO,
    memberIndex: number,
  ): Promise<BuiltTx> => {
    const datum = this.getCircleState(circleUtxo);
    const member = datum.members[memberIndex];
    if (member === undefined) throw new Error(`No member at index ${memberIndex}`);
    const next = datumAfterContribute(datum, memberIndex);
    const scripts = this.getScripts(datum.seed);
    return this.builder.build(
      [
        spend.plutus({
          utxo: circleUtxo,
          script: { code: scripts.circleScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr2([BigInt(memberIndex)]) }, // Contribute
          label: "circle",
        }),
        guard.pubKey({ keyHash: member }),
        validity({ until: Number(validityLowerBound(Date.now())) + TX_TTL_MS }),
        output({
          address: scripts.circleAddress,
          value: { lovelace: expectedValue(next), [threadUnit(next)]: 1n },
          datum: { type: "inline", data: circleDatumData(next) },
          label: "circle",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a Payout transaction: everyone contributed, so the pot goes to
   * `members[round]` and the circle advances (or closes on the last round:
   * collateral refunded, buffer returned, thread NFT burned).
   * Permissionless — any wallet can pay the fee and trigger it. Never paused.
   */
  payout = async (
    circleUtxo: UTxO,
    nowMs: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.payoutLike(circleUtxo, false, nowMs);
  };

  /**
   * Build a SettleDefault transaction: the round deadline has passed and
   * someone did not contribute, so their contribution is slashed from their
   * collateral and the pot is still paid in full. Permissionless, never
   * paused. The validity lower bound is set past the deadline, as the
   * validator requires.
   */
  settleDefault = async (
    circleUtxo: UTxO,
    nowMs: number = Date.now(),
  ): Promise<BuiltTx> => {
    return this.payoutLike(circleUtxo, true, nowMs);
  };

  private payoutLike = async (
    circleUtxo: UTxO,
    settleDefault: boolean,
    nowMs: number,
  ): Promise<BuiltTx> => {
    const datum = this.getCircleState(circleUtxo);
    // SettleDefault needs lower_bound > round_deadline; the next deadline
    // is derived from the validity upper bound (lowerBound + TTL).
    const earliest = settleDefault
      ? Math.max(nowMs, Number(datum.roundDeadline) + 1)
      : nowMs;
    const lowerBound = validityLowerBound(earliest);
    const outcome = payoutOutcome(datum, lowerBound + BigInt(TX_TTL_MS));
    const scripts = this.getScripts(datum.seed);

    const parts: TxPart[] = [
      spend.plutus({
        utxo: circleUtxo,
        script: { code: scripts.circleScript, version: LANGUAGE_VERSION },
        // Payout is constructor 3, SettleDefault constructor 4.
        redeemer: { data: mConStr(settleDefault ? 4 : 3, []) },
        label: "circle",
      }),
      validity({ from: lowerBound, until: lowerBound + BigInt(TX_TTL_MS) }),
      output({
        address: this.addressOf(outcome.recipient),
        value: { lovelace: outcome.pot },
        label: "pot",
      }),
    ];

    if (outcome.nextDatum !== null) {
      parts.push(
        output({
          address: scripts.circleAddress,
          value: {
            lovelace: expectedValue(outcome.nextDatum),
            [threadUnit(outcome.nextDatum)]: 1n,
          },
          datum: { type: "inline", data: circleDatumData(outcome.nextDatum) },
          label: "circle",
        }),
      );
    } else {
      // Last round: refund remaining collateral, return the buffer, burn
      // the thread NFT. Zero refunds are skipped (nothing to pay).
      datum.members.forEach((member, i) => {
        const refund = outcome.collateralsAfterSlash[i]!;
        if (refund > 0n) {
          parts.push(
            output({
              address: this.addressOf(member),
              value: { lovelace: refund },
              label: `refund-${i}`,
            }),
          );
        }
      });
      parts.push(
        output({
          address: this.addressOf(datum.organizer),
          value: { lovelace: datum.buffer },
          label: "buffer",
        }),
        mint.plutus({
          script: { code: scripts.threadScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) }, // BurnThread
          assets: { [THREAD_TOKEN_NAME_HEX]: -1n },
        }),
      );
    }

    return this.builder.build(parts, { payer: this.wallet });
  };

  /**
   * Build a Cancel transaction: before the circle starts, cancel it —
   * every joined member's collateral is refunded, the buffer returns to
   * the organizer, and the thread NFT is burned. The signer must be the
   * organizer or a member who already locked collateral, so a vanished
   * organizer cannot trap joined members. Never paused.
   */
  cancelCircle = async (circleUtxo: UTxO): Promise<BuiltTx> => {
    const datum = this.getCircleState(circleUtxo);
    const signer = await this.walletKeyHash();
    const joinedIndex = datum.members.indexOf(signer);
    if (
      signer !== datum.organizer &&
      !(joinedIndex >= 0 && datum.collaterals[joinedIndex]! > 0n)
    ) {
      throw new Error(
        "Only the organizer or a joined member can cancel a filling circle",
      );
    }
    const scripts = this.getScripts(datum.seed);
    const parts: TxPart[] = [
      spend.plutus({
        utxo: circleUtxo,
        script: { code: scripts.circleScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr1([]) }, // Cancel
        label: "circle",
      }),
      guard.pubKey({ keyHash: signer }),
      validity({ until: Number(validityLowerBound(Date.now())) + TX_TTL_MS }),
      mint.plutus({
        script: { code: scripts.threadScript, version: LANGUAGE_VERSION },
        redeemer: { data: mConStr1([]) }, // BurnThread
        assets: { [THREAD_TOKEN_NAME_HEX]: -1n },
      }),
    ];
    datum.members.forEach((member, i) => {
      const refund = datum.collaterals[i]!;
      if (refund > 0n) {
        parts.push(
          output({
            address: this.addressOf(member),
            value: { lovelace: refund },
            label: `refund-${i}`,
          }),
        );
      }
    });
    parts.push(
      output({
        address: this.addressOf(datum.organizer),
        value: { lovelace: datum.buffer },
        label: "buffer",
      }),
    );
    return this.builder.build(parts, { payer: this.wallet });
  };
}
