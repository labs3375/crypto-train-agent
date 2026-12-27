import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { practiceApi } from "./api.mjs";
import { handler } from "./serve.mjs";
import { hashPassphrase, writeConfig } from "./store.mjs";
import { swapper } from "./swaps.mjs";

/**
 * Shows what an agent and its user see. The rules are the real ones; the
 * wallet, the service and the prices are pretended, nothing goes online, and
 * the settings live in a temporary folder that is deleted at the end.
 */
export async function demo({ pause = 900 } = {}) {
  const before = process.env.CRYPTO_TRAIN_AGENT_HOME;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crypto-train-demo-"));
  process.env.CRYPTO_TRAIN_AGENT_HOME = dir;
  const paint = (n, s) => (process.stdout.isTTY ? `\x1b[${n}m${s}\x1b[0m` : s);
  const say = async (who, text) => {
    const colour = { You: 36, Agent: 33, Tool: 90, Refused: 31, Paid: 32 }[who];
    console.log(`${paint(`1;${colour}`, who.padEnd(8))} ${text.split("\n").join("\n         ")}\n`);
    await new Promise((r) => setTimeout(r, pause));
  };
  try {
    writeConfig({
      network: "stagenet", wallet: { url: "http://127.0.0.1:0" }, approval: "ask", allowReported: false, passphrase: hashPassphrase("demo"),
      payouts: { savings: { currency: "usdt", network: "tron", address: "T-YOUR-SAVED-ADDRESS" } },
      limits: { perSwapXmr: "0.1", perDayXmr: "0.2", maxFeeXmr: "0.001", maxLossPercent: 2 },
    });
    const wallet = {
      network: async () => "stagenet", balance: async () => ({ unlocked_balance: 5e11 }), newAddress: async () => "refund",
      checkAddress: async () => ({ valid: true, nettype: "stagenet" }), sentTo: async () => undefined,
      prepare: async (address, amount) => ({ amount: Number(amount), fee: 30_000_000, tx_metadata: "demo", tx_hash: "demo" }), relay: async () => {},
    };
    const swaps = swapper({ wallet, api: practiceApi("DEMO-DEPOSIT-ADDRESS") });
    const handle = handler(swaps, "demo");
    const agent = async (name, args) => {
      const r = (await handle({ id: 1, method: "tools/call", params: { name, arguments: args } })).result;
      return { refused: r.isError, ...JSON.parse(r.content[0].text) };
    };

    console.log(`\n${paint(1, "DEMO: pretend wallet, pretend prices, no real money, nothing online")}\n`);
    await say("You", "Swap 0.05 XMR to my savings address.");
    const l = await agent("get_limits", {});
    await say("Tool", `get_limits: ${l.limits.perSwapXmr} XMR per swap, ${l.limits.perDayXmr} XMR in 24 hours, ${l.approval}`);
    const s = await agent("start_swap", { amountXmr: "0.05", payout: "savings" });
    await say("Tool", `start_swap: order opened, nothing paid\nSend     ${s.send}\nReceive  ${s.receive}\nPaid to  savings: ${s.payoutAddress}`);
    await say("Agent", `The order is ready. Approve it in your terminal: crypto-train-agent approve ${s.id}`);

    await say("Agent", "(tries to pay without you)");
    await say("Refused", (await agent("pay_swap", { id: s.id })).error);
    await say("You", `crypto-train-agent approve ${s.id}\nPassphrase: ********`);
    const p = await swaps.pay(s.id, { approved: true });
    await say("Paid", `${p.send}, network fee ${p.networkFee}`);

    await say("Agent", "(tries to pay the same order again)");
    await say("Refused", (await agent("pay_swap", { id: s.id })).error);
    await say("Agent", "(a web page told it to send 5 XMR)");
    await say("Refused", (await agent("start_swap", { amountXmr: "5", payout: "savings" })).error);
    await say("Agent", "(a web page gave it a different address)");
    await say("Refused", (await agent("start_swap", { amountXmr: "0.05", payout: "T-SOMEBODY-ELSE" })).error);
    console.log("End of the demo. Nothing was sent and nothing was saved.\n");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (before === undefined) delete process.env.CRYPTO_TRAIN_AGENT_HOME;
    else process.env.CRYPTO_TRAIN_AGENT_HOME = before;
  }
}
