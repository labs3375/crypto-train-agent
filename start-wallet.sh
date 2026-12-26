#!/bin/sh
# Starts your Monero wallet for crypto-train-agent, reachable only from this computer.
#
#   ./start-wallet.sh FOLDER WALLET NODE [stagenet]
#
# FOLDER  where you unpacked Monero's command-line tools
# WALLET  the wallet file, e.g. ~/agent-wallet
# NODE    the Monero node to use, e.g. 127.0.0.1:18081 or one you trust
#
# It asks for the wallet's password, then for a new password for the login
# "agent", which crypto-train-agent init asks you for. Leave this window open.
set -eu
[ $# -ge 3 ] || { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 1; }
[ -x "$1/monero-wallet-rpc" ] || { echo "No monero-wallet-rpc in $1"; exit 1; }
[ -f "$2.keys" ] || { echo "No wallet at $2. Create one: $1/monero-wallet-cli --generate-new-wallet $2"; exit 1; }
[ "${4:-}" = "" ] || [ "$4" = "stagenet" ] || { echo "The fourth word can only be: stagenet"; exit 1; }
exec "$1/monero-wallet-rpc" ${4:+--stagenet} --wallet-file "$2" --prompt-for-password \
  --rpc-bind-ip 127.0.0.1 --rpc-bind-port 18083 --rpc-login agent \
  --daemon-address "$3" --untrusted-daemon --log-file "$2.rpc.log"
