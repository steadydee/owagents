#!/usr/bin/env node
// Optional offline release check against the installed OpenClaw runtime.
// Usage: node scripts/verify-cuenta-telegram-gate.mjs /path/to/openclaw/package
// No bot credentials, network requests, messages, or live config changes.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageRoot = process.argv[2];
if (!packageRoot) throw new Error("Pass the installed OpenClaw package directory to this optional runtime check.");
const dist = resolve(packageRoot, "dist");

// Telegram's actual admission helpers are bundled internals, not a stable SDK
// subpath. Discover their named export mappings instead of pinning bundle hashes.
// Fail if a runtime upgrade removes/changes the helpers; never substitute a mock.
async function installedExport(prefix, name) {
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mapping = new RegExp(`(?:[,{]\\s*)${escapedName}\\s+as\\s+(\\w+)`);
  for (const file of readdirSync(dist).filter((file) => file.startsWith(prefix) && file.endsWith(".js"))) {
    const path = resolve(dist, file);
    const source = readFileSync(path, "utf8");
    const exports = source.match(/export\s*\{[^}]+\}/g) ?? [];
    const match = exports.map((entry) => entry.match(mapping)).find(Boolean);
    if (!match) continue;
    const value = (await import(pathToFileURL(path)))[match[1]];
    if (typeof value === "function") return value;
  }
  throw new Error(`Installed OpenClaw no longer exposes ${name}; review the runtime admission contract.`);
}

const evaluateBaseAccess = await installedExport("group-access-", "evaluateTelegramGroupBaseAccess");
const normalizeAllowFrom = await installedExport("sent-message-cache-", "normalizeAllowFrom");
const resolveQueueSettings = await installedExport("queue-", "resolveQueueSettings$1");

const groupConfig = { groupPolicy: "open" };
const topicConfig = { groupPolicy: "allowlist", agentId: "cuenta", allowFrom: ["101", "202"] };
const base = {
  isGroup: true,
  groupConfig,
  topicConfig,
  hasGroupAllowOverride: true,
  effectiveGroupAllow: normalizeAllowFrom(topicConfig.allowFrom),
  enforceAllowOverride: true,
  requireSenderForAllowOverride: true,
};
assert.equal(evaluateBaseAccess({ ...base, senderId: "101", senderUsername: "DifferentName" }).allowed, true);
assert.equal(evaluateBaseAccess({ ...base, senderId: "202" }).allowed, true);
assert.deepEqual(evaluateBaseAccess({ ...base, senderId: "303", senderUsername: "Dennis" }), {
  allowed: false, reason: "group-override-unauthorized",
});
assert.equal(evaluateBaseAccess({ ...base, senderId: "" }).allowed, false);
assert.equal(evaluateBaseAccess({ ...base, topicConfig: { ...topicConfig, groupPolicy: "open" }, senderId: "303" }).allowed, false,
  "an explicit topic sender override still gates an open-policy topic");
assert.equal(evaluateBaseAccess({ ...base, topicConfig: { groupPolicy: "open" }, hasGroupAllowOverride: false, senderId: "303" }).allowed, true,
  "open topics without a sender override admit non-allowlisted users");

assert.equal(resolveQueueSettings({ cfg: {}, channel: "telegram", sessionEntry: {} }).mode, "steer");
assert.equal(resolveQueueSettings({ cfg: {}, channel: "telegram", sessionEntry: { queueMode: "followup" } }).mode, "followup");
assert.equal(resolveQueueSettings({ cfg: { messages: { queue: { mode: "steer" } } }, channel: "telegram", sessionEntry: { queueMode: "followup" } }).mode, "followup");

