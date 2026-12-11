import { BrowserWallet } from "@meshsdk/core";

import {
  expectedValue,
  MIN_BUFFER,
  toKeyHash,
} from "../../off-chain/src/contract.ts";

import { loadConfig, NETWORK_ID } from "./config.ts";
import {
  circleAddress,
  createProvider,
  explorerTxUrl,
  hasBundledBlueprint,
  listCircles,
  makeContract,
  providerLabel,
  signAndSubmit,
  type Circle,
  type TandaProvider,
} from "./tanda.ts";

import "./style.css";

// Tanda dApp — Cardano Preprod. Vanilla TypeScript on purpose: the whole
// UI is one page (status, circle list, create form), and every
// transaction is built by the shared MeshJS builders in
// ../off-chain/src/contract.ts, signed by the user's CIP-30 wallet.
// Missing configuration (provider key, Settings deployment, blueprint,
// wallet) renders as an explicit state, never a blank page.

const config = loadConfig();
const blueprintReady = hasBundledBlueprint();

let provider: TandaProvider | null = null;
let providerError: string | null = null;
try {
  provider = createProvider(config);
} catch (err) {
  providerError = err instanceof Error ? err.message : String(err);
}

type WalletState = {
  wallet: BrowserWallet;
  name: string;
  address: string;
  keyHash: string;
  lovelace: bigint;
};

let walletState: WalletState | null = null;
let circles: Circle[] = [];
let circlesLoaded = false;
let circlesError: string | null = null;
let busy = false;
let notice: { kind: "success" | "error"; html: string } | null = null;

const app = document.querySelector<HTMLDivElement>("#app")!;
app.innerHTML = `
  <div class="wrap">
    <header class="hero">
      <div>
        <h1>Tanda<span class="dot">.</span></h1>
        <p class="tagline">
          Rotating savings circles (ROSCA) on Cardano: everyone contributes
          each round, one member takes the pot, and collateral locked up
          front guarantees the pot is always paid in full — even if someone
          stops paying.
        </p>
      </div>
      <div class="wallet-box" id="wallet-box"></div>
    </header>

    <div class="pills" id="status-pills"></div>
    <div id="banners"></div>

    <section>
      <h2>Circles on Preprod</h2>
      <p class="sub">
        Live circles at the Tanda script address, read from the chain.
        Joining locks your collateral; contributing pays this round's share;
        payout is permissionless once everyone has contributed, and a
        missed round can be settled from collateral after the deadline.
      </p>
      <p><button id="refresh" type="button">Refresh circles</button></p>
      <div id="circles"></div>
    </section>

    <section>
      <h2>Create a circle</h2>
      <p class="sub">
        You organize it and lock the ${formatAda(MIN_BUFFER)} ADA buffer
        (returned when the circle closes or is cancelled). Members join by
        locking collateral of at least members × contribution — their
        worst-case default — and the circle activates when everyone is in.
        Payout order is the order you list members in.
      </p>
      <form class="create" id="create-form">
        <label>
          Members, in payout order
          <span class="hint">
            One Preprod address (addr_test1…) or payment key hash per line,
            at least 2, all different. Include yourself if you want a turn.
          </span>
          <textarea id="members" spellcheck="false"
            placeholder="addr_test1…&#10;addr_test1…&#10;addr_test1…"></textarea>
        </label>
        <p style="margin:0">
          <button type="button" id="add-me">Add my wallet address</button>
        </p>
        <div class="row">
          <label>
            Contribution per round (tADA)
            <input id="contribution" type="text" inputmode="decimal" value="5" />
          </label>
          <label>
            Round duration (hours)
            <input id="round-hours" type="text" inputmode="decimal" value="24" />
          </label>
          <label>
            Collateral per member (tADA, optional)
            <span class="hint">Defaults to members × contribution.</span>
            <input id="collateral" type="text" inputmode="decimal" placeholder="auto" />
          </label>
        </div>
        <p style="margin:0">
          <button type="submit" class="primary" id="create-submit">
            Create circle
          </button>
        </p>
      </form>
    </section>

    <footer>
      <p>
        Tanda runs on Cardano <strong>Preprod</strong> (test ADA only — get
        tADA from a Preprod faucet). Transactions are built with MeshJS and
        signed in your CIP-30 wallet (Lace, Eternl, Vespr…); this page never
        sees your keys. Create/Join respect the protocol pause flag;
        exits (payout, settle, cancel, refunds) are never paused.
      </p>
    </footer>
  </div>
`;

