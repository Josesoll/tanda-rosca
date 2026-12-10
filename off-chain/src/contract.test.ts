import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  type CircleDatum,
  circleDatumData,
  datumAfterContribute,
  datumAfterJoin,
  decodeCircleDatum,
  expectedValue,
  getBundledValidators,
  hasBundledBlueprint,
  payoutOutcome,
  type SettingsRef,
  TandaContract,
  THREAD_TOKEN_NAME_HEX,
  toKeyHash,
  validityLowerBound,
} from "./contract.js";
import { settingsRefFor } from "./settings.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script parameterisation,
// datum encoding and the transition mirrors are pure.
const bundled = hasBundledBlueprint();

const SEED_UTXO = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};

const ORGANIZER = "aa".repeat(28);
const MEMBERS = ["00".repeat(28), "11".repeat(28), "22".repeat(28)];

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    {
      seedUtxo: { ...SEED_UTXO, outputIndex },
      authKeyHash: "00000000000000000000000000000000000000000000000000000000",
      applyDelay: 0,
    },
    0,
  );
}

function offlineContract(settings: SettingsRef): TandaContract {
  return new TandaContract({
    // Pure derivation does not touch these; cast for the offline test.
    provider: undefined as never,
    wallet: undefined as never,
    network: "preview",
    settings,
  });
}

function fillingDatum(): CircleDatum {
  return {
    organizer: ORGANIZER,
    members: MEMBERS,
    collaterals: [0n, 0n, 0n],
    contribution: 10_000_000n,
    collateralRequired: 30_000_000n,
    buffer: 2_000_000n,
    round: 0,
    contributed: [false, false, false],
    roundDeadline: 0n,
    roundDuration: 86_400_000n,
    phase: "Filling",
    threadPolicy: "33".repeat(28),
    threadName: THREAD_TOKEN_NAME_HEX,
    seed: SEED_UTXO,
  };
}

function activeDatum(): CircleDatum {
  return {
    ...fillingDatum(),
    collaterals: [30_000_000n, 30_000_000n, 30_000_000n],
    phase: "Active",
    roundDeadline: 87_400_000n,
  };
}

