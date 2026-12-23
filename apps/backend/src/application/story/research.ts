import { isManagedBrowserResource, isManagedPiResource, mcpConfigSchema } from "../../domain/resource.js";
import { publicTitle, originalWork } from "../../domain/story-research.js";
import type { StoryProject, StoryResearch, SourceDocument } from "../../domain/story.js";
import { PublicStoryPages } from "../../mcp/story-pages.js";
import { searchLinks } from "../../mcp/story-search.js";
import type { OutboundNetwork } from "../../model/outbound-network.js";
import type { AppStore } from "../../storage/core/app-store.js";

export interface StorySources {
  catalog(): { resourceId: string; name: string }[];
  document(url: string, work: string, signal: AbortSignal): Promise<SourceDocument>;
  search(work: string, resourceId: string | undefined, signal: AbortSignal): Promise<SourceDocument[]>;
  picture(url: string, signal: AbortSignal): Promise<{ bytes: Buffer; mime: string }>;
}

export class StorySourceLibrary implements StorySources {
  private readonly pages: PublicStoryPages;
  constructor(private readonly db: AppStore, private readonly network: OutboundNetwork,
    private readonly claim: (id: string) => { admitted: boolean; release(): void }) {
    this.pages = new PublicStoryPages(network);
  }

  private candidates() {
    return this.db.listResources("mcp").filter(r => r.enabled && !isManagedBrowserResource(r) && !isManagedPiResource(r));
  }
  catalog() { return this.candidates().map(({ resourceId, name }) => ({ resourceId, name })); }
  document(url: string, work: string, signal: AbortSignal) { return this.pages.document(url, work, signal); }
  picture(url: string, signal: AbortSignal) { return this.pages.picture(url, signal); }

  async search(work: string, resourceId: string | undefined, signal: AbortSignal) {
    const title = publicTitle(work);
    if (!title) return [];
    const query = title + " 官方 世界观 角色 设定";
    const limit = AbortSignal.any([signal, AbortSignal.timeout(18500)]);
    const encyclopedia = "https://zh.wikipedia.org/zh-cn/" + encodeURIComponent(title);
    const pending = this.pages.read(encyclopedia, title, limit).catch(() => undefined);
    let links: string[] = [];
    if (resourceId) {
      const config = this.candidates().find(r => r.resourceId === resourceId)?.config;
      const lease = config && this.claim(resourceId);
      if (config && lease?.admitted) {
        try {
          links = await searchLinks(mcpConfigSchema.parse(config), query, this.network,
            AbortSignal.any([limit, AbortSignal.timeout(8500)])).catch(() => []);
        } finally { lease.release(); }
      }
    }
    if (!links.length && !limit.aborted) links = await this.pages.search(query, limit).catch(() => []);
    signal.throwIfAborted();
    const candidates = [...new Set(links)].slice(0, 3);
    const normalize = (s: string) => s.normalize("NFKC").replace(/\s/gu, "").toLowerCase();
    const relevant = (page?: SourceDocument) =>
      page && normalize(page.title + page.content).includes(normalize(title)) ? page : undefined;
    const read = (link: string) => this.document(link, title, limit).then(relevant).catch(() => undefined);
    // 只从同名公开百科的「官方网站」入口追读一层。仍按普通网页核对，不据锚文本授予官方身份。
    const guide = async () => {
      const result = await pending;
      const summary = relevant(result?.document);
      if (!summary?.url || new URL(summary.url).hostname !== "zh.wikipedia.org") return {};
      const sites = result?.sites.filter(url => !new URL(url).hostname.endsWith("wikipedia.org") && !candidates.includes(url)) ?? [];
      const window = AbortSignal.any([limit, AbortSignal.timeout(7000)]);
      const links = limit.aborted ? [] : await Promise.all(sites.slice(0, 2).map(site =>
        this.document(site, title, window).then(relevant).catch(() => undefined)));
      return { summary, linked: links.find(Boolean) };
    };
    const [pages, extra] = await Promise.all([Promise.all(candidates.filter(c => c !== encyclopedia).map(read)), guide()]);
    const documents = [extra.linked, ...pages, extra.summary];
    signal.throwIfAborted();
    const unique = new Map(documents.flatMap(doc => doc ? [[doc.url, doc] as const] : []));
    return [...unique.values()].slice(0, 3);
  }
}

export async function consult(sources: StorySources, draft: StoryProject, signal: AbortSignal): Promise<StoryResearch | undefined> {
  const work = originalWork(draft);
  if (!work) return draft.research;
  const research = draft.research ?? { online: true, sources: [] };
  if (research.sources.some(s => s.work === work && s.url)) return research;
  if (research.sources.length >= 12) return { ...research, status: "资料已满，本轮未联网核对。可以先移除不用的资料。" };
  const found = await sources.search(work, research.search, signal).catch(() => []);
  signal.throwIfAborted();
  const current = found.filter(s => !research.sources.some(old => old.url === s.url)).slice(0, 12 - research.sources.length);
  const explicit = Boolean(publicTitle(research.work ?? ""));
  const status = current.length
    ? "《" + work + "》已读取 " + current.length + " 份网页原文。"
    : explicit
      ? "《" + work + "》暂未读到可用的新原文。相关设定未核实，可导入文档、补充链接或继续创作。"
      : undefined;
  const { status: _previous, ...rest } = research;
  return { ...rest, sources: [...research.sources, ...current], ...(status ? { status } : {}) };
}