const walletBox = app.querySelector<HTMLDivElement>("#wallet-box")!;
const pillsEl = app.querySelector<HTMLDivElement>("#status-pills")!;
const bannersEl = app.querySelector<HTMLDivElement>("#banners")!;
const circlesEl = app.querySelector<HTMLDivElement>("#circles")!;

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
}

function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
}

/** Lovelace → ADA string, trailing zeros trimmed (exact, no floats). */
function formatAda(lovelace: bigint): string {
  const sign = lovelace < 0n ? "-" : "";
  const abs = lovelace < 0n ? -lovelace : lovelace;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac === "" ? `${sign}${whole}` : `${sign}${whole}.${frac}`;
}

/** Parse a decimal ADA amount into lovelace, exactly. Throws on bad input. */
function parseAda(value: string, label: string): bigint {
  const trimmed = value.trim();
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(trimmed);
  if (match === null) {
    throw new Error(`${label} must be a number with at most 6 decimals.`);
  }
  const lovelace =
    BigInt(match[1]!) * 1_000_000n +
    BigInt((match[2] ?? "").padEnd(6, "0") || "0");
  if (lovelace <= 0n) throw new Error(`${label} must be positive.`);
  return lovelace;
}

function pill(label: string, value: string, kind: "" | "ok" | "warn" | "bad"): string {
  return `<span class="pill ${kind}">${label} <strong>${escapeHtml(value)}</strong></span>`;
}

function renderStatus(): void {
  const pills: string[] = [pill("Network", "Cardano Preprod", "ok")];
  pills.push(
    pill(
      "Provider",
      providerError !== null ? "not configured" : providerLabel(config),
      providerError !== null ? "bad" : "ok",
    ),
  );
  pills.push(
    pill(
      "Validators",
      blueprintReady ? "blueprint bundled" : "blueprint missing",
      blueprintReady ? "ok" : "bad",
    ),
  );
  pills.push(
    pill(
      "Settings",
      config.settings !== null ? "deployment configured" : "not configured",
      config.settings !== null ? "ok" : "warn",
    ),
  );
  if (config.settings !== null && blueprintReady) {
    try {
      pills.push(pill("Circle address", shortHash(circleAddress(config.settings)), ""));
    } catch {
      // Derivation failure surfaces through the circles error instead.
    }
  }
  pills.push(
    pill(
      "Wallet",
      walletState !== null
        ? `${walletState.name} · ${formatAda(walletState.lovelace)} tADA`
        : "not connected",
      walletState !== null ? "ok" : "warn",
    ),
  );
  pillsEl.innerHTML = pills.join("");

  const banners: string[] = [];
  if (notice !== null) {
    banners.push(
      `<div class="banner ${notice.kind === "success" ? "success" : "error"}"><p>${notice.html}</p></div>`,
    );
  }
  if (!blueprintReady) {
    banners.push(`
      <div class="banner error">
        <p><strong>Validators not built yet.</strong> The Plutus blueprint
        (<code>blueprint/plutus.json</code>) was missing when this page was
        built, so no circle address can be derived and no transaction can
        be built.</p>
        <p>Run <code>just build</code> at the repo root, then restart with
        <code>just frontend</code>.</p>
      </div>`);
  }
  if (config.settings === null && blueprintReady) {
    banners.push(`
      <div class="banner">
        <p><strong>Settings deployment not configured.</strong> Circles are
        bound to one contracts-library Settings instance — the circle
        script address is derived from its NFT, and Create/Join read its
        pause flag — so until its reference is set, circles cannot be
        listed or created.</p>
        <p>Copy <code>frontend/.env.example</code> to <code>frontend/.env</code>
        and fill <code>VITE_SETTINGS_POLICY_ID</code> and
        <code>VITE_SETTINGS_ADDRESS</code> from the Preprod deployment table
        in the root README, then restart <code>just frontend</code>.</p>
      </div>`);
  }
  if (providerError !== null) {
    banners.push(`
      <div class="banner error">
        <p><strong>No chain provider.</strong> ${escapeHtml(providerError)}</p>
      </div>`);
  }
  if (config.problems.length > 0) {
    banners.push(`
      <div class="banner">
        <p><strong>Configuration check:</strong></p>
        <ul>${config.problems.map((p) => `<li>${escapeHtml(p)}</li>`).join("")}</ul>
      </div>`);
  }
  bannersEl.innerHTML = banners.join("");
}

