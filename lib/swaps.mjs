import { randomBytes } from "node:crypto";
import { toPico, toXmr } from "./money.mjs";
import { isStopped, locked, readConfig, readSwaps, saveSwap } from "./store.mjs";

/**
 * The rules, kept here in code where a model cannot argue with them.
 *
 * An agent can name an amount, a provider and one of the payouts the user
 * saved. It cannot give an address, raise a limit or approve a payment.
 *
 * A deposit is paid at most once. The swap is marked "paying" on disk before
 * the wallet is asked to send, and nothing that has been marked is ever sent
 * again: if the answer is lost, the wallet is asked what it did.
 */
const PAY_WITHIN_MS = 15 * 60_000;
const DAY = 86_400_000;
const SPENT = new Set(["paying", "paid", "unknown"]);

export function spentToday(swaps, now = Date.now()) {
  return Object.values(swaps)
    .filter((s) => SPENT.has(s.state) && now - Date.parse(s.payingAt) < DAY)
    .reduce((n, s) => n + BigInt(s.amount) + BigInt(s.fee ?? 0), 0n);
}

export function checkAmount(conf, amount) {
  if (amount <= 0n) throw new Error("The amount must be more than zero.");
  if (amount > toPico(conf.limits.perSwapXmr)) throw new Error(`Over the limit of ${conf.limits.perSwapXmr} XMR per swap that the user set.`);
  if (spentToday(readSwaps()) + amount > toPico(conf.limits.perDayXmr)) throw new Error(`This would pass the limit of ${conf.limits.perDayXmr} XMR in 24 hours that the user set.`);
}

const view = (s) => ({
  id: s.id, state: s.state, service: s.provider, orderId: s.orderId,
  ...(s.mode === "hand" ? { paidBy: "the user, from their own wallet" } : {}),
  send: s.mode === "hand" ? `${s.amount} ${s.from.currency.toUpperCase()} (${s.from.network})` : `${toXmr(s.amount)} XMR`,
  ...(s.memo ? { depositMemo: s.memo } : {}), ...(s.payPage ? { payPage: s.payPage } : {}), receive: `about ${s.expected} ${s.to.currency.toUpperCase()} (${s.to.network})`,
  payout: s.payout, payoutAddress: s.to.address, depositAddress: s.deposit,
  ...(s.fee ? { networkFee: `${toXmr(s.fee)} XMR` } : {}), ...(s.txid ? { txid: s.txid } : {}),
  openedAt: s.openedAt, notices: s.notices,
});
export const viewSwap = view;

/** By this tool's own id, or by the service's order id when only one swap has it: some agents mix the two up. */
export function findSwap(id) {
  const swaps = readSwaps();
  const key = String(id);
  if (Object.hasOwn(swaps, key)) return swaps[key];
  const same = Object.values(swaps).filter((s) => s.orderId === key);
  if (same.length === 1) return same[0];
  throw new Error("No swap with that id on this computer. Use the id that start_swap returned. Do not ask the user to send coins to an address you type.");
}

/**
 * Paying by hand (0.3.0): a swap from any coin, which the user pays from their own
 * wallet on Crypto Train's deposit page. This program sends nothing for it, so the
 * XMR limits do not apply; the user's own payment is the approval.
 */
export const DEPOSIT_PAGE = /^https:\/\/www\.crypto-train\.com\/deposit\/[A-Za-z0-9_-]{32}$/;
const COIN = /^[a-z0-9]{1,12}$/;
const NET = /^[a-z0-9-]{1,24}$/;

export function handAmount(text) {
  const t = String(text ?? "").trim();
  if (!/^\d{1,12}(\.\d{1,18})?$/.test(t) || !(Number(t) > 0)) throw new Error("The amount must be a decimal number above zero, e.g. 0.01");
  return t;
}

/** Whether a swap is paid by hand: any coin but XMR, or XMR when no wallet is set up here. */
function byHand(conf, fromCoin) {
  const coin = String(fromCoin ?? "xmr").toLowerCase();
  return coin !== "xmr" || !conf.wallet;
}

