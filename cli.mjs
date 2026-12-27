#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { liveApi, practiceApi } from "./lib/api.mjs";
import { demo } from "./lib/demo.mjs";
import { toPico, toXmr } from "./lib/money.mjs";
import { serve } from "./lib/serve.mjs";
import { checkPassphrase, hashPassphrase, home, isSetUp, readConfig, readSwaps, setStopped, writeConfig } from "./lib/store.mjs";
import { DEPOSIT_PAGE, findSwap, swapper, viewSwap } from "./lib/swaps.mjs";
import { assertLocal, walletClient } from "./lib/wallet.mjs";

const { version } = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));

const HELP = `crypto-train-agent ${version}

Lets your own AI agent swap Monero through Crypto Train, from a wallet on this
computer, inside limits you set. Your keys stay in your wallet. Swaps from other
coins are opened by the agent and paid by you, from a deposit page with a QR code.

  demo                                     watch an example, with no real money
  init                                     set up, with test coins or real Monero
  payout add NAME COIN NETWORK ADDRESS     save where swaps may pay out
  payout remove NAME
  limits                                   show limits and what was spent
  limits set KEY VALUE                     perSwapXmr, perDayXmr, maxFeeXmr, maxLossPercent
  pending                                  swaps waiting for your approval
  pay ID                                   open the deposit page of a swap you pay by hand
  approve ID                               look at one and pay it
  reject ID
  auto on | auto off                       let the agent pay inside the limits
  status ID
  stop | start                             block or allow all payments
  check                                    test the wallet connection
  serve                                    the agent's connection (your agent runs this)
`;

async function ask(q, { hidden = false } = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("This has to be done by a person in a terminal.");
  let mute = false;
  const out = new Writable({ write: (c, e, cb) => { if (!mute) process.stdout.write(c, e); cb(); } });
  const rl = createInterface({ input: process.stdin, output: out, terminal: true });
  const p = rl.question(q);
  mute = hidden;
  const a = await p;
  rl.close();
  if (hidden) process.stdout.write("\n");
  return a.trim();
}

/**
 * Text from Crypto Train or a swap service, made safe to print: control
 * characters could move the cursor and draw a different address over the real one.
 */
const safe = (v) => String(v ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, "?");

/** Asked before anything that widens what an agent may do. */
async function owner(conf) {
  if (!checkPassphrase(await ask("Passphrase: ", { hidden: true }), conf.passphrase)) throw new Error("Wrong passphrase. Nothing was changed or paid.");
}

const NO_WALLET = new Proxy({}, { get: () => async () => { throw new Error("No wallet is set up here, so swaps are paid by hand."); } });

function engine() {
  const c = readConfig();
  return swapper({ wallet: c.wallet ? walletClient(c.wallet) : NO_WALLET, api: c.network === "mainnet" ? liveApi() : practiceApi(c.practiceDeposit) });
}

/** The browser, with the address as one argument and no shell, and only for a deposit page of ours. */
function openPage(url) {
  if (!DEPOSIT_PAGE.test(url)) throw new Error("That is not a Crypto Train deposit page.");
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["explorer.exe", [url]] : ["xdg-open", [url]];
  const child = spawn(cmd, args, { stdio: "ignore", detached: true });
  child.on("error", () => console.log("Could not open a browser. Open the address above yourself."));
  child.unref();
}