function renderWallet(): void {
  if (walletState !== null) {
    walletBox.innerHTML = `
      <span class="pill ok">Connected <strong>${escapeHtml(walletState.name)}</strong></span>
      <span class="mono" title="${escapeHtml(walletState.address)}">${escapeHtml(shortHash(walletState.address))}</span>
      <span>${formatAda(walletState.lovelace)} tADA</span>
      <button type="button" data-action="disconnect">Disconnect</button>
    `;
    return;
  }
  let installed: { name: string }[] = [];
  try {
    installed = BrowserWallet.getInstalledWallets();
  } catch {
    installed = [];
  }
  if (installed.length === 0) {
    walletBox.innerHTML = `
      <span class="pill warn">No CIP-30 wallet detected</span>
      <span style="color:var(--muted);font-size:0.88rem;max-width:260px;text-align:right">
        Install Lace, Eternl or Vespr, switch it to Preprod, and reload.
        You can still browse circles without a wallet.
      </span>
    `;
    return;
  }
  walletBox.innerHTML = `
    <span style="color:var(--muted);font-size:0.88rem">Connect a Preprod wallet to transact</span>
    ${installed
      .map(
        (w) =>
          `<button type="button" class="primary" data-action="connect" data-wallet="${escapeHtml(w.name)}" ${busy ? "disabled" : ""}>
             Connect ${escapeHtml(w.name)}
           </button>`,
      )
      .join("")}
  `;
}

function myIndex(circle: Circle): number {
  if (walletState === null) return -1;
  return circle.datum.members.indexOf(walletState.keyHash);
}