// Register the actual plugin with the installed SDK and exercise the same
// tool factory that OpenClaw invokes for each sender. No tool is executed.
const repo = fileURLToPath(new URL("../", import.meta.url));
const workspace = mkdtempSync(resolve(tmpdir(), "receipt-topic-"));
try {
  const toolDir = resolve(workspace, "tools/owlswatch_intake");
  const skillDir = resolve(workspace, "skills/intake-receipt");
  mkdirSync(resolve(toolDir, "node_modules"), { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  symlinkSync(resolve(packageRoot), resolve(toolDir, "node_modules/openclaw"));
  for (const file of ["openclaw-plugin.js", "prompt-context.mjs", "receipt-tracking.mjs"]) {
    copyFileSync(resolve(repo, "tools/owlswatch_intake", file), resolve(toolDir, file));
  }
  copyFileSync(resolve(repo, "openclaw/agents/cuenta/skills/intake-receipt/SKILL.md"), resolve(skillDir, "SKILL.md"));
  const { default: plugin } = await import(pathToFileURL(resolve(toolDir, "openclaw-plugin.js")));
  const config = { channels: { telegram: { allowFrom: ["101", "303"], groups: {
    "-200": { ...groupConfig, topics: { "2": topicConfig } },
  } } } };
  const factories = new Map();
  const hooks = new Map();
  process.env.OPENCLAW_STATE_DIR = resolve(workspace, "fixture-state");
  plugin.register({ config, on(name, hook) { hooks.set(name, hook); }, registerTool(factory, opts) { factories.set(opts.name, factory); } });
  const ctx = { agentId: "cuenta", sessionKey: "agent:cuenta:telegram:group:-200:topic:2", messageChannel: "telegram" };
  for (const [name, factory] of factories) {
    if (name === "owlswatch_telegram_send_message") continue;
    assert.equal(factory({ ...ctx, requesterSenderId: "202" })?.name, name);
    assert.equal(factory({ ...ctx, requesterSenderId: "303" }), null);
    assert.equal(factory({ ...ctx, requesterSenderId: "202", sessionKey: "agent:cuenta:telegram:group:-200:topic:9" }), null);
  }
  assert.ok(factories.has("owlswatch_operations_create_expense_draft"));
  const build = await installedExport("kernel-", "buildChannelInboundEventContext");
  const derive = await installedExport("message-hook-mappers-", "deriveInboundMessageHookContext");
  const eventFor = await installedExport("message-hook-mappers-", "toPluginMessageReceivedEvent");
  const contextFor = await installedExport("message-hook-mappers-", "toPluginMessageContext");
  const inbound = resolve(workspace, "media/inbound");
  const spool = resolve(workspace, "spool/intake");
  mkdirSync(inbound, { recursive: true }); mkdirSync(spool, { recursive: true });
  const file = resolve(inbound, "test.jpg"), copy = resolve(spool, "test.jpg");
  writeFileSync(file, "synthetic receipt"); copyFileSync(file, copy);
  const finalized = await build({ channel: "telegram", from: "telegram:group:-200:topic:2",
    route: { accountId: "default", agentId: "cuenta", routeSessionKey: ctx.sessionKey }, sender: { id: "202" },
    conversation: { kind: "group", id: "-200", label: "Fixture", threadId: "2" }, messageId: "38",
    reply: { to: "telegram:-200:topic:2", messageThreadId: 2 }, message: { rawBody: "synthetic" },
    media: [{ path: file, url: file, contentType: "image/jpeg" }], resolveSupplementalMedia: true });
  const canonical = derive(finalized);
  hooks.get("gateway_start")();
  hooks.get("message_received")(eventFor(canonical), contextFor(canonical));
  const db = new DatabaseSync(resolve(workspace, "spool/receipt-tracking/ledger.sqlite3"), { readOnly: true });
  const row = () => db.prepare("SELECT * FROM receipts WHERE source_key='telegram--200-38'").get();
  assert.equal(row()?.status, "pending");
  // The real plugin/SDK wrap a synthetic tool process. This exercises response
  // parsing and attachment correlation without opening any network connection.
  writeFileSync(resolve(toolDir, "server.py"), `import json,sys
a=json.load(sys.stdin)
if sys.argv[-1].endswith("upload_attachment"):
    print(json.dumps({"attachments":[{"url":"https://example.invalid/mock","sizeBytes":17}]}))
else:
    print(json.dumps({"ok":True,"expense_id":"11111111-aaaa-4000-bbbb-222222222222","status":"recorded","duplicate":False}))
`);
  const toolCtx = { ...ctx, requesterSenderId: "202" };
  const up = await factories.get("owlswatch_operations_upload_attachment")(toolCtx).execute("up", { local_paths: [copy] });
  await factories.get("owlswatch_operations_create_expense_draft")(toolCtx).execute("create", { payload: {
    source: "telegram", sourceMessageId: "telegram--200-38", idempotencyKey: "telegram--200-38", attachments: up.details.structuredContent.attachments } });
  assert.equal(row().status, "confirmed"); db.close();
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

const version = JSON.parse(readFileSync(resolve(packageRoot, "package.json"), "utf8")).version;
console.log(`OpenClaw ${version}: Receipts topic admission, tool authorization and followup queue verified offline. Installed native message context, receipt checkpoint and Ops acknowledgement verified with synthetic data.`);
