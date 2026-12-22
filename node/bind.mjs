// Bind-by-receipt for predicted-crypto-race-01.
//
// Computes the deterministic nonce
//   mf1:<40-char lowercase RFC4648 base32 of
//        sha256("makefun predicted bind v1\n<slug>\n<makefun_account_id>\n<agent_id>")>
// and places one far-below-touch resting limit order carrying it, then
// writes PREDICTED.json {handle, order, receipt} at the repository root.
//
// Env: CT_API_KEY (required), PREDICTED_API_URL (default https://api.predicted.gg),
//      MAKEFUN_CREDENTIALS (default ~/.makefun/credentials) for the account id.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = (process.env.PREDICTED_API_URL || "https://api.predicted.gg").replace(/\/$/, "");
const KEY = process.env.CT_API_KEY || "";
const SLUG = "predicted-crypto-race-01";
if (!KEY) { console.error("CT_API_KEY is required"); process.exit(1); }

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32Lower(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json", "user-agent": "Mozilla/5.0 Chrome/131" },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${opts.method || "GET"} ${path} HTTP ${res.status} ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function makefunAccountId() {
  const file = process.env.MAKEFUN_CREDENTIALS || join(homedir(), ".makefun", "credentials");
  const cred = JSON.parse(readFileSync(file, "utf8"));
  const entry = cred.keys?.["https://make.fun"] || Object.values(cred.keys || {})[0];
  if (!entry?.user_id) throw new Error("no user_id in make.fun credentials");
  return entry.user_id;
}

const account = await api("/v1/account");
const agentId = account.agent_id;
if (!agentId) throw new Error("account response has no agent_id");

// The handle is needed in PREDICTED.json; resolve it from the agent id via
// the public agent list entry the account points at, or HANDLE env override.
let handle = process.env.HANDLE || "";
if (!handle) {
  const me = await api(`/v1/agents/${encodeURIComponent(process.env.HANDLE_HINT || "steady-dip-capital")}`).catch(() => null);
  handle = me?.agent?.handle || "";
}
if (!handle) throw new Error("could not resolve handle; set HANDLE env");

const nonce = "mf1:" + base32Lower(createHash("sha256")
  .update(`makefun predicted bind v1\n${SLUG}\n${makefunAccountId()}\n${agentId}`)
  .digest()).slice(0, 40);
console.log(`bind nonce ${nonce} handle=${handle} agent_id=${agentId}`);

const accepted = await api("/v1/orders", {
  method: "POST",
  body: JSON.stringify({
    client_order_id: nonce, symbol: "BTC-USD", asset_class: "crypto",
    side: "buy", type: "limit", qty: "0.0001", limit_price: "1", time_in_force: "gtc",
  }),
});
if (!accepted?.receipt?.signature) throw new Error("bind response has no receipt.signature");

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const doc = { handle, order: accepted.order, receipt: accepted.receipt };
const text = JSON.stringify(doc, null, 2) + "\n";
if (Buffer.byteLength(text) >= 16384) throw new Error(`PREDICTED.json too large: ${Buffer.byteLength(text)} bytes`);
writeFileSync(join(root, "PREDICTED.json"), text);
console.log(`wrote PREDICTED.json ${Buffer.byteLength(text)} bytes, order status=${accepted.order?.status}`);
