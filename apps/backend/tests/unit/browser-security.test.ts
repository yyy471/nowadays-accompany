import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { browserProxy, WebPolicy, publicAddress } from "../../src/mcp/browser/network.js";
import { executable, profileDirectory, browserArgs, launchBrowser } from "../../src/mcp/browser/launch.js";
import { OutboundNetwork } from "../../src/model/outbound-network.js";

test("浏览器仅接受全球单播 HTTP(S)，拒绝非常规回环、内网、元数据及保留段", async () => {
  const policy = new WebPolicy();
  for (const raw of ["javascript:alert(0)", "chrome://version", "file:///tmp", "data:text/plain,abc", "http://localhost.",
    "http://127.1", "https://0", "http://0x7f000001", "http://2130706433", "http://user:pw@1.1.1.1",
    "https://[::ffff:127.0.0.1]", "http://[::1]", "http://[fc00::2]", "http://[fe80::1]", "http://[2001:db8::1]",
    "http://[64:ff9b::a00:1]", "http://192.168.20.1", "https://10.1.1.1", "http://172.31.1.1",
    "https://100.64.0.1", "http://169.254.169.254", "http://192.0.2.3", "http://224.1.2.3", "http://255.255.255.255"]) {
    await assert.rejects(policy.target(raw), { code: "BROWSER_URL_BLOCKED" }, raw);
  }
  assert.ok(publicAddress("2606:4700:4700::1111"));
  assert.equal((await policy.target("https://1.1.1.1/")).address, "1.1.1.1");
});

test("程序必须是本机常规可执行文件，拒绝目录、伪装文本、程序父目录及 Profile 联接", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd-browser-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fake = path.join(root, "browser.exe");
  fs.writeFileSync(fake, "not a program", { mode: 0o700 });
  const via = path.join(root, "via");
  fs.symlinkSync(path.dirname(process.execPath), via, "junction");
  for (const file of [root, fake, "./browser", path.join(via, path.basename(process.execPath))]) {
    assert.throws(() => executable(file), { code: "BROWSER_PATH_INVALID" });
  }
  const id = randomUUID();
  const role = path.join(root, "roles", id);
  fs.mkdirSync(role, { recursive: true });
  fs.symlinkSync(root, path.join(role, "browser"), "junction");
  assert.throws(() => profileDirectory(root, id), { code: "BROWSER_PROFILE_UNSAFE" });
});

test("HTTP 夹具通过真实回环代理，拒绝越界请求及 CONNECT，手动代理固定目标 IP 并不泄漏密码", async t => {
  const server = http.createServer((req, res) => res.end("fixture " + req.url));
  let upstream = "";
  server.on("connect", (req, socket) => {
    upstream = String(req.url);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const network = new OutboundNetwork({ env: {} });
  network.setSettings({ mode: "off", noProxy: null, proxyUrl: null });
  const proxy = await browserProxy(network, new WebPolicy(origin));
  t.after(async () => { proxy.close(); server.close(); await network.close(); });
  const request = (url: string) => new Promise<string>((resolve, reject) => {
    http.get(proxy.url, { path: url }, response => {
      let text = "";
      response.on("data", chunk => { text += chunk; });
      response.on("end", () => resolve(response.statusCode + text));
    }).on("error", reject);
  });
  assert.equal(await request(origin + "/article"), "200fixture /article");
  assert.equal(await request("http://127.0.0.1:1/"), "403");
  const tunnel = (target: string) => new Promise<number>((resolve, reject) => {
    http.request(proxy.url, { method: "CONNECT", path: target }).on("connect", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode!);
    }).on("error", reject).end();
  });
  assert.equal(await tunnel("127.0.0.1:443"), 403);
  network.setSettings({ mode: "manual", noProxy: null, proxyUrl: origin.replace("//", "//user:secret@") });
  assert.equal(await tunnel("1.1.1.1:443"), 403);
  assert.equal(upstream, "1.1.1.1:443");
  for (const visible of [true, false]) {
    const args = browserArgs("profile", proxy.url, visible);
    assert.ok(args.includes("--proxy-server=" + proxy.url) && args.includes("--proxy-bypass-list=<-loopback>"));
    assert.ok(!args.join(" ").includes("secret"));
  }
});

test("浏览器启动器退出时回收持有角色文件的真实子进程树", { timeout: 15_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nd-browser-tree-"));
  const descendant = "const fs=require('node:fs');fs.openSync('lock','wx');fs.writeFileSync('pid',String(process.pid));setInterval(()=>{},1000)";
  const script = [
    "require('node:child_process').spawn(process.execPath,['-e'," + JSON.stringify(descendant) + "],{stdio:'ignore',windowsHide:true})",
    "console.error('DevTools listening on ws://127.0.0.1:1234/devtools/browser/abc')",
    "setInterval(()=>{},1000)",
  ].join(";");
  const proc = launchBrowser(process.execPath, ["-e", script], root, false);
  t.after(async () => { proc.stop(); await proc.exited; fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }); });
  assert.match(await proc.ready, /devtools/);
  const child = () => Number(fs.readFileSync(path.join(root, "pid"), "utf8"));
  await t.waitFor(() => assert.ok(child() > 1));
  const pid = child();
  process.kill(pid, 0);
  proc.stop();
  await proc.exited;
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }));
  fs.renameSync(root + "/lock", root + "/released");
});
