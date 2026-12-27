![crypto-train-agent: your AI agent swaps Monero, inside limits you set](.github/images/banner.png)

# crypto-train-agent

[Website](https://www.crypto-train.com/agents) · [Set up](#set-up) · [What it does not protect against](#what-it-does-not-protect-against) · [Payment rules in the code](lib/swaps.mjs)

A guard between your own AI agent and your Monero wallet. It lets the agent swap Monero through [Crypto Train](https://www.crypto-train.com/agents), from a wallet on your computer, inside limits you set.

It can also open swaps from any other coin, such as BTC, for you to pay yourself: from a deposit page on crypto-train.com with a QR code. For those you need no wallet set up here.

> [!WARNING]
> **New, and not reviewed by anyone outside Crypto Train.** It is tested against the real `monero-wallet-rpc` on a private network, including lost connections and repeated payments. No swap with real money has been made through it yet, so start with an amount you would not mind losing.

Your keys stay in your wallet. This program asks the wallet, on the same computer, to send one payment to one swap service. Crypto Train never holds your coins.

```mermaid
flowchart TD
  A[Your AI agent] -- asks for a swap --> G[crypto-train-agent]
  Y[You] -- limits, payouts, approval --> G
  G -- opens the order --> C[Crypto Train]
  G -- one payment --> W[Your Monero wallet]
  W -- XMR --> S[Swap service]
  S -- payout --> P[Your saved address]
```

## What the agent can and cannot do

| The agent can | Only you can |
| --- | --- |
| Compare services | Save a payout address |
| Open an order for a payout you saved | Raise a limit |
| Ask for that order to be paid | Approve a payment |

Your side is commands you run in your terminal, with a passphrase.

- Every payment needs your approval unless you turn on automatic payments.
- Limits: 0.1 XMR per swap and 0.2 XMR in 24 hours to start with. A network fee over 0.001 XMR is refused.
- A deposit is paid at most once. If the wallet's answer is lost, it is never tried again.
- An order that differs from what was asked for, or pays over 2% less than the quote, is not paid.

## What it does not protect against

> [!IMPORTANT]
> **An agent that can run commands as your user can get around this program.** It could edit the settings, or talk to the wallet directly. The limits stop mistakes and most tricks, not that.

So:

- Use a separate wallet that holds only what you could afford to lose. This is the limit that always holds.
- Better, run the wallet and this program under another user account or on another machine.
- Never give the agent the passphrase.

It also trusts Crypto Train for the service's deposit address, and the service to pay out. A service can hold a deposit for checks. A sent payment cannot be reversed.

## Get it

```
git clone https://github.com/labs3375/crypto-train-agent
cd crypto-train-agent
```

Read it before you run it, or have your own agent read it. The rules about money are in [lib/swaps.mjs](lib/swaps.mjs).

## See it first

`node cli.mjs demo` shows an agent and its user going through a swap, with a pretend wallet and nothing online.

![The demo: the agent is refused when it tries to pay without approval, go over the limit, or use an unknown address](.github/images/demo.png)

## Set up

You need Node 20 or later, on macOS or Linux, and Monero's command-line tools from [getmonero.org](https://www.getmonero.org/downloads/). Check the download's signature.

**1. Make a separate wallet** for the agent, and write down its recovery phrase. Send it only a small amount.

```
FOLDER/monero-wallet-cli --generate-new-wallet ~/agent-wallet
```

**2. Start it**, and leave the window open. It asks for the wallet's password, then for a new password for the login `agent`. NODE is a Monero node: your own, or one you trust. Whoever runs it can see your IP address and when you make a payment, but not your keys or balance.

```
./start-wallet.sh FOLDER ~/agent-wallet NODE
```

**3. Set up this program** in a second window. Use the login `agent` and the password from step 2. The passphrase it asks you to choose is for approving payments.

```
node cli.mjs init
node cli.mjs payout add savings usdt tron YOUR-ADDRESS
node cli.mjs check
```

To practise with test coins, add the word `stagenet` when making the wallet (`--stagenet`) and at the end of the start command, and answer `test` to `init`. The swap service is then pretended: the wallet sends test coins to a second test address of yours, and nothing is paid out.

## A swap, step by step

1. Ask your agent: "Swap 0.05 XMR to my savings payout."
2. It opens the order and gives you an id. Nothing is paid yet.
3. Run `node cli.mjs approve ID`, check the terms and type your passphrase.
4. `node cli.mjs status ID` follows it to the payout.

`node cli.mjs stop` blocks all payments at once.

## Paying by hand, for any coin

Your agent can open a swap from a coin this program cannot send, for example "Swap 0.002 BTC to my savings payout". You pay it yourself:

1. The agent opens the order and gives you an id. It checks the payout is the one you saved, and the amount and the price.
2. Run `node cli.mjs pay ID` in your own terminal. It shows the terms and opens the order's deposit page on crypto-train.com, with the amount, the address, a QR code and an "Open in my wallet" button.
3. Check that the page shows the same address and amount, then pay from your own wallet. The page follows the order to the payout.

Open the page with this command, not from a link the agent writes: an agent that was tricked could give you a page of its own. The command takes the address only from Crypto Train's answer, and opens only a crypto-train.com/deposit page.

The XMR limits do not apply here, because this program sends nothing: your own payment is the approval. If you saved a payout in the coin you are sending, it is used as the refund address. To use only this way, answer no to the wallet question in `init`. It works with real coins only.

## Connect an agent

It is an MCP server over stdin and stdout. For OpenCode, in `~/.config/opencode/opencode.jsonc`:

```json
"mcp": { "crypto-train-agent": { "type": "local", "command": ["node", "/full/path/to/cli.mjs", "serve"], "enabled": true } }
```

Some assistants decline to make crypto swaps under their own rules. That is theirs to decide.

## What Crypto Train earns and records

Orders are opened through Crypto Train, which is paid a commission by some services; with some it is part of the price you are quoted. Each order is recorded with its amounts, payout address and your IP address: see the [privacy page](https://www.crypto-train.com/privacy).

## Tests

`node --test test/`. No dependencies.

## Problems

Open an issue here. If you find a way past the payment rules that could cost somebody money, please tell us privately first: see [security.txt](https://www.crypto-train.com/.well-known/security.txt).

## Licence

MIT. It comes with no warranty. AI helped write this code.
