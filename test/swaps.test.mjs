import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { demo } from "../lib/demo.mjs";
import { toPico, toXmr } from "../lib/money.mjs";
import { handler } from "../lib/serve.mjs";
import { checkPassphrase, hashPassphrase, readSwaps, saveSwap, setStopped, writeConfig } from "../lib/store.mjs";
import { swapper } from "../lib/swaps.mjs";
import { assertLocal, walletClient } from "../lib/wallet.mjs";

let sent, conf, wallet, api, order;
beforeEach(() => {
  process.env.CRYPTO_TRAIN_AGENT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "cta-"));
  sent = [];
  conf = { network: "mainnet", wallet: { url: "http://127.0.0.1:18083" }, approval: "auto", allowReported: false, passphrase: hashPassphrase("correct horse"), payouts: { mine: { currency: "usdt", network: "tron", address: "TMINE" } }, limits: { perSwapXmr: "0.1", perDayXmr: "0.2", maxFeeXmr: "0.001", maxLossPercent: 2 } };
  writeConfig(conf);
  let n = 0;
  wallet = {
    network: async () => "mainnet", balance: async () => ({ unlocked_balance: 10 ** 12 }), newAddress: async () => "8REFUND",
    checkAddress: async () => ({ valid: true, nettype: "mainnet" }),
    prepare: async (address, amount) => ({ amount: Number(amount), fee: 3e7, tx_metadata: address, tx_hash: "h" }),
    relay: async (m) => { sent.push(m); }, sentTo: async () => undefined,
  };
  order = {};
  api = {
    compare: async () => ({ safestBest: "good", quotes: [{ provider: "good", name: "Good", toAmount: 20, min: 0.01, max: 5, canCreate: true, risk: { reportsLast30Days: 0 } }, { provider: "bad", name: "Bad", toAmount: 21, canCreate: true, risk: { reportsLast30Days: 1 } }] }),
    preview: async () => ({ approvalCode: "c" }),
    open: async (a) => ({ order: { id: `o${++n}` }, pay: { amount: a.fromAmount, currency: "xmr", address: `4DEP${n}`, ...order.pay }, receive: { expected: 20, address: a.address, ...order.receive }, notices: [] }),
    status: async () => ({ status: "finished" }),
  };
});
const make = () => swapper({ api, wallet });
const go = (amountXmr = "0.05", more = {}) => make().start({ amountXmr, payout: "mine", ...more });

