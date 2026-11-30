#!/usr/bin/env node
// Call a pi-chat-gateway tool over its HTTP API, the way the bridge does.
//
//   node gateway/bridge-tool.mjs tools
//   node gateway/bridge-tool.mjs chat_post '{"space":"spaces/x","text":"..."}'
//   node gateway/bridge-tool.mjs chat_post '{...}' --session=pi-bot-18080
//
// The gateway listens on 127.0.0.1 in the pod and the token is that pod's own, so this is a debugging seam for
// whoever has the shell, not a path open to anyone else. A post made here carries no turnOrigin, which is
// precisely why the publish gate treats it as `unknown` rather than believing a self-reported reason.
import { readFileSync } from "node:fs";

const BASE = process.env.PI_CHAT_GATEWAY_URL || "http://127.0.0.1:18080";
const TOKEN = process.env.PI_CHAT_GATEWAY_TOKEN || readFileSync("/workspace/pi-bot/.pi/gateway-token", "utf8").trim();
const SESSION = process.env.PI_GATEWAY_SESSION || "pi-bot-18080";
const [, , mode = "tools", argsJson = "{}"] = process.argv;
const session = (process.argv.find((a) => a.startsWith("--session=")) || "").slice(10) || SESSION;

if (mode === "tools") {
  const res = await fetch(`${BASE}/v1/tools`, { headers: { authorization: `Bearer ${TOKEN}` } });
  console.log(res.status, (await res.text()).slice(0, 4000));
  process.exit(0);
}

const res = await fetch(`${BASE}/v1/sessions/${encodeURIComponent(session)}/tools/${mode}`, {
  method: "POST",
  headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
  body: JSON.stringify(JSON.parse(argsJson)),
});
const text = await res.text();
try {
  console.log(JSON.stringify(JSON.parse(text), null, 2).slice(0, Number(process.env.SHOW || 3000)));
} catch {
  console.log(res.status, text.slice(0, 1200));
}
