import { createHash, randomBytes } from "node:crypto";
import http from "node:http";

/**
 * The user's own monero-wallet-rpc, on this computer only.
 *
 * This program never sees a seed or a key: the wallet process holds them, and
 * is asked over loopback to build and send one payment. monero-wallet-rpc uses
 * HTTP digest login, and ties the login to the connection it was offered on,
 * so both requests go down one socket. fetch gives no say in that; node:http does.
 */
const md5 = (s) => createHash("md5").update(s).digest("hex");

export function assertLocal(url) {
  const u = new URL(url);
  if (u.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(u.hostname) || u.username || u.password)
    throw new Error("The wallet must be on this computer, for example http://127.0.0.1:18083");
  return u;
}

function digest(header, { user, password }, uri) {
  const f = Object.fromEntries([...header.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3]]));
  if (f.algorithm && !/^md5$/i.test(f.algorithm)) throw new Error(`The wallet asked for ${f.algorithm} login, which is not supported.`);
  const cnonce = randomBytes(8).toString("hex");
  const nc = "00000001";
  const response = md5(`${md5(`${user}:${f.realm}:${password}`)}:${f.nonce}:${nc}:${cnonce}:auth:${md5(`POST:${uri}`)}`);
  return `Digest username="${user}", realm="${f.realm}", nonce="${f.nonce}", uri="${uri}", qop=auth, nc=${nc}, cnonce="${cnonce}", response="${response}", algorithm=MD5`;
}

export function walletClient(conf) {
  const url = new URL("/json_rpc", assertLocal(conf.url));
  function send(agent, body, auth, timeout) {
    return new Promise((resolve, reject) => {
      const req = http.request(url, {
        agent, method: "POST", timeout,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...(auth ? { Authorization: auth } : {}) },
      }, (res) => {
        const parts = [];
        res.on("data", (c) => parts.push(c));
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, offers: [res.headers["www-authenticate"] ?? ""].flat().join(", "), text: Buffer.concat(parts).toString("utf8") }));
      });
      req.on("timeout", () => req.destroy(new Error("the wallet did not answer in time")));
      req.on("error", reject);
      req.end(body);
    });
  }

  async function call(method, params = {}, timeout = 60_000) {
    const body = JSON.stringify({ jsonrpc: "2.0", id: "0", method, params });
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      // The login is asked for with an empty request, so nothing is ever sent twice.
      const hello = await send(agent, "", null, timeout);
      let auth = null;
      if (hello.status === 401) {
        const offer = hello.offers.split(/(?=Digest )/).find((o) => /^Digest /.test(o) && !/algorithm="?MD5-sess/i.test(o));
        if (!offer) throw new Error("The wallet asked for a kind of login this program does not know.");
        auth = digest(offer, conf, url.pathname);
      }
      const res = await send(agent, body, auth, timeout);
      if (res.status === 401) throw new Error("The wallet refused the login. Check the RPC user and password.");
      if (res.status !== 200) throw new Error(`The wallet answered HTTP ${res.status}.`);
      const d = JSON.parse(res.text);
      if (d.error) throw new Error(`Wallet: ${d.error.message}`);
      return d.result;
    } finally {
      agent.destroy();
    }
  }

  return {
    async network() {
      const { address } = await call("get_address", { account_index: 0 });
      const v = await call("validate_address", { address, any_net_type: true });
      return v.nettype;
    },
    balance: () => call("get_balance", { account_index: 0 }),
    async newAddress(label) {
      return (await call("create_address", { account_index: 0, label })).address;
    },
    checkAddress: (address) => call("validate_address", { address, any_net_type: true, allow_openalias: false }),
    /** Builds the payment without sending it, so its fee can be judged first. */
    prepare: (address, amount) =>
      call("transfer", { destinations: [{ address, amount: Number(amount) }], account_index: 0, priority: 0, do_not_relay: true, get_tx_metadata: true }, 180_000),
    relay: (metadata) => call("relay_tx", { hex: metadata }, 120_000),
    /** Whether anything was ever sent to an address, for a payment whose outcome was not heard. */
    async sentTo(address) {
      const t = await call("get_transfers", { out: true, pending: true, pool: true, account_index: 0 });
      return [...(t.out ?? []), ...(t.pending ?? []), ...(t.pool ?? [])].find((x) => x.destinations?.some((d) => d.address === address));
    },
  };
}
