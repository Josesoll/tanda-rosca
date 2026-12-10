// Real end-to-end run against a local devnet chain (cardano-node + Ogmios +
// Kupo, e.g. the components Yaci DevKit downloads): launch Settings, prove
// create is refused while paused, then a full 3-member circle — join locking
// collateral, round 0 payout, round 1 default settled by slashing collateral
// (pot still paid in full), round 2 payout closing with refunds + thread
// burn. Prints "E2E OK" and exits 0 on success.
//
// Prerequisites: a forging devnet node (magic 42) with Ogmios on :1337 and
// Kupo on :1442, genesis funded utxo-keys under ~/.yaci-cli (Yaci layout).
// Run: `just e2e-devnet` (from off-chain/). The gated vitest version of the
// same scenario is src/contract.integration.test.ts (YaciProvider path).
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { KupoProvider, MeshWallet, OgmiosProvider, customNetwork } from "@meshsdk/core";
import { TandaContract } from "./src/contract.js";
import { chainTime, launchSettings, ProtocolSettings } from "./src/settings.js";

const HOME = process.env.HOME!;
const C = `${HOME}/.yaci-cli/local-clusters/default`;
const CLI = `${HOME}/.yaci-cli/cardano-node/bin/cardano-cli`;
const genesis = JSON.parse(readFileSync(`${C}/node/genesis/shelley-genesis.json`, "utf8"));
const systemStart = Date.parse(genesis.systemStart);

const kupo = new KupoProvider("http://127.0.0.1:1442");
const ogmios = new OgmiosProvider("ws://127.0.0.1:1337");

async function tip() {
  const h = await (await fetch("http://127.0.0.1:1442/health")).text();
  const slot = Number(h.match(/kupo_most_recent_node_tip\s+(\d+)/)?.[1] ?? 0);
  return { slot, time: Math.floor((systemStart + slot * 1000) / 1000) };
}

async function resolveDatums(utxos: any[], raw: any[]) {
  for (let i = 0; i < utxos.length; i++) {
    const hash = raw[i]?.datum_hash;
    if (hash && raw[i]?.datum_type === "inline" && !utxos[i].output.plutusData) {
      const r = await fetch(`http://127.0.0.1:1442/datums/${hash}`);
      if (r.ok) { const d: any = await r.json(); utxos[i].output.plutusData = d.datum ?? d; }
    }
  }
  return utxos;
}
async function fetchAddressUTxOs(address: string, asset?: string) {
  const utxos: any[] = await kupo.fetchAddressUTxOs(address, asset as any);
  const raw = await (await fetch(`http://127.0.0.1:1442/matches/${address}?unspent`)).json();
  const byKey = new Map(raw.map((r: any) => [`${r.transaction_id}#${r.output_index}`, r]));
  return resolveDatums(utxos, utxos.map((u) => byKey.get(`${u.input.txHash}#${u.input.outputIndex}`)));
}
async function fetchUTxOs(txHash: string) {
  const raw: any[] = await (await fetch(`http://127.0.0.1:1442/matches/*@${txHash}`)).json().catch(() => []);
  const utxos = (Array.isArray(raw) ? raw : []).map((r: any) => ({
    input: { txHash: r.transaction_id, outputIndex: r.output_index },
    output: {
      address: r.address,
      amount: [
        { unit: "lovelace", quantity: String(r.value.coins) },
        ...Object.entries(r.value.assets ?? {}).map(([k, v]: any) => ({ unit: k.replace(".", ""), quantity: String(v) })),
      ],
      ...(r.script_hash ? { scriptHash: r.script_hash } : {}),
    },
  }));
  return resolveDatums(utxos, raw);
}