function circleCard(circle: Circle, index: number): string {
  const d = circle.datum;
  const n = d.members.length;
  const pot = BigInt(n) * d.contribution;
  const mine = myIndex(circle);
  const allContributed = d.contributed.every(Boolean);
  const deadlinePassed =
    d.phase === "Active" && Date.now() > Number(d.roundDeadline);
  const canTransact =
    walletState !== null && config.settings !== null && blueprintReady && !busy;

  const memberRows = d.members
    .map((member, i) => {
      const badges: string[] = [];
      if (i === mine) badges.push(`<span class="badge you">you</span>`);
      if (member === d.organizer) badges.push(`<span class="badge">organizer</span>`);
      if (d.phase === "Active" && i === d.round) {
        badges.push(`<span class="badge">receives pot</span>`);
      }
      const roundState =
        d.phase !== "Active"
          ? "—"
          : d.contributed[i]
            ? `<span class="badge paid">contributed</span>`
            : `<span class="badge">pending</span>`;
      return `
        <tr>
          <td>${i + 1}</td>
          <td class="mono" title="${escapeHtml(member)}">${escapeHtml(shortHash(member))} ${badges.join(" ")}</td>
          <td>${d.collaterals[i]! > 0n ? `${formatAda(d.collaterals[i]!)} tADA` : "not joined"}</td>
          <td>${roundState}</td>
        </tr>`;
    })
    .join("");

  const actions: string[] = [];
  const btn = (
    action: string,
    label: string,
    enabled: boolean,
    title: string,
    primary = false,
  ) =>
    `<button type="button" data-action="${action}" data-circle="${index}"
       ${enabled ? "" : "disabled"} title="${escapeHtml(title)}"
       class="${primary ? "primary" : ""}">${label}</button>`;

  if (d.phase === "Filling") {
    const joined = mine >= 0 && d.collaterals[mine]! > 0n;
    actions.push(
      btn(
        "join",
        joined ? "Joined" : `Join · lock ${formatAda(d.collateralRequired)} tADA`,
        canTransact && mine >= 0 && !joined,
        walletState === null
          ? "Connect your wallet first"
          : mine < 0
            ? "Your wallet is not a member of this circle"
            : joined
              ? "You already locked your collateral"
              : "Sign with your wallet to lock collateral",
        true,
      ),
    );
    if (
      walletState !== null &&
      (walletState.keyHash === d.organizer || joined)
    ) {
      actions.push(
        btn(
          "cancel",
          "Cancel circle",
          canTransact,
          "Refunds collateral and buffer, burns the thread NFT",
        ),
      );
    }
  }
  if (d.phase === "Active") {
    const contributed = mine >= 0 && d.contributed[mine]!;
    actions.push(
      btn(
        "contribute",
        contributed
          ? "Contributed this round"
          : `Contribute ${formatAda(d.contribution)} tADA`,
        canTransact && mine >= 0 && !contributed,
        walletState === null
          ? "Connect your wallet first"
          : mine < 0
            ? "Your wallet is not a member of this circle"
            : contributed
              ? "Already contributed this round"
              : "Sign with your wallet to contribute",
        true,
      ),
    );
    actions.push(
      btn(
        "payout",
        `Payout ${formatAda(pot)} tADA to member ${d.round + 1}`,
        canTransact && allContributed,
        allContributed
          ? "Permissionless: anyone can trigger the payout"
          : "Waiting for every member to contribute (or settle after the deadline)",
      ),
    );
    if (!allContributed) {
      actions.push(
        btn(
          "settle",
          "Settle default",
          canTransact && deadlinePassed,
          deadlinePassed
            ? "Slash missing contributions from collateral and pay the pot in full"
            : "Available after the round deadline if someone has not contributed",
        ),
      );
    }
  }

  const deadline =
    d.phase === "Active" && d.roundDeadline > 0n
      ? new Date(Number(d.roundDeadline)).toLocaleString()
      : "—";

  return `
    <article class="card">
      <h3>
        <span>Circle <span class="mono" title="Thread NFT ${escapeHtml(d.threadPolicy + d.threadName)}">${escapeHtml(shortHash(d.threadPolicy))}</span></span>
        <span class="phase ${d.phase}">${d.phase}</span>
      </h3>
      <dl class="stats">
        <div><dt>Members</dt><dd>${n}</dd></div>
        <div><dt>Round</dt><dd>${d.phase === "Filling" ? "not started" : `${d.round + 1} of ${n}`}</dd></div>
        <div><dt>Contribution</dt><dd>${formatAda(d.contribution)} tADA</dd></div>
        <div><dt>Pot per round</dt><dd>${formatAda(pot)} tADA</dd></div>
        <div><dt>Collateral each</dt><dd>${formatAda(d.collateralRequired)} tADA</dd></div>
        <div><dt>Locked in circle</dt><dd>${formatAda(expectedValue(d))} tADA</dd></div>
        <div><dt>Round deadline</dt><dd>${escapeHtml(deadline)}</dd></div>
        <div><dt>UTxO</dt><dd class="mono" title="${escapeHtml(circle.utxo.input.txHash)}#${circle.utxo.input.outputIndex}">${escapeHtml(shortHash(circle.utxo.input.txHash))}#${circle.utxo.input.outputIndex}</dd></div>
      </dl>
      <table class="members">
        <thead><tr><th>#</th><th>Member</th><th>Collateral</th><th>This round</th></tr></thead>
        <tbody>${memberRows}</tbody>
      </table>
      <div class="actions">${actions.join("")}</div>
    </article>
  `;
}

