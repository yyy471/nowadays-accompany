import { randomUUID } from "node:crypto";
import { ProxyAgent } from "undici";
import type { DefaultTreeAdapterTypes } from "parse5";
import { AppError } from "../domain/errors.js";
import { sourceDocument, type SourceDocument } from "../domain/story.js";
import { outboundFetch } from "../model/outbound-fetch.js";
import { browserProxy, WebPolicy, type BrowserNetwork } from "./browser/network.js";

type Node = DefaultTreeAdapterTypes.Node;
const unreadable = () => new AppError(422, "STORY_SOURCE_UNAVAILABLE", "未取得公开原文。请换一个公开链接或导入文档。");

export function resolveLink(href: string, base?: string) {
  try {
    const url = new URL(href, base);
    url.hash = "";
    if (!/^https?:$/u.test(url.protocol) || url.username || url.password || url.href.length > 2048 ||
        /[?&](?:key|token|password|auth|access_token|signature)=/iu.test(url.search)) return undefined;
    return url.href;
  } catch { return undefined; }
}

/** 使用独立、无登录态的公网读取环境。复用内置浏览器的代理，每次解析和跳转均固定到受检公网地址。 */
async function readPage(network: BrowserNetwork, policy: WebPolicy, href: string, signal: AbortSignal, image: boolean) {
  const proxy = await browserProxy(network, policy);
  const agent = new ProxyAgent({ uri: proxy.url, proxyTunnel: false });
  // 每一跳都必须先走隔离代理。该代理固定受检地址，再按应用的 routeFor 选择上游。
  const guarded = { resolve: async () => ({ dispatcher: agent }) };
  try {
    let current = resolveLink(href);
    const limit = image ? 8 * 1024 * 1024 : 2200000;
    for (let i = 0; i <= 4 && current; i++) {
      signal.throwIfAborted();
      const res = await outboundFetch(current, {
        signal, credentials: "omit", redirect: "manual",
        headers: { accept: image ? "image/png,image/jpeg,image/webp" : "text/html,text/plain",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.7", "user-agent": "Nowadays/1.0 (interactive story reference reader)" },
      }, guarded);
      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel();
        const location = res.headers.get("location");
        current = location ? resolveLink(location, current) : undefined;
        if (href.startsWith("https:") && current?.startsWith("http:")) throw unreadable();
        continue;
      }
      const mime = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      const allowed = image ? ["image/jpeg", "image/webp", "image/png"] : ["text/html", "text/plain"];
      if (!res.ok || !res.body || !allowed.includes(mime) || Number(res.headers.get("content-length")) > limit) throw unreadable();
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.byteLength;
        if (size > limit) throw unreadable();
        parts.push(Buffer.from(chunk));
      }
      return { url: current, mime, bytes: Buffer.concat(parts) };
    }
    throw unreadable();
  } catch {
    signal.throwIfAborted();
    throw unreadable();
  } finally {
    proxy.close();
    await agent.destroy().catch(() => {});
  }
}