const commands = {
  demo: () => demo(),

  async init() {
    if (isSetUp()) throw new Error(`Already set up in ${home()}.`);
    console.log("Use a separate wallet that holds only what you could afford to lose.\n");
    const handOnly = (await ask("Should this program pay from a Monero wallet on this computer? Answer no to pay every swap yourself, from a deposit page. [yes/no] ")).toLowerCase().startsWith("n");
    if (handOnly) {
      const pass = await ask("Choose a passphrase for saving payouts. Do not give it to your agent: ", { hidden: true });
      if (pass.length < 10) throw new Error("Use at least 10 characters.");
      if ((await ask("Again: ", { hidden: true })) !== pass) throw new Error("They did not match.");
      writeConfig({ network: "mainnet", wallet: null, approval: "ask", allowReported: false, passphrase: hashPassphrase(pass), payouts: {}, limits: { perSwapXmr: "0.1", perDayXmr: "0.2", maxFeeXmr: "0.001", maxLossPercent: 2 } });
      console.log("\nReady. Your agent opens swaps, and you pay each one yourself with: crypto-train-agent pay ID\nNext: crypto-train-agent payout add NAME COIN NETWORK ADDRESS");
      return;
    }
    const real = (await ask("Use test coins, or real Monero? [test/real] ")).toLowerCase() === "real";
    if (real && (await ask("Payments with real Monero cannot be undone. Type REAL to go on: ")) !== "REAL") throw new Error("Stopped. Nothing was set up.");
    const url = (await ask("Wallet address [http://127.0.0.1:18083]: ")) || "http://127.0.0.1:18083";
    assertLocal(url);
    const user = await ask("Wallet RPC user: ");
    const password = await ask("Wallet RPC password: ", { hidden: true });
    if (!user || !password || user.includes('"')) throw new Error("The wallet needs an RPC login (--rpc-login user:password).");
    const wallet = { url, user, password };
    const network = real ? "mainnet" : "stagenet";
    const found = await walletClient(wallet).network();
    if (found !== network) throw new Error(`That wallet is on ${found}, not ${network}.`);
    const practiceDeposit = real ? undefined : await ask("A second test-network address, to receive the practice payments: ");
    const pass = await ask("Choose a passphrase for approving payments. Do not give it to your agent: ", { hidden: true });
    if (pass.length < 10) throw new Error("Use at least 10 characters.");
    if ((await ask("Again: ", { hidden: true })) !== pass) throw new Error("They did not match.");
    writeConfig({ network, wallet, ...(practiceDeposit ? { practiceDeposit } : {}), approval: "ask", allowReported: false, passphrase: hashPassphrase(pass), payouts: {}, limits: { perSwapXmr: "0.1", perDayXmr: "0.2", maxFeeXmr: "0.001", maxLossPercent: 2 } });
    console.log(`\nReady on ${network}. Limits: 0.1 XMR per swap, 0.2 XMR in 24 hours, and you approve each payment.\nNext: crypto-train-agent payout add NAME COIN NETWORK ADDRESS`);
  },

  async payout(action, name, currency, network, address, memo) {
    const c = readConfig();
    if (action === "remove") {
      if (!Object.hasOwn(c.payouts, name)) throw new Error("No payout with that name.");
      delete c.payouts[name];
    } else {
      if (action !== "add" || !address || !/^[a-z0-9-]{1,30}$/.test(name)) throw new Error("Use: payout add NAME COIN NETWORK ADDRESS [MEMO]. The name is lower-case letters, digits and hyphens.");
      if (Object.hasOwn(c.payouts, name)) throw new Error("That name is taken. Remove it first.");
      const p = { currency: currency.toLowerCase(), network: network.toLowerCase(), address, ...(memo ? { memo } : {}) };
      if (c.network === "mainnet")
        await liveApi().preview({ provider: "baltex", fromCurrency: "xmr", fromNetwork: "xmr", toCurrency: p.currency, toNetwork: p.network, fromAmount: 1, address, ...(memo ? { extraId: memo } : {}) });
      console.log(`${name}: ${p.currency.toUpperCase()} on ${p.network}\n${address}\nCompare all of it with your wallet.`);
      await owner(c);
      c.payouts[name] = p;
    }
    writeConfig(c);
    console.log("Saved.");
  },

  async limits(action, key, value) {
    const c = readConfig();
    if (action === "set") {
      if (!Object.hasOwn(c.limits, key)) throw new Error(`Unknown limit. One of: ${Object.keys(c.limits).join(", ")}.`);
      if (key === "maxLossPercent") {
        const n = Number(value);
        if (!(n >= 0 && n <= 20)) throw new Error("A percentage from 0 to 20.");
        await owner(c);
        c.limits[key] = n;
      } else {
        const p = toPico(value);
        if (p > toPico(100)) throw new Error("100 XMR is the most this program allows.");
        await owner(c);
        c.limits[key] = toXmr(p);
      }
      writeConfig(c);
    }
    console.log(JSON.stringify(engine().limits(), null, 2));
  },

  async pending() {
    const rows = Object.values(readSwaps()).filter((s) => s.state === "opened");
    console.log(rows.length ? JSON.stringify(rows.map(viewSwap), null, 2) : "Nothing is waiting.");
  },

  async approve(id) {
    const c = readConfig();
    const s = findSwap(id);
    if (s.mode === "hand") throw new Error(`You pay this swap yourself. Run: crypto-train-agent pay ${s.id}`);
    const v = viewSwap(s);
    console.log(safe(`\nSend      ${v.send}${c.network === "mainnet" ? "" : " (test coins)"}\nReceive   ${v.receive}\nPaid to   ${v.payout}: ${v.payoutAddress}\nThrough   ${v.service}, order ${v.orderId}\n${v.notices.map((n) => `Note      ${n}`).join("\n")}\n\nA payment cannot be undone.`));
    await owner(c);
    const paid = await engine().pay(id, { approved: true });
    console.log(`Sent. Network fee ${paid.networkFee}. Follow it with: crypto-train-agent status ${id}`);
  },

  async pay(id, flag) {
    const s = findSwap(id);
    if (s.mode !== "hand") throw new Error(`This swap is paid from your wallet by this program. Use: crypto-train-agent approve ${s.id}`);
    if (s.state !== "opened") throw new Error(`This swap is "${s.state}".`);
    const v = viewSwap(s);
    console.log(safe(`\nSend      ${v.send}\nTo        ${s.deposit}${s.memo ? `\nMemo      ${s.memo}   (required: a payment without it can be lost)` : ""}\nReceive   ${v.receive}\nPaid to   ${v.payout}: ${v.payoutAddress}\nThrough   ${v.service}, order ${v.orderId}${v.notices.map((n) => `\nNote      ${n}`).join("")}\n\nDeposit page, with a QR code and the order's progress:\n${s.payPage}\n\nCheck that the page shows the same address and amount. A payment cannot be undone.`));
    if (flag !== "--no-open") openPage(s.payPage);
  },

  async reject(id) { await engine().reject(id); console.log("Rejected. Nothing was paid."); },

  async auto(on) {
    const c = readConfig();
    if (on !== "on" && on !== "off") throw new Error("Use: auto on, or auto off.");
    if (on === "on") {
      console.log(`Your agent will be able to send up to ${c.limits.perSwapXmr} XMR per swap and ${c.limits.perDayXmr} XMR in 24 hours without asking you.`);
      await owner(c);
    }
    c.approval = on === "on" ? "auto" : "ask";
    writeConfig(c);
    console.log(on === "on" ? "Automatic payments are on." : "You approve each payment.");
  },

  async status(id) { console.log(JSON.stringify(await engine().status(id), null, 2)); },
  async stop() { setStopped(true); console.log("Stopped. Nothing will be paid until you run: crypto-train-agent start"); },
  async start() { await owner(readConfig()); setStopped(false); console.log("Payments are allowed again."); },

  async check() {
    const c = readConfig();
    if (!c.wallet) {
      console.log("No wallet is set up here: every swap is paid by you, from its deposit page.");
      return;
    }
    const w = walletClient(c.wallet);
    const network = await w.network();
    if (network !== c.network) throw new Error(`The wallet is on ${network}, not ${c.network}.`);
    console.log(`Wallet found on ${network}. Available: ${toXmr((await w.balance()).unlocked_balance)} XMR.`);
  },

  async serve() { await serve(engine(), version); },
};

const [name, ...args] = process.argv.slice(2);
if (!Object.hasOwn(commands, name ?? "")) {
  console.log(HELP);
  process.exit(name && !/^(-h|--help|help)$/.test(name) ? 1 : 0);
}
try {
  await commands[name](...args);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
