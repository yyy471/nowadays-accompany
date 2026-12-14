import { lookup } from "node:dns/promises";
import { networkInterfaces } from "node:os";
import http from "node:http";
import https from "node:https";
import { BlockList, connect, isIP, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { AppError } from "../../domain/errors.js";
import { isSocksProxyUrl, OUTBOUND_CONNECT_TIMEOUT_MS, socksConnector, type OutboundNetwork } from "../../model/outbound-network.js";

const reserved = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16",
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3",
  "2001::/23", "2001:db8::/32", "2002::/16", "3fff::/20",
]) {
  const [ip, prefix] = cidr.split("/");
  reserved.addSubnet(ip!, Number(prefix), ip!.includes(":") ? "ipv6" : "ipv4");
}

export function publicAddress(ip: string) {
  if (isIP(ip) === 4) return !reserved.check(ip);
  // 只接受全球单播地址，排除映射、隧道、文档与特殊用途前缀。
  return isIP(ip) === 6 && /^[23]/.test(ip) && !reserved.check(ip, "ipv6");
}

const denied = () => new AppError(403, "BROWSER_URL_BLOCKED", "只可访问公网 HTTP(S) 网页，不能打开本机、内网或保留地址");
export type BrowserNetwork = Pick<OutboundNetwork, "routeFor">;

export class WebPolicy {
  // 仅离线测试构造时注入单个回环来源，不从资源、环境或工具参数读取。
  constructor(private readonly fixtureOrigin?: string) {}

  private readonly local = new Set(Object.values(networkInterfaces()).flatMap(list => list?.map(item => item.address) ?? []));

  async target(raw: string) {
    let url;
    try { url = new URL(raw); } catch { throw denied(); }
    if (!/^https?:\/\//i.test(raw) || !["https:", "http:"].includes(url.protocol) ||
        url.username || url.password || url.port === "0") throw denied();
    const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    if (host === "127.0.0.1" && url.origin === this.fixtureOrigin) return { url, address: host };
    if (isIP(host)) {
      if (this.local.has(host) || !publicAddress(host)) throw denied();
      return { url, address: host };
    }
    if (!host.includes(".") || /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa)$/i.test(host)) throw denied();
    const answers = await lookup(host, { all: true, order: "ipv4first" }).catch(() => []);
    if (!answers.length || answers.some(a => this.local.has(a.address) || !publicAddress(a.address))) throw denied();
    return { url, address: answers[0]!.address };
  }
}

function upstream(proxy: URL, address: string, port: number) {
  const authority = (isIP(address) === 6 ? "[" + address + "]" : address) + ":" + port;
  const auth = proxy.username || proxy.password
    ? Buffer.from(decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password)).toString("base64") : "";
  return new Promise<Socket>((resolve, reject) => {
    const request = (proxy.protocol === "https:" ? https : http).request({
      hostname: proxy.hostname.replace(/^\[|\]$/g, ""), port: proxy.port || (proxy.protocol === "https:" ? 443 : 80),
      method: "CONNECT", path: authority, agent: false,
      headers: { host: authority, ...(auth && { "proxy-authorization": "Basic " + auth }) },
      signal: AbortSignal.timeout(OUTBOUND_CONNECT_TIMEOUT_MS),
    });
    request.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || head.length) {
        socket.destroy();
        reject(new Error("BROWSER_PROXY_FAILED"));
      } else resolve(socket);
    }).once("error", reject).end();
  });
}

// 对所有目标（含重定向、子资源、新窗口和后台工作线程）在连接边界再次检查，
// 直接拨号和上游隧道只使用本次验过的 IP，原域名仍用于 Host 和浏览器 TLS。
export async function browserProxy(network: BrowserNetwork, policy: WebPolicy) {
  const sockets = new Set<Duplex>();
  let closed = false;
  function track(socket: Duplex) {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  }
  async function dial(raw: string, client: Duplex) {
    const { url, address } = await policy.target(raw);
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const route = await network.routeFor(url.href);
    if (closed || client.destroyed) throw denied();
    let socket: Socket;
    if (route.kind === "direct") {
      socket = await new Promise<Socket>((resolve, reject) => {
        const connection = connect({ host: address, port });
        track(connection);
        connection.setTimeout(OUTBOUND_CONNECT_TIMEOUT_MS, () => connection.destroy(new Error("BROWSER_CONNECT_TIMEOUT")));
        connection.once("error", reject).once("connect", () => resolve(connection.setTimeout(0)));
      });
    } else {
      socket = isSocksProxyUrl(route.url)
        ? await new Promise<Socket>((resolve, reject) => socksConnector(route.url, OUTBOUND_CONNECT_TIMEOUT_MS)(
          { hostname: address, port: String(port), protocol: "http:" },
          (error, socket) => error ? reject(error) : resolve(socket!)))
        : await upstream(new URL(route.url), address, port);
      track(socket);
    }
    if (closed || client.destroyed) { socket.destroy(); throw denied(); }
    return { socket, url };
  }

  const server = http.createServer((req, res) => {
    const fail = () => {
      if (!res.headersSent) res.writeHead(403, { connection: "close" }).end();
      else res.destroy();
    };
    void dial(req.url ?? "", req.socket).then(({ socket, url }) => {
      const headers: http.OutgoingHttpHeaders = { ...req.headers, host: url.host, connection: "close" };
      delete headers["proxy-authorization"];
      delete headers["proxy-connection"];
      const out = http.request({ method: req.method, path: url.pathname + url.search, headers,
        createConnection: () => socket }, response => {
        res.writeHead(response.statusCode!, response.headers);
        response.on("error", fail).pipe(res);
      });
      res.once("close", () => out.destroy());
      req.pipe(out.on("error", fail));
    }).catch(fail);
  });
  server.on("connection", track);
  server.on("connect", (req, client, head) => {
    const authority = req.url ?? "";
    if (!/^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):\d+$/i.test(authority)) return client.destroy();
    void dial("https://" + authority, client).then(({ socket }) => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.write(head);
      client.once("close", () => socket.destroy());
      socket.once("close", () => client.destroy());
      client.pipe(socket).pipe(client);
    }).catch(() => client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"));
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw denied();
  return {
    url: "http://127.0.0.1:" + address.port,
    close() {
      closed = true;
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
