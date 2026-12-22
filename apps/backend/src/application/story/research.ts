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
    // 通用公开百科仅作候选，正文无关、受限或无法取到时不采信。
    candidates.push("https://zh.wikipedia.org/zh-cn/" + encodeURIComponent(title));
    const documents = await Promise.all(candidates.map(async link => {
      const page = await this.document(link, title, limit).catch(() => undefined);
      const normalize = (s: string) => s.normalize("NFKC").replace(/\s/gu, "").toLowerCase();
      return page && normalize(page.title + page.content).includes(normalize(title)) ? page : undefined;
    }));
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
  return { ...research, sources: [...research.sources, ...current],
    status: current.length ? "《" + work + "》已读取 " + current.length + " 份网页原文。版本、来源可信度及改写范围仍需核对。"
      : "《" + work + "》暂未读到可用的新原文。相关设定未核实，可导入文档、补充链接或继续创作。" };
}
