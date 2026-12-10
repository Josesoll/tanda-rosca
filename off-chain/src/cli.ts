import { getBundledValidators, hasBundledBlueprint } from "./contract.js";
import {
  createTandaContractFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  type TandaEnv,
  loadDeployment,
  loadEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";
import { chainTime, launchSettings } from "./settings.js";

// Runnable entry point for `just dev` / `npm start` and the Settings and
// Tanda circle commands. It submits real transactions when the blueprint is
// bundled and the required environment variables are present, and degrades
// to guidance otherwise. The blueprint is bundled from
// ../blueprint/plutus.json before this runs (the npm "pre" hooks call
// scripts/bundle-blueprint.mjs).
//
//   npm start                                 # status: blueprint + env + settings
//   npx tsx src/cli.ts settings-init [delayMs] # launch the Settings instance
//   npx tsx src/cli.ts pause | unpause         # propose + apply the pause flag
//   npx tsx src/cli.ts create-circle <contributionLovelace> <roundHours> <memberAddress...>
//   npx tsx src/cli.ts circles                 # list live circles + state
//   npx tsx src/cli.ts join <circleTxHash> <memberIndex>
//   npx tsx src/cli.ts contribute <circleTxHash> <memberIndex>
//   npx tsx src/cli.ts payout <circleTxHash>
//   npx tsx src/cli.ts settle <circleTxHash>
//   npx tsx src/cli.ts cancel <circleTxHash>
//
// The wallet in MNEMONIC is the payer/signer: organizer for create-circle and
// cancel, the member for join/contribute, anyone for payout/settle.

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const { thread, circle } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  thread (mint):  ${thread.length} hex chars`);
  console.log(`  circle (spend): ${circle.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }

  const deployment = loadDeployment();
  if (deployment === null) {
    console.log("Environment ready. No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const { settings, contract } = await createTandaContractFromEnv({
    env: env.env,
    deployment,
  });
  try {
    const state = await settings.read();
    console.log(`Settings: pause_protocol = ${state.paused}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending: pause_protocol = ${state.pending.paused} (apply after ${at})`);
    }
    const circles = await contract.listCircles();
    console.log(`Live circles: ${circles.length}`);
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

function requireEnv(): TandaEnv {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function connect() {
  const env = requireEnv();
  const deployment = loadDeployment();
  if (deployment === null) {
    throw new Error(
      `No Settings instance (${DEPLOYMENT_FILE} missing). Launch one first: ` +
        "npx tsx src/cli.ts settings-init",
    );
  }
  return createTandaContractFromEnv({ env, deployment });
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched with pause_protocol = false.");
  console.log(`  tx: ${txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; circles are bound to it.`);
}

async function setPaused(paused: boolean): Promise<void> {
  const { settings, provider, wallet } = await connect();
  const address = await wallet.getChangeAddress();

  // The settings validator rejects a proposal that doesn't change the value.
  const state = await settings.read();
  if (state.paused === paused && state.pending === null) {
    console.log(`Already pause_protocol = ${paused}; nothing to do.`);
    return;
  }

  let applyAfter: number;
  if (state.pending?.paused === paused) {
    applyAfter = state.pending.applyAfter;
    console.log(`pause_protocol = ${paused} is already proposed; applying it.`);
  } else {
    const proposal = await settings.proposePaused(paused);
    await proposal.built.sign();
    await proposal.built.submit();
    const proposeTx = proposal.built.txHash;
    console.log(`Proposed pause_protocol = ${paused}.`);
    console.log(`  tx: ${proposeTx}`);
    await waitForTx(provider, proposeTx, address);
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply it…`);
  await waitUntil(provider, applyAfter);

  const apply = await settings.apply();
  await apply.sign();
  await apply.submit();
  const applyTx = apply.txHash;
  await waitForTx(provider, applyTx, address);
  console.log(`Applied: pause_protocol = ${paused}.`);
  console.log(`  tx: ${applyTx}`);
}

async function createCircle(
  contributionLovelace: string,
  roundHours: string,
  members: string[],
): Promise<void> {
  const { contract, wallet, provider } = await connect();

  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const { built, datum, scripts } = await contract.createCircle({
    members,
    contribution: BigInt(contributionLovelace),
    roundDurationMs: BigInt(Math.round(Number(roundHours) * 3_600_000)),
  });
  await built.sign(); // the wallet (organizer) signs
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, address);

  console.log("Circle created (phase Filling — members join by locking collateral).");
  console.log(`  tx: ${txHash}`);
  console.log(`  circle address: ${scripts.circleAddress}`);
  console.log(`  thread NFT: ${scripts.threadUnit}`);
  console.log(
    `  ${datum.members.length} members × ${datum.contribution} lovelace/round, ` +
      `collateral ${datum.collateralRequired} each`,
  );
  console.log("Members join with:");
  console.log(`  npx tsx src/cli.ts join ${txHash} <memberIndex>`);
}

async function listCircles(): Promise<void> {
  const { contract } = await connect();
  const circles = await contract.listCircles();
  if (circles.length === 0) {
    console.log("No live circles.");
    return;
  }
  for (const { utxo, datum } of circles) {
    console.log(
      `${utxo.input.txHash}#${utxo.input.outputIndex}  ${datum.phase}  ` +
        `round ${datum.round}/${datum.members.length}  ` +
        `contributed [${datum.contributed.map((c) => (c ? "x" : ".")).join("")}]  ` +
        `deadline ${datum.roundDeadline ? new Date(Number(datum.roundDeadline)).toISOString() : "-"}`,
    );
  }
}

async function circleAction(
  action: "join" | "contribute" | "payout" | "settle" | "cancel",
  circleTxHash: string,
  memberIndex?: string,
): Promise<void> {
  const { contract, provider, wallet } = await connect();
  const circleUtxo = await contract.getCircleUtxo(circleTxHash);
  if (circleUtxo === undefined) {
    throw new Error(`No circle UTxO found in tx ${circleTxHash}.`);
  }
  // Chain time, so validity lower bounds are right even on a devnet whose
  // clock differs from the local one.
  const now = await chainTime(provider);
  const index = memberIndex === undefined ? undefined : Number(memberIndex);
  if ((action === "join" || action === "contribute") && !Number.isInteger(index)) {
    throw new Error(`usage: ${action} <circleTxHash> <memberIndex>`);
  }

  const built =
    action === "join"
      ? await contract.joinCircle(circleUtxo, index!, now)
      : action === "contribute"
        ? await contract.contribute(circleUtxo, index!)
        : action === "payout"
          ? await contract.payout(circleUtxo, now)
          : action === "settle"
            ? await contract.settleDefault(circleUtxo, now)
            : await contract.cancelCircle(circleUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;
  await waitForTx(provider, txHash, await wallet.getChangeAddress());
  console.log(`${action} submitted.`);
  console.log(`  tx: ${txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "pause":
      await setPaused(true);
      break;
    case "unpause":
      await setPaused(false);
      break;
    case "create-circle":
      if (args.length < 4) {
        throw new Error(
          "usage: create-circle <contributionLovelace> <roundHours> <memberAddress...>",
        );
      }
      await createCircle(args[0]!, args[1]!, args.slice(2));
      break;
    case "circles":
      await listCircles();
      break;
    case "join":
    case "contribute":
      if (args.length < 2) throw new Error(`usage: ${command} <circleTxHash> <memberIndex>`);
      await circleAction(command, args[0]!, args[1]);
      break;
    case "payout":
    case "settle":
    case "cancel":
      if (args.length < 1) throw new Error(`usage: ${command} <circleTxHash>`);
      await circleAction(command, args[0]!);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". ` +
          "Use: status | settings-init | pause | unpause | create-circle | " +
          "circles | join | contribute | payout | settle | cancel",
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
