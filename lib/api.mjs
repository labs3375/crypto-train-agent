/**
 * Crypto Train's agent server. Orders go through it rather than to a provider
 * directly: it is where the risk reports, the address and sanctions checks and
 * the one interface to every service are.
 */
export const API = "https://www.crypto-train.com/api/mcp/swap";

export function liveApi(url = API) {
  async function tool(name, args) {
    const res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json", "User-Agent": "crypto-train-agent/0.2" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(60_000),
    });
    const d = await res.json().catch(() => null);
    if (!d?.result) throw new Error(d?.error?.message ?? `Crypto Train answered HTTP ${res.status}.`);
    const out = JSON.parse(d.result.content[0].text);
    if (d.result.isError) throw new Error(out.error ?? "Crypto Train refused the request.");
    return out;
  }
  return {
    compare: (a) => tool("compare_quotes", a),
    preview: (a) => tool("preview_order", a),
    open: (a) => tool("open_order", a),
    status: (a) => tool("order_status", a),
  };
}

/**
 * Practice: no provider pays out on Monero's test network, so the service is
 * pretended and only the wallet's payment is real, in test coins, to a second
 * test address the user chose.
 */
export function practiceApi(depositAddress) {
  const quote = (a) => ({ provider: "practice", name: "Practice service", toAmount: a.fromAmount * 100, min: 0.001, max: 100, canCreate: true, risk: { reportsLast30Days: 0, openReports: 0 } });
  return {
    compare: async (a) => ({ safestBest: "practice", quotes: [quote(a)] }),
    preview: async (a) => ({ opened: false, terms: a, notices: ["Practice: test coins, no real service."], providerReports: { last30Days: 0, open: 0, cases: [] }, approvalCode: "practice" }),
    open: async (a) => ({
      opened: true,
      order: { id: `practice${Date.now()}`, provider: "practice", status: "waiting" },
      pay: { amount: a.fromAmount, currency: "xmr", network: "xmr", address: depositAddress },
      receive: { expected: a.fromAmount * 100, currency: a.toCurrency, network: a.toNetwork, address: a.address },
      notices: [],
    }),
    status: async (a) => ({ id: a.id, status: "waiting", note: "Practice orders are never paid out." }),
  };
}
