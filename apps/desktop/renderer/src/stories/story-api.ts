import type { VisualEdit } from '../../../../backend/src/domain/visual-library';
import { api, desktopFetch, readError } from '../api';
import type {
  Bookmark, Discussion, LibraryData, PaintInput, ProjectProgress, ProofPreview, StoryCosts, StoryDetail, StoryEdit, StoryEvent, StoryPlan, StoryProject, StoryPage, StorySearchQuery, StorySearchPage, ThreadPage, VolumeQuery, ThreadQuery, StyleTrial, TurnInput, Supplement, WorldReview, SourceDocument,
} from '../../../../backend/src/domain/story';

export type {
  Article, Artwork, Bookmark, Character, Consequence, LibraryData, PaintInput, ProofPreview, StoryCard, StoryDetail, StoryEdit,
  StoryEvent, StoryFrame, StoryModel, StoryOptions, StoryPlan, StoryProject, StoryTurn, StoryWorld, StoryHit, StoryPage, TurnHeader, TurnInput, Supplement, WorldReview, SourceDocument, StoryResearch,
} from '../../../../backend/src/domain/story';

export type PublicPreview = ProjectProgress;
type DiscussionEvent = { type: 'reply'; reply: string } | { type: 'discussion'; result: Discussion };
type ProposalEvent = { type: 'preview'; preview: PublicPreview } | { type: 'plan'; plan: StoryPlan };
type Media = Pick<StoryDetail, 'revision' | 'artwork' | 'volumes' | 'painting' | 'imageError' | 'costs'>;
export type ChapterDraft = { title: string; outline: string; chronicle: string };
const root = '/v1/stories';
const studio = '/v1/story-project';
export const studioImage = (key: string) => studio + '/images/' + encodeURIComponent(key);
const path = (id: string) => root + '/' + encodeURIComponent(id);

function pageQuery(query: VolumeQuery | ThreadQuery) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return '?' + params.toString();
}
export const artPath = (id: string, key: string) => path(id) + '/images/' + encodeURIComponent(key);