export async function parseWebText(html: string, url: string) {
  const { parse } = await import("parse5");
  const skip = new Set(["script", "style", "svg", "noscript", "iframe", "form", "nav", "footer", "aside", "template", "button"]);
  const breaks = new Set(["p", "br", "li", "tr", "h1", "h2", "h3", "blockquote", "div", "section"]);
  const body: string[] = [];
  const links: string[] = [];
  const sites = new Set<string>();
  let description = "";
  const images = new Map<string, string>();
  let title = "";
  const stack: Node[] = [parse(html)];
  while (stack.length) {
    const node = stack.pop()!;
    if ("value" in node) { body.push(node.value); continue; }
    if (!("childNodes" in node)) continue;
    if ("tagName" in node) {
      const tag = node.tagName;
      if (skip.has(tag)) continue;
      const attr = (key: string) => node.attrs.find(a => a.name === key)?.value;
      if (attr("hidden") !== undefined || attr("aria-hidden") === "true") continue;
      if (tag === "title") {
        title ||= node.childNodes.map(c => "value" in c ? c.value : "").join("").trim().slice(0, 160);
        continue;
      }
      if (tag === "meta" && ["description", "og:description"].includes(attr("name") || attr("property") || "")) {
        description ||= attr("content")?.trim().slice(0, 800) ?? "";
      }
      if (tag === "a" && attr("href")) {
        const dest = resolveLink(attr("href")!, url);
        if (dest && links.length < 250) links.push(dest);
        if (dest && sites.size < 3 && dest.startsWith("https:") && !new URL(dest).search) {
          const label = node.childNodes.map(c => "value" in c ? c.value : "").join("").trim();
          // 一些多地区站点用「官方网站」作为整行前缀，各个链接只写地区名。
          let parent = node.parentNode;
          for (let level = 0; level < 3 && parent && "tagName" in parent && ["span", "b", "strong"].includes(parent.tagName); level++) {
            parent = parent.parentNode;
          }
          const prefix = parent && "tagName" in parent && ["li", "p", "td"].includes(parent.tagName)
            ? parent.childNodes.slice(0, 3).map(c => "value" in c ? c.value : "").join("").trim() : "";
          if (/^官方(?:網站|网站|網頁|网页)\s*[：:]/u.test(prefix) ||
              /^(?:.{0,42}官方(?:網站|网站|網頁|网页|站点|站點)|.{0,42}官[网網]|official (?:web)?site)$/iu.test(label)) sites.add(dest);
        }
      }
      const src = tag === "img" ? attr("data-src") || attr("src") : tag === "meta" && attr("property") === "og:image" ? attr("content") : null;
      const link = src && resolveLink(src, url);
      if (link && images.size < 12 && !/(?:logo|icon|avatar|\.gif|\.svg|tracking|badge)/iu.test(link)
          && Number(attr("width") || 300) >= 100 && Number(attr("height") || 300) >= 100) {
        images.set(link, (attr("alt") || title || "网页插图").slice(0, 360));
      }
      if (breaks.has(tag)) body.push("\n");
    }
    for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  }
  const prose = body.join("");
  if (description && !prose.includes(description)) body.unshift(description + "\n");
  return { title: title || new URL(url).hostname, links, sites: [...sites], images: [...images].map(([url, label]) => ({ url, label })),
    content: body.join("").replace(/[ \t\r]+/gu, " ").replace(/ *\n(?:[ \n]*)/gu, "\n").trim() };
}

export class PublicStoryPages {
  constructor(private readonly network: BrowserNetwork, private readonly policy = new WebPolicy()) {}

  async document(link: string, work: string, signal: AbortSignal): Promise<SourceDocument> {
    return (await this.read(link, work, signal)).document;
  }

  async read(link: string, work: string, signal: AbortSignal) {
    const page = await readPage(this.network, this.policy, link, AbortSignal.any([signal, AbortSignal.timeout(12500)]), false)
      .catch(() => { signal.throwIfAborted(); throw unreadable(); });
    const raw = page.bytes.toString("utf8");
    const { title, images, content, sites } = page.mime === "text/html" ? await parseWebText(raw, page.url)
      : { title: new URL(page.url).hostname, content: raw, images: [], sites: [] };
    if (content.length < 90 || /(?:请完成安全验证|enable javascript and cookies|verify you are human|验证码验证|just a moment\.\.\.)/iu.test(title + content.slice(0, 400))) {
      throw unreadable();
    }
    const document = sourceDocument.parse({ id: randomUUID(), title, url: page.url, work, images,
      content: content.slice(0, 24000), retrieved: new Date().toISOString() });
    return { document, sites };
  }

  async picture(url: string, signal: AbortSignal) {
    return readPage(this.network, this.policy, url, AbortSignal.any([signal, AbortSignal.timeout(15000)]), true)
      .catch(() => { signal.throwIfAborted(); throw unreadable(); });
  }

  async search(query: string, signal: AbortSignal) {
    const target = "https://html.duckduckgo.com/html/?q=" + encodeURIComponent(query);
    const page = await readPage(this.network, this.policy, target, AbortSignal.any([signal, AbortSignal.timeout(5600)]), false);
    const { links } = await parseWebText(page.bytes.toString("utf8"), page.url);
    return links.flatMap(href => {
      const address = new URL(href);
      const link = address.hostname.endsWith(".duckduckgo.com") ? resolveLink(address.searchParams.get("uddg") ?? "") : href;
      return link && !new URL(link).hostname.endsWith("duckduckgo.com") ? [link] : [];
    });
  }
}
