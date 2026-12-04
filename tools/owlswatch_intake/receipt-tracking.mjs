import { createHash } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveReceiptSenderAuthorization } from "./prompt-context.mjs";

const hash = (data) => createHash("sha256").update(data).digest("hex");
const now = () => Math.floor(Date.now() / 1000);
const imageType = (type) => typeof type === "string" && /^image\//i.test(type);
const messageId = (value) => /^[1-9]\d{0,19}$/.test(String(value ?? ""));
const limit = 20 * 1024 * 1024;

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedJson(value[key])]));
  }
  return value;
}

function readPrivateFile(path, roots) {
  if (typeof path !== "string" || !isAbsolute(path)) return;
  let fd;
  try {
    const file = realpathSync(path);
    if (!roots.some((root) => existsSync(root) && file.startsWith(realpathSync(root) + sep))) return;
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (stat.isFile() && stat.size > 0 && stat.size <= limit) return readFileSync(fd);
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

// OpenClaw's supported message hook can include media quoted from another
// message. While Telegram owns the in-flight ingress record, check only the
// authenticated sender's exact original post. No other message data is read.
function originalPost(state, chat, topic, sender, id) {
  const path = join(state, "state/openclaw.sqlite");
  if (!existsSync(path)) return;
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return db.prepare(`SELECT
      json_array_length(payload_json,'$.update.message.photo') > 0 OR
      json_extract(payload_json,'$.update.message.document.mime_type') LIKE 'image/%' AS has_photo,
      json_extract(payload_json,'$.update.message.media_group_id') AS album,
      COALESCE(json_extract(payload_json,'$.update.message.photo[#-1].file_id'),
        json_extract(payload_json,'$.update.message.document.file_id')) AS file_id
      FROM channel_ingress_events WHERE channel_id='telegram' AND account_id='default'
      AND status IN ('pending','claimed','processing')
      AND json_extract(payload_json,'$.update.message.chat.id')=CAST(? AS INTEGER)
      AND json_extract(payload_json,'$.update.message.message_thread_id')=CAST(? AS INTEGER)
      AND json_extract(payload_json,'$.update.message.from.id')=CAST(? AS INTEGER)
      AND json_extract(payload_json,'$.update.message.message_id')=CAST(? AS INTEGER) LIMIT 1`)
      .get(chat, topic, sender, id);
  } catch { return undefined; }
  finally { db?.close(); }
}

export function createReceiptTracking(workspace, state) {
  const root = resolve(workspace, "spool/receipt-tracking");
  const path = join(root, "ledger.sqlite3");
  const inbound = [join(workspace, "media/inbound"), join(state, "media/inbound")];
  const spool = [join(workspace, "spool/intake"), join(workspace, "spool/media-groups")];

  function open() {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (realpathSync(root) !== join(realpathSync(workspace), "spool/receipt-tracking")) throw Error("Invalid receipt tracking directory");
    if (existsSync(path) && realpathSync(path) !== join(realpathSync(root), "ledger.sqlite3")) throw Error("Invalid receipt tracking database");
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    chmodSync(root, 0o700);
    chmodSync(path, 0o600);
    const db = new DatabaseSync(path);
    try {
      db.exec("PRAGMA busy_timeout=1000");
      const version = db.prepare("PRAGMA user_version").get().user_version;
      if (version === 0) db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS receipts(source_key TEXT PRIMARY KEY, sender_id TEXT NOT NULL, received_at INTEGER NOT NULL,
          media_count INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', confirmed_at INTEGER, expense_id TEXT,
          session_key TEXT NOT NULL, album_key TEXT, telegram_file_id TEXT, attempt_hash TEXT, attempt_payload TEXT, unknown_duplicate INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS evidence(source_key TEXT NOT NULL, position INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(source_key,position));
        CREATE TABLE IF NOT EXISTS uploads(url_hash TEXT PRIMARY KEY, digest TEXT NOT NULL);
        PRAGMA user_version=1; COMMIT;`);
      else if (version !== 1) throw Error("Unsupported receipt tracking format");
      return db;
    } catch (error) { db.close(); throw error; }
  }

  function withDb(fn) { const db = open(); try { return fn(db); } finally { db.close(); } }

  function receive(event, ctx, config) {
    const sessionKey = ctx.sessionKey;
    const route = /^agent:cuenta:telegram:group:(-\d+):topic:(\d+)$/.exec(sessionKey ?? "");
    if (!route || event.sessionKey !== sessionKey || String(event.threadId) !== route[2] ||
        !messageId(ctx.messageId) || event.messageId !== ctx.messageId || ctx.senderId !== event.senderId ||
        !resolveReceiptSenderAuthorization({ agentId: "cuenta", sessionKey, channel: ctx.channelId, senderId: ctx.senderId }, config).authorized) return;
    const md = event.metadata ?? {};
    const types = md.mediaTypes?.length ? md.mediaTypes : [md.mediaType];
    const paths = md.mediaPaths?.length ? md.mediaPaths : [md.mediaPath];
    const key = `telegram-${route[1]}-${ctx.messageId}`;
    const original = originalPost(state, route[1], route[2], String(ctx.senderId), String(ctx.messageId));
    if (original && !original.has_photo) return;
    if (!original && (ctx.replyToId && String(ctx.replyToId) !== route[2] || !types.some(imageType))) return;
    const album = messageId(original?.album) ? `telegram-${route[1]}-mediagroup-${original.album}` : null;
    // For a single known original, Telegram's own media precedes quoted media.
    const images = types.flatMap((type, i) => imageType(type) ? [paths[i]] : []);
    if (original && !album) images.splice(1);
    const count = Math.max(images.length, 1);
    withDb(db => {
      db.prepare("INSERT INTO receipts(source_key,sender_id,received_at,media_count,session_key,album_key,telegram_file_id) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING")
        .run(key, String(ctx.senderId), now(), count, sessionKey, album, typeof original?.file_id === "string" ? original.file_id : null);
      // First commit the admission by itself, even if local media is missing
      // or disk capacity prevents preserving the bytes.
      if (db.prepare("SELECT status FROM receipts WHERE source_key=?").get(key).status !== "pending") return;
      for (const [i, file] of images.slice(0, 10).entries()) {
        const bytes = readPrivateFile(file, inbound);
        if (!bytes) continue;
        const digest = hash(bytes);
        const saved = db.prepare("SELECT digest FROM evidence WHERE source_key=? AND position=?").get(key, i);
        if (saved && saved.digest !== digest) continue;
        const dest = join(root, key + "-" + i + "-" + digest);
        if (!existsSync(dest)) {
          const tmp = dest + ".partial";
          const fd = openSync(tmp, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
          try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
          renameSync(tmp, dest);
        }
        db.prepare("INSERT OR IGNORE INTO evidence VALUES(?,?,?)").run(key, i, digest);
      }
    });
  }

  function uploaded(paths, attachments) {
    if (!Array.isArray(paths) || !Array.isArray(attachments) || !paths.length || paths.length !== attachments.length) return;
    withDb(db => {
      for (const [i, attachment] of attachments.entries()) {
        if (typeof attachment?.url !== "string" || !attachment.url.startsWith("https://")) continue;
        const bytes = readPrivateFile(paths[i], spool);
        if (!bytes || bytes.length !== attachment.sizeBytes) continue;
        const digest = hash(bytes);
        if (db.prepare("SELECT 1 FROM evidence WHERE digest=? LIMIT 1").get(digest)) {
          db.prepare("INSERT OR IGNORE INTO uploads VALUES(?,?)").run(hash(attachment.url), digest);
        }
      }
    });
  }

  function attempt(raw, sender, sessionKey) {
    const p = raw.payload && Object.keys(raw.payload).length ? raw.payload : raw;
    if (p.source !== "telegram" || (p.sourceMessageId && p.source_message_id && p.sourceMessageId !== p.source_message_id) ||
        (p.idempotencyKey && p.idempotency_key && p.idempotencyKey !== p.idempotency_key)) return;
    const key = p.sourceMessageId ?? p.source_message_id;
    const idem = p.idempotencyKey ?? p.idempotency_key;
    const chat = /^agent:cuenta:telegram:group:(-\d+):topic:\d+$/.exec(sessionKey ?? "")?.[1];
    if (typeof key !== "string" || !chat || !key.startsWith("telegram-" + chat + "-") || !Array.isArray(p.attachments)) return;
    return withDb(db => {
      const row = db.prepare("SELECT * FROM receipts WHERE source_key=? AND sender_id=? AND status='pending'").get(key, String(sender));
      if (!row || row.unknown_duplicate || (idem !== key && (!row.album_key || idem !== row.album_key)) || p.attachments.length !== row.media_count) return;
      const expected = db.prepare("SELECT digest FROM evidence WHERE source_key=? ORDER BY digest").all(key).map(r => r.digest);
      const actual = p.attachments.map(a => typeof a?.url === "string" && db.prepare("SELECT digest FROM uploads WHERE url_hash=?").get(hash(a.url))?.digest);
      if (expected.length !== row.media_count || actual.some(digest => !digest) || actual.sort().some((digest, i) => digest !== expected[i])) return;
      const fingerprint = hash(JSON.stringify(sortedJson(p)));
      if (row.attempt_hash && row.attempt_hash !== fingerprint) return;
      db.prepare("UPDATE receipts SET attempt_hash=?,attempt_payload=? WHERE source_key=? AND status='pending'").run(fingerprint, JSON.stringify(p), key);
      return { key, fingerprint, retried: row.attempt_hash === fingerprint };
    });
  }

  function confirm(attempt, result) {
    if (!attempt || result?.ok !== true || typeof result.duplicate !== "boolean" ||
        !["recorded", "needs_review"].includes(result.status) ||
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result.expense_id ?? "")) return;
    withDb(db => {
      if (result.duplicate && !attempt.retried) {
        db.prepare("UPDATE receipts SET unknown_duplicate=1 WHERE source_key=? AND status='pending'").run(attempt.key);
        return;
      }
      const n = db.prepare("UPDATE receipts SET status='confirmed', confirmed_at=?, expense_id=?, telegram_file_id=NULL, attempt_payload=NULL WHERE source_key=? AND attempt_hash=? AND status='pending'")
        .run(now(), result.expense_id, attempt.key, attempt.fingerprint);
      if (!n.changes) return;
      for (const r of db.prepare("SELECT position,digest FROM evidence WHERE source_key=?").all(attempt.key)) {
        rmSync(join(root, attempt.key + "-" + r.position + "-" + r.digest), { force: true });
      }
    });
  }

  function resume(key, config) {
    if (!/^telegram--[1-9]\d*-[1-9]\d*$/.test(key)) throw Error("Use the original Telegram source key.");
    return withDb(db => {
      const row = db.prepare("SELECT * FROM receipts WHERE source_key=?").get(key);
      if (!row) throw Error("Receipt admission not found.");
      if (row.status !== "pending") throw Error("Ops already confirmed this receipt.");
      if (row.unknown_duplicate) throw Error("Ops reported a prior expense. Reconcile it in Ops before further action.");
      if (!row.attempt_payload) throw Error("No verified submission was attempted. Recover the original photos first.");
      const authorized = resolveReceiptSenderAuthorization({ agentId:"cuenta", channel:"telegram",
        sessionKey:row.session_key, senderId:row.sender_id }, config);
      if (!authorized.authorized) throw Error("Original sender is outside the current Receipts roster.");
      const payload = JSON.parse(row.attempt_payload);
      if (hash(JSON.stringify(sortedJson(payload))) !== row.attempt_hash) throw Error("Saved submission failed its integrity check.");
      return { payload, attempt: {key, fingerprint:row.attempt_hash, retried:true} };
    });
  }

  return { initialize: () => withDb(() => {}), receive, uploaded, attempt, confirm, resume };
}
