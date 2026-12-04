// Operator-only, invoked locally. The model's tool catalog does not expose this.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createReceiptTracking } from "./receipt-tracking.mjs";

const [key, mode, ...rest] = process.argv.slice(2);
if (!key || rest.length || (mode && mode !== "--replay")) {
  console.error("Usage: node replay-receipt.mjs ORIGINAL_SOURCE_KEY [--replay]");
  process.exit(2);
}
try {
  const toolDir = dirname(fileURLToPath(import.meta.url));
  const configPath = process.env.OPENCLAW_CONFIG_PATH || resolve(homedir(), ".openclaw-owlswatch/openclaw.json");
  const workspace = resolve(toolDir, "../..");
  const tracker = createReceiptTracking(workspace, dirname(configPath));
  const {payload,attempt} = tracker.resume(key, JSON.parse(readFileSync(configPath,"utf8")));
  if (!mode) {
    console.log("Verified saved request is ready for a same-key replay. No network request was made.");
  } else {
    const child = spawnSync("python3", [resolve(toolDir,"server.py"), "call", "owlswatch_operations_create_expense_draft"], {
      env:{ ...process.env, OPENCLAW_CONFIG_PATH:configPath, OWLSWATCH_WORKSPACE:workspace },
      input:JSON.stringify({payload}), encoding:"utf8", timeout:110_000, maxBuffer:1024*1024,
    });
    if (child.status !== 0) throw Error("Tool outcome unknown. Inspect Ops before retrying.");
    const result = JSON.parse(child.stdout);
    if (result?.ok !== true || typeof result.duplicate !== "boolean" || !["recorded","needs_review"].includes(result.status)
        || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(result.expense_id ?? "")) {
      throw Error("Ops did not confirm the saved request. The receipt is pending.");
    }
    tracker.confirm(attempt,result);
    console.log(JSON.stringify({source:key,expenseId:result.expense_id,status:result.status}));
  }
} catch (error) {
  const known = ["Use the original","Receipt admission","Ops already","Ops reported","No verified","Original sender","Saved submission","Tool outcome","Ops did not"];
  console.error(known.some(prefix=>error.message.startsWith(prefix)) ? error.message : "Receipt replay failed. Inspect the private ledger and Ops.");
  process.exitCode = 1;
}