function renderCircles(): void {
  if (!blueprintReady || config.settings === null || provider === null) {
    circlesEl.innerHTML = `
      <div class="empty">
        Circles cannot be listed yet — see the status above for what is missing.
      </div>`;
    return;
  }
  if (circlesError !== null) {
    circlesEl.innerHTML = `
      <div class="banner error">
        <p><strong>Could not read circles from Preprod.</strong></p>
        <p>${escapeHtml(circlesError)}</p>
        <p>Check the provider key in <code>frontend/.env</code> (or switch to
        Koios with <code>VITE_PROVIDER=koios</code>) and refresh.</p>
      </div>`;
    return;
  }
  if (!circlesLoaded) {
    circlesEl.innerHTML = `<div class="empty">Reading circles from Preprod…</div>`;
    return;
  }
  if (circles.length === 0) {
    circlesEl.innerHTML = `
      <div class="empty">
        No live circles at the script address yet. Create the first one below.
      </div>`;
    return;
  }
  circlesEl.innerHTML = `<div class="grid">${circles.map(circleCard).join("")}</div>`;
}

function render(): void {
  renderStatus();
  renderWallet();
  renderCircles();
  const createSubmit = app.querySelector<HTMLButtonElement>("#create-submit")!;
  const ready =
    walletState !== null && config.settings !== null && blueprintReady && !busy;
  createSubmit.disabled = !ready;
  createSubmit.title =
    walletState === null
      ? "Connect your wallet first"
      : config.settings === null
        ? "Configure the Settings deployment in frontend/.env first"
        : !blueprintReady
          ? "Run `just build` at the repo root first"
          : "Sign with your wallet to create the circle";
  app.querySelector<HTMLButtonElement>("#refresh")!.disabled = busy;
}

async function refreshCircles(): Promise<void> {
  if (!blueprintReady || config.settings === null || provider === null) {
    render();
    return;
  }
  try {
    circles = await listCircles(provider, config.settings);
    circlesLoaded = true;
    circlesError = null;
  } catch (err) {
    circlesError = err instanceof Error ? err.message : String(err);
  }
  render();
}

async function refreshWalletBalance(): Promise<void> {
  if (walletState === null) return;
  try {
    const assets = await walletState.wallet.getBalance();
    const lovelace = assets.find((a) => a.unit === "lovelace");
    walletState.lovelace = BigInt(lovelace?.quantity ?? "0");
  } catch {
    // Balance display is best-effort; transactions still work.
  }
}

function setNotice(kind: "success" | "error", html: string): void {
  notice = { kind, html };
  render();
}

function txNotice(label: string, txHash: string): void {
  setNotice(
    "success",
    `${escapeHtml(label)} submitted: <a href="${explorerTxUrl(txHash)}" target="_blank" rel="noreferrer" class="mono">${escapeHtml(shortHash(txHash))}</a>. ` +
      "It may take ~20 seconds to appear; the list refreshes automatically.",
  );
  window.setTimeout(() => {
    void refreshWalletBalance().then(refreshCircles);
  }, 12_000);
}

