import assert from "node:assert/strict";
import { test } from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createReceiptTracking } from "../receipt-tracking.mjs";

const config = { channels: { telegram: { groups: { "-700": { topics: { "5": { agentId: "cuenta", groupPolicy: "allowlist", allowFrom: ["123","456"] } } } } } } };
const sessionKey = "agent:cuenta:telegram:group:-700:topic:5";
const expenseId = "adadadad-bebe-4747-afaf-ecececececec";

function setup(t) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(),"cuenta-test-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const root = join(workspace,"spool/receipt-tracking");
  const state = join(workspace,"state-dir");
  mkdirSync(join(state,"state"), { recursive: true });
  mkdirSync(join(state,"media/inbound"), { recursive: true });
  mkdirSync(join(workspace,"spool/intake"), { recursive: true });
  const tracker = createReceiptTracking(workspace,state);
  tracker.initialize();
  const db = new DatabaseSync(join(root, "ledger.sqlite3"), { readOnly: true });
  const queue = new DatabaseSync(join(state, "state/openclaw.sqlite"));
  queue.exec("CREATE TABLE channel_ingress_events(channel_id,account_id,status,payload_json)");
  t.after(() => { db.close(); queue.close(); });
  const get = (id) => db.prepare("SELECT * FROM receipts WHERE source_key=?").get("telegram--700-"+id);
  function media(name) {
    const orig = join(state, "media/inbound", name+".jpg");
    const copy = join(workspace,"spool/intake",name+".jpg");
    const content = Buffer.from("synthetic "+name);
    writeFileSync(orig, content); cpSync(orig, copy);
    return { orig, copy, att: { url: "https://fixture.invalid/"+name, sizeBytes: content.length } };
  }
  function receive(id, photos, { sender="456", topic="5", reply, rawPhoto, album }={}) {
    const route = sessionKey.replace("topic:5", "topic:"+topic);
    if (rawPhoto !== undefined) queue.prepare("INSERT INTO channel_ingress_events VALUES('telegram','default','claimed',?)")
      .run(JSON.stringify({update:{message:{ message_id:Number(id), from:{id:Number(sender)}, message_thread_id:Number(topic),
        chat:{id:-700}, ...(album ? {media_group_id:album} : {}), ...(rawPhoto ? {photo:[{file_id:"synthetic"}]} : {}) }}}));
    const event={ threadId: Number(topic), messageId:id, senderId:sender, sessionKey:route, metadata:{
      mediaTypes:photos.map(()=>"image/jpeg"),mediaPaths:photos.map(p=>p.orig)}};
    tracker.receive(event, {channelId:"telegram", messageId:id, senderId:sender, sessionKey:route,replyToId:reply},config);
  }
  function attempt(id, photos, idem, sender="456", trackerInstance=tracker) {
    const key = "telegram--700-"+id;
    return trackerInstance.attempt({payload:{source:"telegram",sourceMessageId:key,idempotencyKey:idem??key,attachments:photos.map(p=>p.att)}},sender,sessionKey);
  }
  function confirm(attempt, duplicate=false) {
    tracker.confirm(attempt,{ok:true,expense_id:expenseId,status:"recorded",duplicate});
  }
  return {db,get,root,workspace,state,tracker,media,receive,attempt,confirm};
}

test("private native receipt admission survives restart; verified upload and confirmed Ops response close only its source", (t) => {
  const f=setup(t), first=f.media("fruit"), other=f.media("fuel");
  f.receive("81",[first],{sender:"999"}); f.receive("81",[first],{topic:"7"}); f.receive("79",[]);
  assert.equal(f.db.prepare("select count(*) n from receipts").get().n,0);
  f.receive("81",[first]); f.receive("81",[first]); f.receive("82",[other]);
  assert.equal(f.get("81").sender_id,"456"); assert.equal(f.get("81").status,"pending");
  assert.equal(statSync(f.root).mode & 0o777,0o700);
  assert.equal(statSync(join(f.root,"ledger.sqlite3")).mode & 0o777,0o600);
  const saved = readdirSync(f.root).find(x=>x.startsWith("telegram--700-81-"));
  rmSync(first.orig);
  assert.equal(readFileSync(join(f.root,saved),"utf8"),"synthetic fruit");
  const reboot = createReceiptTracking(f.workspace,f.state);
  assert.equal(f.attempt("81",[first],null,"456",reboot),undefined);
  reboot.uploaded([first.copy,other.copy],[first.att,other.att]);
  assert.equal(f.attempt("81",[other]),undefined);
  assert.equal(f.attempt("81",[first],null,"123"),undefined);
  const a=f.attempt("81",[first],null,"456",reboot);
  reboot.confirm(a,{ok:true,expense_id:expenseId,status:"voided",duplicate:false});
  assert.equal(f.get("81").status,"pending");
  reboot.confirm(a,{ok:true,expense_id:expenseId,status:"needs_review",duplicate:false});
  assert.equal(f.get("81").expense_id,expenseId);
  assert.equal(existsSync(join(f.root,saved)),false);assert.equal(f.get("82").status,"pending");
  f.receive("81",[first]); assert.equal(f.get("81").status,"confirmed");
});

test("posted vs quoted media, album id/count, duplicate and uncertain confirmation", (t) => {
  const f=setup(t), a=f.media("a"),b=f.media("b");
  f.receive("61",[a],{reply:"50",rawPhoto:false});
  assert.equal(f.get("61"),undefined);
  f.receive("62",[b,a],{reply:"50",rawPhoto:true});
  assert.equal(f.get("62").media_count,1);
  f.receive("63",[a,b],{rawPhoto:true,album:"8001"});
  f.tracker.uploaded([a.copy,b.copy],[a.att,b.att]);
  assert.equal(f.attempt("63",[a]),undefined);
  assert.equal(f.attempt("63",[a,b],"telegram--700-mediagroup-8000"),undefined);
  const album=f.attempt("63",[a,b],"telegram--700-mediagroup-8001");
  f.confirm(album,true);
  assert.equal(f.get("63").status,"pending");
  assert.equal(f.attempt("63",[a,b],"telegram--700-mediagroup-8001"),undefined);
  // First request crashed after recording its intent; the exact repeat has
  // an Ops-confirmed idempotent outcome and can close this local source.
  const first=f.attempt("62",[b]);assert.ok(first);
  assert.deepEqual(f.tracker.resume("telegram--700-62", config).payload.attachments,[b.att]);
  f.confirm(f.tracker.resume("telegram--700-62",config).attempt,true);
  assert.equal(f.get("62").status,"confirmed");
  assert.equal(f.get("62").attempt_payload,null);
  assert.throws(()=>f.tracker.resume("telegram--700-62",config),/already confirmed/);
});

test("missing first file leaves admission pending and preserves other available album media", (t) => {
  const f=setup(t), a=f.media("missing"), b=f.media("available");
  rmSync(a.orig);
  f.receive("71",[a,b],{rawPhoto:true,album:"8061"});
  assert.equal(f.get("71").media_count,2);
  assert.equal(f.get("71").status,"pending");
  assert.ok(readdirSync(f.root).some(n=>n.startsWith("telegram--700-71-1-")));
  assert.throws(()=>f.tracker.resume("telegram--700-71",config),/No verified submission/);
});
