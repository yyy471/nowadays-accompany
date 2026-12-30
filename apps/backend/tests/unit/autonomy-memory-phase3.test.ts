import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutonomyQueue } from "../../src/application/conversation/autonomy-queue.js";
import { selectAgentContext } from "../../src/application/conversation/agent-context.js";
import { nostalgiaIntent } from "../../src/application/memory/nostalgia-projection.js";
import { parsePortableWorldbook } from "../../src/domain/portable-worldbook.js";
import { prepareWorldbooks, parseImportedWorldbook, worldbookEntryKey, type Worldbook } from "../../src/domain/worldbook.js";
import { planIdle } from "../../src/storage/conversation/autonomy-rhythm.js";
import { BUSINESS_V81_TABLES_SQL, BUSINESS_V82_SQL, EXTRACTION_STRATEGY_COLUMN } from "../../src/storage/core/schema-business-base.js";
import { BUSINESS_V83_SQL, BUSINESS_V84_SQL, openBusinessDatabase } from "../../src/storage/core/schema-business-migrations-v2.js";
import { APP_SCHEMA_VERSION, BUSINESS_SCHEMA_VERSION } from "../../src/storage/core/schema.js";

const v80 = readFileSync(new URL("../fixtures/business-v80.sql", import.meta.url), "utf8");
const v83 = v80 + "ALTER TABLE scene_extraction_jobs ADD COLUMN strategy " + EXTRACTION_STRATEGY_COLUMN + ";" +
  BUSINESS_V81_TABLES_SQL + BUSINESS_V82_SQL + BUSINESS_V83_SQL + "PRAGMA user_version=83;";
const role = `INSERT INTO roles(role_id,display_name,definition_text,definition_payload_json,definition_revision,state_json,state_version,created_at,updated_at)
  VALUES('r','原名','原设定','{}',1,'{"old":true}',4,'old','old');`;

test("冻结 V83、部分安装与新建 V84 约束一致，重复打开不改旧数据和空闲周期", t => {
  assert.equal(APP_SCHEMA_VERSION,29);
  assert.equal(BUSINESS_SCHEMA_VERSION,84);
  const dir = mkdtempDisposableSync(join(tmpdir(),"nd-v84-"));
  t.after(() => dir.remove());
  const path = join(dir.path,"role.sqlite");
  const old = new Database(path);
  old.exec(v83 + role);
  old.close();
  const fresh = openBusinessDatabase(":memory:").db;
  t.after(() => fresh.close());
  const shape = (db: Database.Database) => db.prepare(`SELECT name,sql FROM sqlite_master WHERE
    name IN ('autonomy_rhythm','daily_outfit_reviews','memory_surface_receipts','idx_surface_cooldown') ORDER BY name`).all();
  const gaps = new Set<number>();
  for (let i=0;i<10;i++) {
    const anchorMs = Date.parse("2026-10-01T01:00:00Z") + i*6*3600000;
    const now = new Date(anchorMs).toISOString();
    const input = { roleId:"r", eventKey:"event:"+i, localDate:now.slice(0,10), now,
      anchorMs, baseMs:10800000, jitterMs:7200000, earliestMs:anchorMs };
    const db = openBusinessDatabase(path,{create:false}).db;
    let due: number;
    try {
      assert.equal(db.pragma("user_version",{simple:true}),84);
      assert.deepEqual(shape(db),shape(fresh));
      assert.deepEqual(db.prepare("SELECT state_json,state_version FROM roles").get(),{state_json:'{"old":true}',state_version:4});
      assert.throws(() => db.exec(`INSERT INTO daily_outfit_reviews(role_id,local_date,expected_state_version,created_at,updated_at)
        VALUES('missing','2026-10-01',1,'now','now')`),/FOREIGN KEY/u);
      due = planIdle(db,input);
      assert.ok(due-anchorMs >= 10800000 && due-anchorMs <= 18000000);
      assert.equal(planIdle(db,input),due);
      gaps.add(due-anchorMs);
      if (!i) db.pragma("user_version=83");
    } finally { db.close(); }
    const again = openBusinessDatabase(path).db;
    try {
      assert.equal(planIdle(again,{...input,localDate:"2026-12-31",earliestMs:due+5000}),due);
      assert.equal(again.prepare("SELECT cycle_seq FROM autonomy_rhythm").pluck().get(),i+1);
      assert.deepEqual(again.pragma("foreign_key_check"),[]);
      assert.equal(again.pragma("integrity_check",{simple:true}),"ok");
    } finally { again.close(); }
  }
  assert.equal(gaps.size,10);
});