async function run(label: string, fn: () => Promise<string>): Promise<void> {
  if (busy) return;
  busy = true;
  notice = null;
  render();
  try {
    const txHash = await fn();
    busy = false;
    txNotice(label, txHash);
  } catch (err) {
    busy = false;
    setNotice(
      "error",
      `${escapeHtml(label)} failed: ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

function requireContract() {
  if (provider === null) throw new Error(providerError ?? "No chain provider.");
  if (config.settings === null) {
    throw new Error("Settings deployment is not configured (frontend/.env).");
  }
  if (walletState === null) throw new Error("Connect your wallet first.");
  return makeContract(provider, walletState.wallet, config.settings);
}

async function connectWallet(name: string): Promise<void> {
  if (busy) return;
  busy = true;
  notice = null;
  render();
  try {
    const wallet = await BrowserWallet.enable(name);
    const networkId = await wallet.getNetworkId();
    if (networkId !== NETWORK_ID) {
      throw new Error(
        `Your wallet is on network id ${networkId} (mainnet). ` +
          "Switch it to Preprod / testnet and connect again.",
      );
    }
    const address = await wallet.getChangeAddress();
    walletState = {
      wallet,
      name,
      address,
      keyHash: toKeyHash(address),
      lovelace: 0n,
    };
    await refreshWalletBalance();
    busy = false;
    setNotice(
      "success",
      `Connected ${escapeHtml(name)} on Preprod: <span class="mono">${escapeHtml(shortHash(address))}</span>`,
    );
  } catch (err) {
    busy = false;
    walletState = null;
    setNotice(
      "error",
      `Could not connect ${escapeHtml(name)}: ${escapeHtml(err instanceof Error ? err.message : String(err))}`,
    );
  }
}

app.addEventListener("click", (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (target === null) return;
  const action = target.dataset.action!;
  const circleIndex = Number(target.dataset.circle ?? "-1");
  const circle = circles[circleIndex];

  switch (action) {
    case "connect":
      void connectWallet(target.dataset.wallet!);
      break;
    case "disconnect":
      walletState = null;
      setNotice("success", "Wallet disconnected.");
      break;
    case "join":
      if (circle) {
        void run("Join", async () =>
          signAndSubmit(
            await requireContract().joinCircle(circle.utxo, myIndex(circle)),
          ),
        );
      }
      break;
    case "contribute":
      if (circle) {
        void run("Contribute", async () =>
          signAndSubmit(
            await requireContract().contribute(circle.utxo, myIndex(circle)),
          ),
        );
      }
      break;
    case "payout":
      if (circle) {
        void run("Payout", async () =>
          signAndSubmit(await requireContract().payout(circle.utxo)),
        );
      }
      break;
    case "settle":
      if (circle) {
        void run("Settle default", async () =>
          signAndSubmit(await requireContract().settleDefault(circle.utxo)),
        );
      }
      break;
    case "cancel":
      if (circle) {
        void run("Cancel circle", async () =>
          signAndSubmit(await requireContract().cancelCircle(circle.utxo)),
        );
      }
      break;
  }
});

app.querySelector<HTMLButtonElement>("#refresh")!.addEventListener("click", () => {
  void refreshCircles();
});

app.querySelector<HTMLButtonElement>("#add-me")!.addEventListener("click", () => {
  const textarea = app.querySelector<HTMLTextAreaElement>("#members")!;
  if (walletState === null) {
    setNotice("error", "Connect your wallet first, then add your address.");
    return;
  }
  const lines = textarea.value.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.includes(walletState.address)) lines.push(walletState.address);
  textarea.value = lines.join("\n");
});

app
  .querySelector<HTMLFormElement>("#create-form")!
  .addEventListener("submit", (event) => {
    event.preventDefault();
    const membersRaw = app.querySelector<HTMLTextAreaElement>("#members")!.value;
    const members = membersRaw
      .split(/[\n,]+/)
      .map((m) => m.trim())
      .filter(Boolean);
    const contributionRaw =
      app.querySelector<HTMLInputElement>("#contribution")!.value;
    const roundHoursRaw =
      app.querySelector<HTMLInputElement>("#round-hours")!.value;
    const collateralRaw =
      app.querySelector<HTMLInputElement>("#collateral")!.value;

    void run("Create circle", async () => {
      if (members.length < 2) {
        throw new Error("List at least 2 members, one address per line.");
      }
      const contribution = parseAda(contributionRaw, "Contribution");
      const roundHours = Number(roundHoursRaw);
      if (!Number.isFinite(roundHours) || roundHours <= 0) {
        throw new Error("Round duration must be a positive number of hours.");
      }
      const collateralRequired =
        collateralRaw.trim() === ""
          ? undefined
          : parseAda(collateralRaw, "Collateral");
      const { built } = await requireContract().createCircle({
        members,
        contribution,
        collateralRequired,
        roundDurationMs: BigInt(Math.round(roundHours * 3_600_000)),
      });
      return signAndSubmit(built);
    });
  });

render();
void refreshCircles();