export function swapper({ api, wallet }) {
  const find = findSwap;

  function payoutOf(conf, name) {
    const p = Object.hasOwn(conf.payouts, String(name)) ? conf.payouts[name] : null;
    if (!p) throw new Error(`Unknown payout "${String(name).slice(0, 40)}". The user saved: ${Object.keys(conf.payouts).join(", ") || "none yet"}. Only the user can add one.`);
    return p;
  }

  return {
    limits() {
      const c = readConfig();
      return {
        network: c.network, approval: c.approval === "auto" ? "automatic inside the limits" : "the user approves each payment",
        limits: c.limits, spentIn24Hours: `${toXmr(spentToday(readSwaps()))} XMR`, stopped: isStopped(),
        payouts: Object.fromEntries(Object.entries(c.payouts).map(([k, p]) => [k, `${p.currency.toUpperCase()} on ${p.network}`])),
        wallet: c.wallet ? "a Monero wallet on this computer" : "none: every swap is paid by the user",
        byHand: c.network === "mainnet"
          ? "Swaps from any other coin, or from XMR without a wallet, are paid by the user from their own wallet on a deposit page. The limits above are for payments this program sends."
          : "Not available with test coins.",
      };
    },

    async compare({ amountXmr, amount, fromCoin, fromNetwork, payout }) {
      const c = readConfig();
      const p = payoutOf(c, payout);
      if (byHand(c, fromCoin)) {
        const from = source(fromCoin, fromNetwork);
        return api.compare({ fromCurrency: from.currency, fromNetwork: from.network, toCurrency: p.currency, toNetwork: p.network, fromAmount: Number(handAmount(amount ?? amountXmr)) });
      }
      return api.compare({ fromCurrency: "xmr", fromNetwork: "xmr", toCurrency: p.currency, toNetwork: p.network, fromAmount: Number(toXmr(toPico(amountXmr ?? amount))) });
    },

    start: (args) => (byHand(readConfig(), args.fromCoin) ? startByHand(args) : startFromWallet(args)),

    pay: (id, opts) => payFromWallet(id, opts),
    status,
    reject,
  };

  function source(fromCoin, fromNetwork) {
    const currency = String(fromCoin ?? "xmr").toLowerCase();
    const network = String(fromNetwork ?? (currency === "xmr" ? "xmr" : "")).toLowerCase();
    if (!COIN.test(currency) || !NET.test(network)) throw new Error("Give the coin to send and its network, e.g. fromCoin btc, fromNetwork btc.");
    return { currency, network };
  }

  async function pick(c, pair, provider) {
    const board = await api.compare(pair);
    const id = provider ? String(provider).toLowerCase() : board.safestBest;
    const quote = board.quotes.find((q) => q.provider === id);
    if (!quote) throw new Error(id ? `${id} gave no price for this swap.` : "No service without a recent report gave a price.");
    if (!quote.canCreate) throw new Error(`${quote.name} cannot take an order here.`);
    if (quote.risk.reportsLast30Days > 0 && !c.allowReported) throw new Error(`${quote.name} has a report of held funds or an ID demand in the last 30 days. The user's settings do not allow it.`);
    if ((quote.min && pair.fromAmount < quote.min) || (quote.max && pair.fromAmount > quote.max)) throw new Error(`${quote.name} takes ${quote.min} to ${quote.max} ${pair.fromCurrency.toUpperCase()}.`);
    return { id, quote };
  }

  function startByHand({ amountXmr, amount, fromCoin, fromNetwork, payout, provider }) {
    return locked(async () => {
      const c = readConfig();
      if (isStopped()) throw new Error("The user has stopped payments. Only they can start them again.");
      if (c.network !== "mainnet") throw new Error("Paying by hand works with real coins only. This is set up with test coins.");
      const p = payoutOf(c, payout);
      const from = source(fromCoin, fromNetwork);
      const text = handAmount(amount ?? amountXmr);
      const pair = { fromCurrency: from.currency, fromNetwork: from.network, toCurrency: p.currency, toNetwork: p.network, fromAmount: Number(text) };
      const { id, quote } = await pick(c, pair, provider);
      // A refund goes back to a saved payout of the same coin, when there is one.
      const refund = Object.values(c.payouts).find((x) => x.currency === from.currency && x.network === from.network && !x.memo);
      const terms = { ...pair, provider: id, address: p.address, ...(refund ? { refundAddress: refund.address } : {}), ...(p.memo ? { extraId: p.memo } : {}), quotedToAmount: quote.toAmount };
      const preview = await api.preview(terms);
      const o = await api.open({ ...terms, approvalCode: preview.approvalCode });

      const problems = [];
      if (o.receive?.address !== p.address) problems.push("the payout address is not the one you saved");
      if (String(o.pay?.currency ?? "").toLowerCase() !== from.currency) problems.push(`the deposit is not in ${from.currency.toUpperCase()}`);
      const asked = Number(text), got = Number(o.pay?.amount);
      if (!(Math.abs(got - asked) <= asked * 1e-8)) problems.push("the deposit is not the amount asked for");
      const expected = Number(o.receive?.expected);
      if (!(expected >= quote.toAmount * (1 - c.limits.maxLossPercent / 100))) problems.push(`it pays more than ${c.limits.maxLossPercent}% less than the quote`);
      if (!o.pay?.address) problems.push("no deposit address came back");
      if (!DEPOSIT_PAGE.test(String(o.payPage ?? ""))) problems.push("Crypto Train gave no deposit page for it");
      if (problems.length) throw new Error(`The order was opened but should not be paid: ${problems.join("; ")}. An unpaid order expires and costs nothing.`);

      const swap = {
        id: randomBytes(4).toString("hex"), state: "opened", mode: "hand", openedAt: new Date().toISOString(),
        provider: id, orderId: String(o.order.id), token: o.order.token, amount: text, from,
        payout, to: { currency: p.currency, network: p.network, address: p.address }, expected, deposit: o.pay.address,
        ...(o.pay.memo ? { memo: o.pay.memo } : {}), payPage: o.payPage, notices: o.notices ?? [],
      };
      saveSwap(swap);
      return {
        ...view(swap),
        next: `The user pays this from their own wallet. Ask them to run this in their own terminal: crypto-train-agent pay ${swap.id}. It shows the terms and opens the deposit page on crypto-train.com, with the QR code. Do not ask them to send coins to an address you type.`,
      };
    });
  }

  function startFromWallet({ amountXmr, amount: amountText, payout, provider }) {
    return locked(async () => {
        const c = readConfig();
        if (isStopped()) throw new Error("The user has stopped payments. Only they can start them again.");
        const p = payoutOf(c, payout);
        const amount = toPico(amountXmr ?? amountText);
        checkAmount(c, amount);
        if ((await wallet.network()) !== c.network) throw new Error(`The wallet is not a ${c.network} wallet.`);
        if (BigInt((await wallet.balance()).unlocked_balance) < amount) throw new Error("The wallet does not have that much available to spend.");

        const pair = { fromCurrency: "xmr", fromNetwork: "xmr", toCurrency: p.currency, toNetwork: p.network, fromAmount: Number(toXmr(amount)) };
        const board = await api.compare(pair);
        const id = provider ? String(provider).toLowerCase() : board.safestBest;
        const quote = board.quotes.find((q) => q.provider === id);
        if (!quote) throw new Error(id ? `${id} gave no price for this swap.` : "No service without a recent report gave a price.");
        if (!quote.canCreate) throw new Error(`${quote.name} cannot take an order here.`);
        if (quote.risk.reportsLast30Days > 0 && !c.allowReported) throw new Error(`${quote.name} has a report of held funds or an ID demand in the last 30 days. The user's settings do not allow it.`);
        if ((quote.min && pair.fromAmount < quote.min) || (quote.max && pair.fromAmount > quote.max)) throw new Error(`${quote.name} takes ${quote.min} to ${quote.max} XMR.`);

        const terms = { ...pair, provider: id, address: p.address, refundAddress: await wallet.newAddress(`Refund ${new Date().toISOString().slice(0, 10)}`), ...(p.memo ? { extraId: p.memo } : {}), quotedToAmount: quote.toAmount };
        const preview = await api.preview(terms);
        const o = await api.open({ ...terms, approvalCode: preview.approvalCode });

        // What came back must be what was asked for, or it is not paid.
        const problems = [];
        if (o.receive?.address !== p.address) problems.push("the payout address is not the one you saved");
        if (o.pay?.currency !== "xmr" || o.pay?.memo) problems.push("the deposit is not a plain XMR payment");
        if (!o.pay || toPico(o.pay.amount) !== amount) problems.push("the deposit is not the amount asked for");
        const expected = Number(o.receive?.expected);
        if (!(expected >= quote.toAmount * (1 - c.limits.maxLossPercent / 100))) problems.push(`it pays more than ${c.limits.maxLossPercent}% less than the quote`);
        const a = o.pay?.address ? await wallet.checkAddress(o.pay.address) : null;
        if (!a?.valid || a.nettype !== c.network) problems.push(`the deposit address is not a ${c.network} Monero address`);
        if (Object.values(readSwaps()).some((s) => s.deposit === o.pay?.address) && c.network === "mainnet") problems.push("the deposit address was used before");
        if (problems.length) throw new Error(`The order was opened but will not be paid: ${problems.join("; ")}. An unpaid order expires and costs nothing.`);

        const swap = {
          id: randomBytes(4).toString("hex"), state: "opened", openedAt: new Date().toISOString(),
          provider: id, orderId: String(o.order.id), token: o.order.token, amount: amount.toString(),
          payout, to: { currency: p.currency, network: p.network, address: p.address }, expected, deposit: o.pay.address, notices: o.notices ?? [],
        };
        saveSwap(swap);
        return {
          ...view(swap),
          next: c.approval === "auto"
            ? "Inside the user's limits. Call pay_swap to pay it, within 15 minutes."
            : `Show the user these terms. To pay, they run this in their own terminal, within 15 minutes: crypto-train-agent approve ${swap.id}. Do not run it for them.`,
        };
    });
  }

  /** `approved` is true only from the terminal command, after the passphrase. */
  function payFromWallet(id, { approved = false } = {}) {
    return locked(async () => {
        const c = readConfig();
        const s = find(id);
        if (s.mode === "hand") throw new Error(`This swap is paid by the user from their own wallet, not by this program. They run: crypto-train-agent pay ${s.id}`);
        if (isStopped()) throw new Error("The user has stopped payments. Only they can start them again.");
        if (s.state !== "opened") throw new Error(`This swap is "${s.state}" and will not be paid again.`);
        if (!approved && c.approval !== "auto") throw new Error(`The user has to approve this payment in their own terminal: crypto-train-agent approve ${s.id}`);
        if (Date.now() - Date.parse(s.openedAt) > PAY_WITHIN_MS) {
          saveSwap({ ...s, state: "expired" });
          throw new Error("This order is more than 15 minutes old, so its price may be gone. Nothing was paid. Start a new swap.");
        }
        const amount = BigInt(s.amount);
        checkAmount(c, amount);
        if ((await wallet.network()) !== c.network) throw new Error(`The wallet is not a ${c.network} wallet.`);

        const tx = await wallet.prepare(s.deposit, amount);
        const fee = BigInt(tx.fee);
        if (BigInt(tx.amount) !== amount || !tx.tx_metadata) throw new Error("The wallet built a different payment from the one asked for. Nothing was sent.");
        if (fee > toPico(c.limits.maxFeeXmr)) throw new Error(`The network fee is ${toXmr(fee)} XMR, over the limit of ${c.limits.maxFeeXmr}. Nothing was sent.`);
        if (spentToday(readSwaps()) + amount + fee > toPico(c.limits.perDayXmr)) throw new Error("With the network fee this passes the 24-hour limit. Nothing was sent.");

        const paying = { ...s, state: "paying", payingAt: new Date().toISOString(), fee: fee.toString(), txid: tx.tx_hash };
        saveSwap(paying);
        try {
          await wallet.relay(tx.tx_metadata);
        } catch (e) {
          saveSwap({ ...paying, state: "unknown" });
          throw new Error(`The wallet did not confirm the payment (${e.message}). It may or may not have been sent, and it will not be tried again. Check the wallet, then ask for the status.`);
        }
        const paid = { ...paying, state: "paid" };
        saveSwap(paid);
        return view(paid);
    });
  }

  async function status(id) {
      let s = find(id);
      if (s.state === "paying" || s.state === "unknown") {
        s = await locked(async () => {
          const now = find(id);
          if (now.state !== "paying" && now.state !== "unknown") return now;
          const sent = await wallet.sentTo(now.deposit);
          const next = sent ? { ...now, state: "paid", txid: sent.txid } : { ...now, state: "unknown" };
          saveSwap(next);
          return next;
        });
      }
      const order = await api.status({ id: s.orderId, provider: s.provider, ...(s.token ? { token: s.token } : {}) }).catch((e) => ({ error: e.message }));
      return { ...view(s), order };
  }

  function reject(id) {
    return locked(async () => {
      const s = find(id);
      if (s.state !== "opened") throw new Error(`This swap is already "${s.state}".`);
      saveSwap({ ...s, state: "rejected" });
    });
  }
}