export async function stream<T>(address: string, body: unknown, signal: AbortSignal, receive: (event: T) => void) {
  const multipart = body instanceof FormData;
  const res = await desktopFetch(address, {
    method: 'POST', headers: { ...(!multipart && { 'content-type': 'application/json' }), accept: 'application/x-ndjson' },
    signal, body: multipart ? body : JSON.stringify(body),
  });
  if (!res.ok) throw await readError(res);
  if (!res.body) throw new Error('未能接收故事，请检查本地连接。');
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function take(line: string) {
    if (!line.trim()) return;
    const data = JSON.parse(line);
    if (data.type === 'error') throw new Error(data.message);
    await receive(data);
  }
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const lines = (buffer + chunk.value).split('\n');
      buffer = lines.pop()!;
      for (const line of lines) await take(line);
    }
    await take(buffer);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export const stories = {
  list: () => api<LibraryData>(root),
  draft: (revision: number, draft: StoryProject | null) =>
    api<LibraryData['project']>(studio, { method: 'PUT', body: { revision, draft } }),
  styleTrial: (input: Omit<StyleTrial, 'requestId'>, signal: AbortSignal) =>
    api<{ data: string; costs: StoryCosts }>(studio + '/style-trial', {
      method: 'POST', signal, body: { ...input, requestId: crypto.randomUUID() },
    }),
  proofPreview: (revision: number, signal: AbortSignal) =>
    api<ProofPreview>(studio + '/proof/preview', { method: 'POST', signal, body: { revision } }),
  proof: (revision: number, signal: AbortSignal, approved: string[]) =>
    api<LibraryData['project']>(studio + '/proof', { method: 'POST', signal, body: { revision, approved, requestId: crypto.randomUUID() } }),
  reference: (revision: number, data: string, signal: AbortSignal) =>
    api<LibraryData['project']>(studio + '/reference', { method: 'POST', signal, body: { revision, data } }),
  visual: (revision: number, edit: VisualEdit) =>
    api<LibraryData['project']>(studio + '/visual', { method: 'POST', body: { revision, edit } }),
  source: (url: string, work: string, signal: AbortSignal) =>
    api<SourceDocument>(studio + '/source', { method: 'POST', body: { url, work }, signal }),
  async discuss(draft: StoryProject, signal: AbortSignal, preview: (reply: string) => void) {
    let discussion: Discussion | undefined;
    await stream<DiscussionEvent>(studio + '/discuss', { draft }, signal, event => {
      if (event.type === 'reply') preview(event.reply);
      else discussion = event.result;
    });
    if (!discussion) throw new Error('回复中断，原构想和输入已保留。');
    return discussion;
  },
  async propose(draft: StoryProject, instruction: string, signal: AbortSignal, preview: (value: PublicPreview) => void) {
    let plan: StoryPlan | undefined;
    await stream<ProposalEvent>(studio + '/propose', { draft, instruction }, signal, event => {
      if (event.type === 'preview') preview(event.preview);
      else plan = event.plan;
    });
    if (!plan) throw new Error('未能接收完整企划，已保留原稿。');
    return plan;
  },
  review: (id: string | undefined, revision: number, request: string, signal: AbortSignal) =>
    api<WorldReview>((id ? path(id) : studio) + '/review', { method: 'POST', body: { revision, request }, signal }),
  supplement: (revision: number, changes: Supplement) =>
    api<LibraryData['project']>(studio + '/supplement', { method: 'POST', body: { revision, changes } }),
  publish: (revision: number) => api<StoryDetail>(root, { method: 'POST', body: { revision } }),
  open: (id: string) => api<StoryDetail>(path(id) + '/open', { method: 'POST' }),
  read: (id: string) => api<StoryDetail>(path(id)),
  remove: (id: string, revision: number) =>
    api(path(id), { method: 'DELETE', body: { revision, confirm: true } }),
  change: (id: string, revision: number, edit: StoryEdit) =>
    api<StoryDetail>(path(id), { method: 'PATCH', body: { revision, edit } }),
  progress: (id: string, revision: number, mark: Bookmark) =>
    api(path(id) + '/progress', { method: 'PUT', body: { revision, mark } }),
  turn: (id: string, input: TurnInput, signal: AbortSignal, receive: (event: StoryEvent) => void) =>
    stream<StoryEvent>(path(id) + '/turns', input, signal, receive),
  stop: (id: string, requestId: string, keep?: TurnInput['anchor']) =>
    api<StoryDetail>(path(id) + '/stop', { method: 'POST', body: { requestId, keep } }),
  readingPosition: (id: string, signal: AbortSignal) =>
    api<{ sequence: number; volume: number; novel: boolean }>(path(id) + '/progress', { signal }),
  history: (id: string, volume: number, query: VolumeQuery, signal: AbortSignal) =>
    api<StoryPage>(path(id) + '/volumes/' + volume + pageQuery(query), { signal }),
  search: (id: string, query: StorySearchQuery, signal: AbortSignal) =>
    api<StorySearchPage>(path(id) + '/search', { method: 'POST', body: query, signal }),
  thread: (id: string, query: ThreadQuery, signal: AbortSignal) =>
    api<ThreadPage>(path(id) + '/thread' + pageQuery(query), { signal }),
  ideas: (id: string, revision: number, signal: AbortSignal, anchor?: TurnInput['anchor']) =>
    api<{ ideas: string[] }>(path(id) + '/assist', {
      method: 'POST',
      body: { revision, purpose: 'ideas', ...(anchor ? { anchor } : {}) },
      signal,
    }),
  chronicle: (id: string, revision: number, signal: AbortSignal) =>
    api<ChapterDraft>(path(id) + '/assist', { method: 'POST', body: { revision, purpose: 'chronicle' }, signal }),
  media: (id: string) => api<Media>(path(id) + '/media'),
  paint: (id: string, input: PaintInput) => api<Media>(path(id) + '/images', { method: 'POST', body: input }),
  stopPainting: (id: string) => api<Media>(path(id) + '/images/stop', { method: 'POST' }),
};