describe("Tanda off-chain", () => {
  it.runIf(bundled)("bundles both validators from the blueprint", () => {
    const { thread, circle } = getBundledValidators();
    expect(thread.length).toBeGreaterThan(0);
    expect(circle.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("derives thread policy and circle address from the blueprint", () => {
    const contract = offlineContract(settingsRef(0));
    const scripts = contract.getScripts(SEED_UTXO);

    // Policy id is a 28-byte blake2b-224 hash → 56 hex chars.
    expect(scripts.threadPolicy).toMatch(/^[0-9a-f]{56}$/);
    expect(scripts.threadUnit).toBe(scripts.threadPolicy + THREAD_TOKEN_NAME_HEX);
    // Preview/preprod script addresses are bech32 with the `addr_test` HRP.
    expect(scripts.circleAddress.startsWith("addr_test")).toBe(true);
  });

  it.runIf(bundled)("binds the thread policy to the seed UTxO, not the circle address", () => {
    const contract = offlineContract(settingsRef(0));
    const a = contract.getScripts(SEED_UTXO);
    const b = contract.getScripts({ ...SEED_UTXO, outputIndex: 1 });
    // One-shot: a different seed is a different thread NFT…
    expect(b.threadPolicy).not.toBe(a.threadPolicy);
    // …but every circle lives at the same address, told apart by its NFT.
    expect(b.circleAddress).toBe(a.circleAddress);
  });

  it.runIf(bundled)("binds the circle address to the Settings instance", () => {
    const a = offlineContract(settingsRef(0)).getScripts(SEED_UTXO);
    const b = offlineContract(settingsRef(1)).getScripts(SEED_UTXO);
    expect(b.circleAddress).not.toBe(a.circleAddress);
    expect(b.threadPolicy).not.toBe(a.threadPolicy);
  });

  it("round-trips a circle datum through Plutus data", () => {
    const datum = activeDatum();
    const cbor = serializeData(circleDatumData(datum));
    expect(decodeCircleDatum(cbor)).toEqual(datum);
  });

  it("rejects a datum that is not a CircleDatum", () => {
    expect(() => decodeCircleDatum(serializeData(42n))).toThrow(
      /Not a Plutus constructor|not a CircleDatum/,
    );
  });

  it("computes the value a circle UTxO must hold", () => {
    // Filling, nobody joined: just the buffer.
    expect(expectedValue(fillingDatum())).toBe(2_000_000n);
    // Active, two of three contributed: buffer + collateral + 2 contributions.
    const d = { ...activeDatum(), contributed: [true, true, false] };
    expect(expectedValue(d)).toBe(2_000_000n + 90_000_000n + 20_000_000n);
  });

  it("join locks collateral and the last join activates the circle", () => {
    const joined = datumAfterJoin(fillingDatum(), 0, 1_000_000n);
    expect(joined.phase).toBe("Filling");
    expect(joined.collaterals).toEqual([30_000_000n, 0n, 0n]);

    const almost = { ...fillingDatum(), collaterals: [30_000_000n, 30_000_000n, 0n] };
    const active = datumAfterJoin(almost, 2, 1_000_000n);
    expect(active.phase).toBe("Active");
    expect(active.round).toBe(0);
    expect(active.contributed).toEqual([false, false, false]);
    // Deadline = validity lower bound + round duration, as on chain.
    expect(active.roundDeadline).toBe(1_000_000n + 86_400_000n);
  });

  it("contribute marks exactly one member", () => {
    const after = datumAfterContribute(activeDatum(), 1);
    expect(after.contributed).toEqual([false, true, false]);
    expect(expectedValue(after)).toBe(expectedValue(activeDatum()) + 10_000_000n);
  });

  it("payout pays the full pot to members[round] and advances", () => {
    const d = { ...activeDatum(), contributed: [true, true, true] };
    const outcome = payoutOutcome(d, 2_000_000n);
    expect(outcome.recipient).toBe(MEMBERS[0]);
    expect(outcome.pot).toBe(30_000_000n);
    expect(outcome.isLastRound).toBe(false);
    expect(outcome.nextDatum?.round).toBe(1);
    expect(outcome.nextDatum?.contributed).toEqual([false, false, false]);
    // Next deadline never moves backwards: old deadline + duration wins here.
    expect(outcome.nextDatum?.roundDeadline).toBe(87_400_000n + 86_400_000n);
    // Value conservation: continuing value = spent value − pot.
    expect(expectedValue(outcome.nextDatum!)).toBe(expectedValue(d) - outcome.pot);
  });

  it("settle slashes a defaulter's collateral and still pays the full pot", () => {
    const d = { ...activeDatum(), contributed: [true, true, false] };
    const outcome = payoutOutcome(d, 90_000_000n);
    expect(outcome.pot).toBe(30_000_000n);
    expect(outcome.collateralsAfterSlash).toEqual([
      30_000_000n,
      30_000_000n,
      20_000_000n,
    ]);
    // Late settlement: next deadline is lower bound + duration.
    expect(outcome.nextDatum?.roundDeadline).toBe(90_000_000n + 86_400_000n);
    expect(expectedValue(outcome.nextDatum!)).toBe(expectedValue(d) - outcome.pot);
  });

  it("the last round closes the circle with refunds due", () => {
    const d = {
      ...activeDatum(),
      round: 2,
      contributed: [true, true, true],
      collaterals: [30_000_000n, 20_000_000n, 30_000_000n],
    };
    const outcome = payoutOutcome(d, 200_000_000n);
    expect(outcome.isLastRound).toBe(true);
    expect(outcome.nextDatum).toBeNull();
    expect(outcome.recipient).toBe(MEMBERS[2]);
    // Everything locked is accounted: pot + refunds + buffer = UTxO value.
    const refunds = outcome.collateralsAfterSlash.reduce((a, c) => a + c, 0n);
    expect(outcome.pot + refunds + d.buffer).toBe(expectedValue(d));
  });

  it("normalises members given as key hashes or addresses", () => {
    expect(toKeyHash(MEMBERS[1]!)).toBe(MEMBERS[1]);
    expect(toKeyHash(MEMBERS[1]!.toUpperCase())).toBe(MEMBERS[1]);
    // Enterprise address for key hash 0x11… on a test network.
    expect(
      toKeyHash("addr_test1vqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygxrcya6"),
    ).toBe(MEMBERS[1]);
  });

  it("aligns the validity lower bound to the next whole second", () => {
    expect(validityLowerBound(1_700_000_000_000)).toBe(1_700_000_000_000n);
    expect(validityLowerBound(1_700_000_000_001)).toBe(1_700_000_001_000n);
  });

  it.runIf(bundled)("rejects circles the validator would refuse", async () => {
    const contract = offlineContract(settingsRef(0));
    const base = { contribution: 10_000_000n, roundDurationMs: 86_400_000n };
    await expect(
      contract.createCircle({ ...base, members: [MEMBERS[0]!] }),
    ).rejects.toThrow(/at least 2 members/);
    await expect(
      contract.createCircle({ ...base, members: [MEMBERS[0]!, MEMBERS[0]!] }),
    ).rejects.toThrow(/distinct/);
    await expect(
      contract.createCircle({
        ...base,
        members: MEMBERS,
        collateralRequired: 20_000_000n, // < 3 × contribution
      }),
    ).rejects.toThrow(/worst case/);
    await expect(
      contract.createCircle({ ...base, members: MEMBERS, buffer: 1_000_000n }),
    ).rejects.toThrow(/Buffer/);
  });
});