test("amounts are exact", () => {
  assert.equal(toPico("0.1") + toPico("0.2"), toPico("0.3"));
  assert.equal(toXmr(toPico("0.000000000001")), "0.000000000001");
  assert.equal(toXmr(toPico("10")), "10");
  for (const bad of ["1e3", "-1", "", "0.0000000000001", "abc", "Infinity"]) assert.throws(() => toPico(bad));
});
test("opens, pays once, and never again", async () => {
  const s = await go();
  assert.equal(sent.length, 0);
  assert.equal((await make().pay(s.id)).state, "paid");
  await assert.rejects(make().pay(s.id), /not be paid again/);
  assert.deepEqual(sent, ["4DEP1"]);
});
test("the service's order id finds the swap, and still pays once", async () => {
  const s = await go();
  assert.notEqual(s.id, s.orderId);
  assert.equal((await make().status(s.orderId)).id, s.id);
  const r = await Promise.allSettled([make().pay(s.orderId), make().pay(s.id)]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  await assert.rejects(make().pay(s.orderId), /not be paid again/);
  assert.deepEqual(sent, ["4DEP1"]);
});
test("an order id that two swaps share pays neither", async () => {
  const a = await go("0.02"), b = await go("0.02");
  saveSwap({ ...readSwaps()[b.id], orderId: a.orderId });
  await assert.rejects(make().pay(a.orderId), /No swap with that id/);
  await assert.rejects(make().pay("constructor"), /No swap with that id/);
  assert.equal(sent.length, 0);
});
test("two payments at the same moment send one", async () => {
  const s = await go();
  const r = await Promise.allSettled([make().pay(s.id), make().pay(s.id), make().pay(s.id)]);
  assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(sent.length, 1);
});
test("an agent cannot pay when approval is the user's", async () => {
  writeConfig({ ...conf, approval: "ask" });
  const s = await go();
  await assert.rejects(make().pay(s.id), /approve/);
  const h = handler(make(), "0");
  const r = await h({ id: 1, method: "tools/call", params: { name: "pay_swap", arguments: { id: s.id, approved: true } } });
  assert.equal(r.result.isError, true);
  assert.equal(sent.length, 0);
  await make().pay(s.id, { approved: true });
  assert.equal(sent.length, 1);
});
test("limits hold", async () => {
  await assert.rejects(go("0.11"), /per swap/);
  for (let i = 0; i < 2; i++) await make().pay((await go("0.09")).id);
  await assert.rejects(go("0.03"), /24 hours/);
  assert.equal(sent.length, 2);
});
test("orders opened together cannot pass the daily limit", async () => {
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await go("0.09")).id);
  await Promise.allSettled(ids.map((i) => make().pay(i)));
  assert.equal(sent.length, 2);
});
test("a lost answer is never retried", async () => {
  wallet.relay = async (m) => { sent.push(m); throw new Error("timeout"); };
  const s = await go();
  await assert.rejects(make().pay(s.id), /may or may not/);
  await assert.rejects(make().pay(s.id), /not be paid again/);
  assert.equal(sent.length, 1);
  assert.equal((await make().status(s.id)).state, "unknown");
  wallet.sentTo = async () => ({ txid: "seen" });
  assert.equal((await make().status(s.id)).state, "paid");
});
test("a changed order is not saved or paid", async () => {
  for (const bad of [{ receive: { address: "TTHIEF" } }, { receive: { expected: 19 } }, { receive: { expected: undefined } }, { pay: { amount: 1 } }, { pay: { currency: "btc" } }, { pay: { memo: "x" } }]) {
    order = bad;
    await assert.rejects(go(), /will not be paid/);
  }
  assert.deepEqual(readSwaps(), {});
});
test("a deposit address on another network is refused", async () => {
  wallet.checkAddress = async () => ({ valid: true, nettype: "stagenet" });
  await assert.rejects(go(), /mainnet Monero address/);
});
test("only saved payouts, and only by name", async () => {
  for (const p of ["TTHIEF", "__proto__", "constructor", undefined]) await assert.rejects(go("0.05", { payout: p }), /Unknown payout/);
});
test("a service with a recent report is refused", async () => { await assert.rejects(go("0.05", { provider: "bad" }), /report/); });
test("a high network fee is refused", async () => {
  wallet.prepare = async (a, n) => ({ amount: Number(n), fee: 2e9, tx_metadata: a, tx_hash: "h" });
  const s = await go();
  await assert.rejects(make().pay(s.id), /network fee/);
  assert.equal(sent.length, 0);
});
test("an old order is not paid", async () => {
  const s = await go();
  saveSwap({ ...readSwaps()[s.id], openedAt: new Date(Date.now() - 16 * 60_000).toISOString() });
  await assert.rejects(make().pay(s.id), /15 minutes/);
});
test("stop blocks opening and paying", async () => {
  const s = await go();
  setStopped(true);
  await assert.rejects(make().pay(s.id, { approved: true }), /stopped/);
  await assert.rejects(go(), /stopped/);
});
test("a damaged record stops payments", async () => {
  const s = await go();
  fs.writeFileSync(path.join(process.env.CRYPTO_TRAIN_AGENT_HOME, "swaps.json"), "{");
  await assert.rejects(make().pay(s.id));
  assert.equal(sent.length, 0);
});
test("settings are private to the user", () => {
  if (process.platform === "win32") return;
  assert.equal(fs.statSync(path.join(process.env.CRYPTO_TRAIN_AGENT_HOME, "config.json")).mode & 0o777, 0o600);
});
test("the passphrase is checked", () => {
  assert.equal(checkPassphrase("correct horse", conf.passphrase), true);
  assert.equal(checkPassphrase("wrong", conf.passphrase), false);
});
test("the wallet must be local", () => {
  for (const u of ["http://example.com:18083", "https://127.0.0.1", "http://127.0.0.1.evil.com", "http://a:b@127.0.0.1"]) assert.throws(() => assertLocal(u));
});
test("logs in to the wallet with digest", async () => {
  const md5 = (s) => createHash("md5").update(s).digest("hex");
  let next = 0;
  const srv = http.createServer((q, r) => {
    // As monero-wallet-rpc does: a login is good only on the connection it was offered on.
    const nonce = (q.socket.nonce ??= `N${++next}`);
    const a = q.headers.authorization;
    const f = a && Object.fromEntries([...a.matchAll(/(\w+)="?([^",]+)"?/g)].map((m) => [m[1], m[2]]));
    const want = f && md5(`${md5("u:monero-rpc:p")}:${nonce}:${f.nc}:${f.cnonce}:auth:${md5("POST:/json_rpc")}`);
    if (!f || f.response !== want) { r.writeHead(401, { "WWW-Authenticate": [`Digest qop="auth",algorithm=MD5,realm="monero-rpc",nonce="${nonce}",stale=false`, `Digest qop="auth",algorithm=MD5-sess,realm="monero-rpc",nonce="${nonce}",stale=false`] }); return r.end(); }
    r.writeHead(200, { "Content-Type": "application/json" });
    r.end(JSON.stringify({ result: { unlocked_balance: 7 } }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  assert.equal((await walletClient({ url, user: "u", password: "p" }).balance()).unlocked_balance, 7);
  await assert.rejects(walletClient({ url, user: "u", password: "no" }).balance(), /refused the login/);
  srv.close();
});
test("the demo runs and leaves no trace", async () => {
  const log = console.log;
  const lines = [];
  console.log = (x) => lines.push(x);
  try { await demo({ pause: 0 }); } finally { console.log = log; }
  assert.equal(lines.filter((x) => x.startsWith("Refused") || x.includes("mRefused")).length, 4);
  assert.deepEqual(readSwaps(), {});
});

// Paying by hand (0.3.0)
const PAGE = "https://www.crypto-train.com/deposit/" + "a".repeat(32);
function handApi() {
  api.open = async (a) => ({ order: { id: "h1" }, pay: { amount: a.fromAmount, currency: a.fromCurrency, address: "bc1qdeposit", ...order.pay }, receive: { expected: 20, address: a.address }, payPage: PAGE, notices: [], ...order.top });
}
test("a BTC swap is opened for the user to pay, and this program never sends it", async () => {
  handApi();
  let opened;
  const open = api.open;
  api.open = async (a) => { opened = a; return open(a); };
  const s = await make().start({ amount: "0.02", fromCoin: "btc", fromNetwork: "btc", payout: "mine" });
  assert.equal(s.payPage, PAGE);
  assert.equal(s.send, "0.02 BTC (btc)");
  assert.match(s.next, /crypto-train-agent pay /);
  assert.equal(opened.fromCurrency, "btc");
  assert.equal(opened.refundAddress, undefined);
  await assert.rejects(make().pay(s.id), /paid by the user/);
  await assert.rejects(make().pay(s.id, { approved: true }), /paid by the user/);
  assert.equal(sent.length, 0);
  assert.equal((await make().status(s.id)).order.status, "finished");
});
test("a hand swap is not paid without our deposit page, or with a different payout or amount", async () => {
  handApi();
  const go2 = () => make().start({ amount: "0.02", fromCoin: "btc", fromNetwork: "btc", payout: "mine" });
  order.top = { payPage: "https://evil.example/deposit/" + "a".repeat(32) };
  await assert.rejects(go2(), /no deposit page/);
  order.top = { receive: { expected: 20, address: "TOTHER" } };
  await assert.rejects(go2(), /payout address/);
  order.top = {};
  order.pay = { amount: 0.03 };
  await assert.rejects(go2(), /amount asked for/);
  order.pay = { currency: "ltc" };
  await assert.rejects(go2(), /not in BTC/);
  assert.equal(Object.keys(readSwaps()).length, 0);
});
test("a saved payout of the same coin is used as the refund address", async () => {
  handApi();
  writeConfig({ ...conf, payouts: { ...conf.payouts, cold: { currency: "btc", network: "btc", address: "bc1qmine" } } });
  let opened;
  const open = api.open;
  api.open = async (a) => { opened = a; return open(a); };
  await make().start({ amount: "0.02", fromCoin: "btc", fromNetwork: "btc", payout: "mine" });
  assert.equal(opened.refundAddress, "bc1qmine");
});
test("without a wallet, XMR is paid by hand too; with test coins, nothing is", async () => {
  handApi();
  writeConfig({ ...conf, wallet: null });
  const s = await make().start({ amountXmr: "0.05", payout: "mine" });
  assert.equal(s.paidBy, "the user, from their own wallet");
  writeConfig({ ...conf, network: "stagenet" });
  await assert.rejects(make().start({ amount: "0.02", fromCoin: "btc", fromNetwork: "btc", payout: "mine" }), /real coins only/);
  for (const bad of ["1e3", "-1", "", "abc", "0"]) await assert.rejects(make().start({ amount: bad, fromCoin: "btc", fromNetwork: "btc", payout: "mine" }));
});