const provider: any = {
  fetchAddressUTxOs,
  fetchUTxOs,
  fetchTxInfo: kupo.fetchTxInfo.bind(kupo),
  fetchBlockInfo: kupo.fetchBlockInfo.bind(kupo),
  fetchProtocolParameters: async () => {
    const p: any = await ogmios.fetchProtocolParameters();
    const ada = (v: any) => Number(v?.ada?.lovelace ?? v);
    return {
      epoch: 0,
      minFeeA: p.minFeeCoefficient,
      minFeeB: ada(p.minFeeConstant),
      maxBlockSize: p.maxBlockBodySize.bytes,
      maxTxSize: p.maxTransactionSize.bytes,
      maxBlockHeaderSize: p.maxBlockHeaderSize.bytes,
      keyDeposit: ada(p.stakeCredentialDeposit),
      poolDeposit: ada(p.stakePoolDeposit),
      decentralisation: 0,
      minPoolCost: String(ada(p.minStakePoolCost)),
      priceMem: eval(p.scriptExecutionPrices.memory),
      priceStep: eval(p.scriptExecutionPrices.cpu),
      maxTxExMem: String(p.maxExecutionUnitsPerTransaction.memory),
      maxTxExSteps: String(p.maxExecutionUnitsPerTransaction.cpu),
      maxBlockExMem: String(p.maxExecutionUnitsPerBlock.memory),
      maxBlockExSteps: String(p.maxExecutionUnitsPerBlock.cpu),
      maxValSize: p.maxValueSize.bytes,
      collateralPercent: p.collateralPercentage,
      maxCollateralInputs: p.maxCollateralInputs,
      coinsPerUtxoSize: ada(p.minUtxoDepositCoefficient),
      minFeeRefScriptCostPerByte: p.minFeeReferenceScripts?.base ?? 15,
    };
  },
  fetchCostModels: async () => {
    const p: any = await ogmios.fetchProtocolParameters();
    const cm = p.plutusCostModels ?? {};
    return [cm["plutus:v1"] ?? [], cm["plutus:v2"] ?? [], cm["plutus:v3"] ?? []];
  },
  submitTx: ogmios.submitTx.bind(ogmios),
  evaluateTx: ogmios.evaluateTx.bind(ogmios),
  get: async (path: string) => {
    if (path === "blocks/latest") return tip();
    if (path === "genesis") return { slot_length: 1, epoch_length: 600, network_magic: 42 };
    throw new Error("get " + path);
  },
};

const network = customNetwork({ name: "devnet", magic: 42, systemStart, slotLengthMs: 1000, epochLength: 600 });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitTx(txHash: string) {
  for (let i = 0; i < 120; i++) {
    try { const u = await provider.fetchUTxOs(txHash); if (u.length) return; } catch {}
    await wait(1000);
  }
  throw new Error("tx not indexed " + txHash);
}
async function signSubmit(built: any) { await built.sign(); await built.submit(); await waitTx(built.txHash); console.log("tx", built.txHash); return built.txHash; }

function fund(addresses: string[]) {
  const outs = addresses.flatMap((a) => [`--tx-out ${a}+500000000`, `--tx-out ${a}+500000000`, `--tx-out ${a}+10000000`]).join(" ");
  const utxos = execSync(`${CLI} latest query utxo --address addr_test1vzs0r2nae22szlq3ul3h8t4u7rz9dr850mqjh98caddm4zcypzjjt --testnet-magic 42 --socket-path ${C}/node/node.sock --output-json`).toString();
  const txin = Object.keys(JSON.parse(utxos))[0];
  execSync(`${CLI} latest transaction build --testnet-magic 42 --socket-path ${C}/node/node.sock --tx-in ${txin} ${outs} --change-address addr_test1vzs0r2nae22szlq3ul3h8t4u7rz9dr850mqjh98caddm4zcypzjjt --out-file /tmp/fund.tx`);
  execSync(`${CLI} latest transaction sign --tx-body-file /tmp/fund.tx --signing-key-file ${C}/utxo-keys/utxo1.skey --testnet-magic 42 --out-file /tmp/fund.signed`);
  execSync(`${CLI} latest transaction submit --tx-file /tmp/fund.signed --testnet-magic 42 --socket-path ${C}/node/node.sock`);
  console.log("funded", addresses.length);
}