for (const [label, before, after] of [
  ["主键","PRIMARY KEY(role_id,local_date)","PRIMARY KEY(role_id)"],
  ["外键","REFERENCES model_calls(model_call_id)",""],
  ["非空","next_idle_at TEXT NOT NULL","next_idle_at TEXT"],
  ["默认值","cycle_seq INTEGER NOT NULL DEFAULT 0","cycle_seq INTEGER NOT NULL DEFAULT 1"],
  ["状态约束","'recalled','retained','mentioned'","'recalled','retained','mentioned','other'"],
  ["逻辑约束","CHECK((status='mentioned')=(message_id IS NOT NULL))","CHECK(1)"],
] as const) test("V84 拒绝残缺"+label+"并回滚整段迁移", t => {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nd-v84-bad-"));
  t.after(() => dir.remove());
  const partial = BUSINESS_V84_SQL.split(";").find(sql => sql.includes(before))!.replace(before,after);
  for (const version of [80,83,84]) {
    const path = join(dir.path,version+".db");
    const db = new Database(path);
    db.exec((version===80 ? v80 : v83) + role + partial + ";");
    if (version===84) db.exec(BUSINESS_V84_SQL+"PRAGMA user_version=84");
    db.close();
    assert.throws(() => openBusinessDatabase(path));
    const check = new Database(path);
    try {
      assert.equal(check.pragma("user_version",{simple:true}),version);
      assert.equal(check.prepare("SELECT state_version FROM roles").pluck().get(),4);
      if (version<84) assert.equal(check.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_surface_cooldown'").get(),undefined);
    } finally { check.close(); }
  }
});

for (const [table, row] of [
  ["autonomy_rhythm", "VALUES('orphan',1,'2026-11-08','event','2026-11-08T10:00:00Z','now')"],
  ["daily_outfit_reviews", "(role_id,local_date,expected_state_version,created_at,updated_at) VALUES('orphan','2026-11-08',0,'now','now')"],
  ["memory_surface_receipts", "(role_id,execution_id,event_id,recalled_at) VALUES('orphan','exec','event','now')"],
] as const) test("V83 断点恢复及 V84 重开拒绝孤立外键 "+table, t => {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nd-v84-fk-"));
  t.after(() => dir.remove());
  for (const version of [83,84]) {
    const path = join(dir.path,version+".db");
    const db = new Database(path);
    db.exec(v83 + role + BUSINESS_V84_SQL + "PRAGMA user_version="+version);
    db.pragma("foreign_keys=OFF");
    db.exec("INSERT INTO "+table+" "+row);
    db.close();
    assert.throws(() => openBusinessDatabase(path,{create:false}),new RegExp("SCHEMA_FOREIGN_KEY_INVALID:"+table));
    const check = new Database(path);
    try {
      assert.equal(check.pragma("user_version",{simple:true}),version);
      assert.equal(check.prepare("SELECT count(*) FROM "+table).pluck().get(),1);
    } finally { check.close(); }
  }
});

for (const columns of ["role_id COLLATE NOCASE,event_id,mentioned_at","role_id,event_id,mentioned_at DESC",
  "event_id,role_id,mentioned_at"]) test("拒绝同名异构冷却索引并回滚 "+columns, t => {
  const dir = mkdtempDisposableSync(join(tmpdir(),"nd-v84-index-"));
  t.after(() => dir.remove());
  for (const version of [80,83,84]) {
    const path = join(dir.path,version+".db");
    const db = new Database(path);
    const sql = "CREATE INDEX idx_surface_cooldown ON memory_surface_receipts("+columns+")";
    db.exec((version===80 ? v80 : v83)+role+BUSINESS_V84_SQL+"DROP INDEX idx_surface_cooldown;"+sql+";PRAGMA user_version="+version);
    if (version<84) db.exec("DROP TABLE autonomy_rhythm");
    db.close();
    assert.throws(() => openBusinessDatabase(path),/SCHEMA_INDEX_INVALID:idx_surface_cooldown/u);
    const check = new Database(path);
    try {
      assert.equal(check.pragma("user_version",{simple:true}),version);
      assert.equal(check.prepare("SELECT sql FROM sqlite_master WHERE name='idx_surface_cooldown'").pluck().get(),sql);
      if (version<84) assert.equal(check.prepare("SELECT 1 FROM sqlite_master WHERE name='autonomy_rhythm'").get(),undefined);
    } finally { check.close(); }
  }
});

test("同角色独占、前台优先，老任务抵消新提醒优先级", () => {
  let now = 0;
  const q = new AutonomyQueue(() => now);
  const end = q.foregroundStarted("a");
  const order: string[] = [];
  const start = (id: string, role: string, resource: string, reminder = false) => {
    const retry = () => start(id,role,resource,reminder);
    const release = q.acquire(id,role,resource,retry,reminder);
    if (release) { order.push(id); release(); }
  };
  start("old","A","a");
  now += 31000;
  start("reminder","B","a",true);
  assert.deepEqual(order,[]);
  end();
  assert.deepEqual(order,["old","reminder"]);
  const release = q.acquire("one","a","x",()=>{})!;
  start("two","a","y");
  assert.equal(order.length,2);
  release();
  assert.equal(order.at(-1),"two");
});

type Entry = Worldbook["entries"][number];
function entry(id:string, fields:Partial<Entry> = {}): Entry {
  return { id,title:id,content:"普通设定",visibility:"known",keywords:["咖啡馆"],enabled:true,...fields };
}
const snapshot = (...entries:Entry[]) => ({revision:1,books:[{id:"book",name:"设定",enabled:true,entries}]});

test("常驻、当前来源、作者优先级和同义词按层竞争，核心未注入有预算诊断", () => {
  const books = snapshot(entry("long",{keywords:["西街咖啡厅"]}),entry("high",{keywords:["西街"],authorPriority:7}),
    entry("bg",{keywords:["公园"],authorPriority:100}),entry("assoc",{semanticPolicy:"bounded_semantic",authorPriority:200}),
    entry("core",{keywords:[],triggerMode:"constant",authorPriority:-10}));
  const plan = prepareWorldbooks(books,[{text:"西街咖啡厅",priority:40},{text:"公园",priority:10}]);
  assert.deepEqual(plan.matches.map(m=>m.entryId),["core","high","long","bg","assoc"]);
  const crowded = prepareWorldbooks(snapshot(...Array.from({length:4},(_,i)=>entry("core"+i,{
    keywords:[],constant:true,content:"景".repeat(1700)}))),[]);
  assert.equal("diagnostics" in crowded,false);
  const context = selectAgentContext({request:{modelName:"offline",system:"必需",messages:[],tools:[]},
    protocol:"openai-chat",baseUrl:"http://offline.invalid",prompt:{required:"必需",optional:[],worldbook:crowded.matches},
    evidenceQuery:"",resuming:false,maxOutputChars:100});
  assert.equal(context.worldbookSelection.filter(s=>s.reason==="CORE_BUDGET_OMITTED").length,2);
});

test("别名和语义默认关闭，只取一条、不递归、不借条件和历史复活", () => {
  const alias = entry("alias",{aliases:["风铃铺"],activation:{recursion:"bounded"},content:"后院"});
  const child = entry("child",{keywords:["后院"]});
  const sources = [{text:"风铃铺和咖啡店"}];
  assert.deepEqual(prepareWorldbooks(snapshot(alias,child),sources).matches,[]);
  const on = {...alias,semanticPolicy:"aliases" as const};
  const synonym = entry("s",{semanticPolicy:"bounded_semantic",authorPriority:10,content:"后院",activation:{recursion:"bounded"}});
  assert.deepEqual(prepareWorldbooks(snapshot(synonym,on,child),sources).matches.map(m=>m.entryId),["alias"]);
  assert.deepEqual(prepareWorldbooks(snapshot(synonym,{...synonym,id:"s2"},child),sources).matches.map(m=>m.entryId),["s"]);
  const key = worldbookEntryKey({revision:1,bookId:"book",entryId:"s"});
  const states = new Map([[key,{ lastMatchedTurn:1,lastInjectedTurn:1,stickyUntilTurn:null,cooldownUntilTurn:3,
    delayUntilTurn:null,activatedCount:1 }]]);
  for (const fields of [{enabled:false},{visibility:"author_only"},{channels:["phone"]},
      {activation:{requireAll:["雨"]}},{activation:{excludeAny:["风铃铺"]}},{activation:{delayTurns:1}}] satisfies Partial<Entry>[]) {
    assert.deepEqual(prepareWorldbooks(snapshot({...synonym,...fields}),sources).matches,[]);
  }
  assert.deepEqual(prepareWorldbooks(snapshot(synonym),sources,{channel:"scene",states,turn:2}).matches,[]);
  const sticky = new Map([[key,{...states.get(key)!,stickyUntilTurn:4}]]);
  assert.deepEqual(prepareWorldbooks(snapshot(synonym),sources,{channel:"scene",states:sticky,turn:2}).matches,[]);
  assert.deepEqual(prepareWorldbooks(snapshot(synonym),[{text:"咖啡店",historical:true}]).matches,[]);
  const { id:_, ...item } = on;
  const raw = {format:"nowadays-worldbook-v1",book:{enabled:true,name:"测试",entries:[
    {...item,authorPriority:42,triggerMode:"keyword"}]}};
  for (const got of [parsePortableWorldbook(raw,"test","sample.json").book.entries[0]!,
    parseImportedWorldbook({data:raw}).book!.entries[0]!]) {
    assert.deepEqual(got.aliases,["风铃铺"]);
    assert.equal(got.semanticPolicy,"aliases");
    assert.equal(got.triggerMode,"keyword");
    assert.equal(got.authorPriority,42);
  }
});

test("怀旧入口尊重具体任务、求助与情绪边界，同时支持真实长篇重逢描述", () => {
  for (const text of ["帮我查查西街咖啡馆","我又到西街咖啡馆了，急需救援","我回来了，不想聊过去","又到西街，别再说了","今天几点开会？"])
    assert.equal(nostalgiaIntent(text,false),undefined);
  assert.ok(nostalgiaIntent("我又在西街咖啡馆了",false));
  const longReunion = "好久没像今天这样坐下来慢慢聊了。傍晚的时候窗外又开始下起那种细细的雨，街灯刚亮起来，路面上浮着一层湿漉漉的橘色反光。我泡了一杯热腾腾的桂花红茶，香气一下子把人拉回了很多年前的某个下午。刚才整理书桌抽屉，还翻出了一只折得有点歪扭的纸飞机，翅膀边缘已经微微发黄，上面还留着当年用铅笔涂过的小记号，看着窗外的雨丝，忽然觉得时间过得真快。";
  assert.ok(longReunion.length > 150);
  assert.ok(nostalgiaIntent(longReunion, false));
  for (const signal of ["好久不见", "我回来了", "终于回来"]) {
    const line = signal + "，" + "街角的石榴树已经开花了。".repeat(10) + "你还好吗？";
    assert.equal(nostalgiaIntent(line, false)?.returningNow, true);
    assert.equal(nostalgiaIntent(line + "不要再提以前了。", false), undefined);
    assert.equal(nostalgiaIntent(line + "帮我算一下。", false), undefined);
  }
});