async function makeWallet() {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, fetcher: provider, submitter: provider, key: { type: "mnemonic", words } });
  await wallet.init();
  return { wallet, address: await wallet.getChangeAddress(), words };
}

const organizer = await makeWallet();
const members = [await makeWallet(), await makeWallet(), await makeWallet()];
fund([organizer.address, ...members.map((m) => m.address)]);
for (const m of [organizer, ...members]) {
  for (let i = 0; i < 60; i++) { const u = await provider.fetchAddressUTxOs(m.address); if (u.length >= 3) break; await wait(1000); }
}
console.log("wallets funded");

const settingsInput = { provider, wallet: organizer.wallet, network };
const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
await signSubmit(launch.built);
const settings = new ProtocolSettings({ ...settingsInput, deployment: launch.deployment });
console.log("settings", settings.ref, await settings.read());

const contractFor = (wallet: MeshWallet) => new TandaContract({ provider, network, wallet, settings: settings.ref });
const org = contractFor(organizer.wallet);
const mc = members.map((m) => contractFor(m.wallet));

async function setPaused(paused: boolean) {
  const proposal = await settings.proposePaused(paused);
  await signSubmit(proposal.built);
  while ((await chainTime(provider)) < proposal.applyAfter) await wait(2000);
  await signSubmit(await settings.apply());
  console.log("paused=", paused, await settings.read());
}

const params = { members: members.map((m) => m.address), contribution: 10_000_000n, roundDurationMs: 120_000n };
await setPaused(true);
let refused = false;
try { await org.createCircle(params); } catch (e: any) { refused = true; console.log("create refused while paused:", String(e.message).slice(0, 120)); }
if (!refused) throw new Error("create should be refused while paused");
await setPaused(false);

const create = await org.createCircle(params);
await signSubmit(create.built);
let circleUtxo: any = await org.getCircleUtxo(create.built.txHash);
console.log("circle created", org.getCircleState(circleUtxo).phase, "scripts", org.getScripts(org.getCircleState(circleUtxo).seed));

for (let i = 0; i < 3; i++) {
  const joined = await mc[i].joinCircle(circleUtxo, i, await chainTime(provider));
  await signSubmit(joined);
  circleUtxo = await org.getCircleUtxo(joined.txHash);
}
let state = org.getCircleState(circleUtxo);
console.log("active", state.phase, state.round, state.collaterals.map(String));
if (state.phase !== "Active") throw new Error("not active");

async function contributeAll(indexes: number[]) {
  for (const i of indexes) {
    const built = await mc[i].contribute(circleUtxo, i);
    await signSubmit(built);
    circleUtxo = await org.getCircleUtxo(built.txHash);
  }
}

await contributeAll([0, 1, 2]);
const payout0 = await org.payout(circleUtxo, await chainTime(provider));
await signSubmit(payout0);
circleUtxo = await org.getCircleUtxo(payout0.txHash);
state = org.getCircleState(circleUtxo);
console.log("after round0 payout round=", state.round);

await contributeAll([0, 2]);
state = org.getCircleState(circleUtxo);
while ((await chainTime(provider)) < Number(state.roundDeadline) + 1000) await wait(3000);
const settle = await org.settleDefault(circleUtxo, await chainTime(provider));
await signSubmit(settle);
circleUtxo = await org.getCircleUtxo(settle.txHash);
state = org.getCircleState(circleUtxo);
console.log("after settle round=", state.round, "collaterals", state.collaterals.map(String));
if (state.collaterals[1] !== 20_000_000n) throw new Error("slash mismatch");

await contributeAll([0, 1, 2]);
const finalPayout = await org.payout(circleUtxo, await chainTime(provider));
await signSubmit(finalPayout);
const gone = await org.getCircleUtxo(finalPayout.txHash);
const listed = await org.listCircles();
console.log("closed, circleUtxo gone=", gone === undefined, "listCircles=", listed.length);
if (gone !== undefined || listed.length !== 0) throw new Error("circle not closed");
console.log("E2E OK");
process.exit(0);
