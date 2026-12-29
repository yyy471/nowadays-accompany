import { z } from "zod";
import { bookmark, paintInput, revision, storyEdit, storyId, storyProject, styleTrial, supplement, turnInput, storySearchQuery, threadQuery, volumeQuery } from "../domain/story.js";
import { visualEdit } from "../domain/visual-library.js";
import { storyFailure } from "../application/story/model-runner.js";
import type { ServerResponse } from "node:http";
import type { ApiServices } from "./api-services.js";
import type { Router } from "./router.js";
import { readJsonBody, readMultipartForm } from "./body.js";
import { writingEdit } from "../domain/writing-style.js";
import { extractionRequest, extractionSettings, readingOptions, writingTrial } from "../domain/writing-workshop.js";
import { AppError } from "../domain/errors.js";
import { parseBody } from "./validation.js";

const saveProject = z.object({ revision, draft: storyProject.nullable() }).strict();
const publish = z.object({ revision }).strict();
const trial = z.object({ revision, requestId: storyId, approved: z.array(storyId).max(3).optional() }).strict();
const reference = z.object({ revision, data: z.string().min(1).max(12_000_000) }).strict();
const project = z.object({ draft: storyProject }).strict();
const propose = project.extend({ instruction: z.string().trim().max(6000).default("") });
const stop = z.object({ requestId: storyId, keep: bookmark.pick({ turnId: true, frame: true, offset: true }).optional() }).strict();
const review = z.object({ revision, request: z.string().trim().max(3000).default("") }).strict();
const assist = z.object({
  revision,
  purpose: z.enum(["ideas", "chronicle"]),
  anchor: bookmark.pick({ turnId: true, frame: true, offset: true }).optional(),
}).strict();

function lifetime(response: ServerResponse) {
  const abort = new AbortController();
  response.once("close", () => { if (!response.writableEnded) abort.abort(); });
  return abort.signal;
}
async function eventStream(response: ServerResponse, work: (send: (value: unknown) => void, signal: AbortSignal) => Promise<void>) {
  const signal = lifetime(response);
  const send = (value: unknown) => {
    if (response.destroyed || response.writableEnded) return;
    if (!response.headersSent) response.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    });
    response.write(JSON.stringify(value) + "\n");
  };
  try {
    await work(send, signal);
  } catch (error) {
    const failure = storyFailure(error);
    if (!response.headersSent) throw failure;
    send({ type: "error", code: failure.code, message: failure.message });
  }
  response.end();
  return undefined;
}

function parseOptions(raw?: string): unknown {
  if (raw && raw.length < 250000) {
    try { return JSON.parse(raw); } catch { /* 统一报告输入错误 */ }
  }
  throw new AppError(400, "STORY_OPTIONS_INVALID", "缺少有效的提取选项。");
}
const change = z.object({ revision, edit: storyEdit }).strict();
const progress = z.object({ revision, mark: bookmark }).strict();
const remove = z.object({ revision, confirm: z.literal(true) }).strict();

export function registerStoryRoutes(router: Router, { stories }: Pick<ApiServices, "stories">) {
  router.add("GET", "/v1/writing-styles", () => ({ status: 200, body: stories.writingPool() }));
  router.add("PUT", "/v1/writing-styles", async ({ request }) => {
    const edit = parseBody(writingEdit, await readJsonBody(request, 4 * 1024 * 1024));
    return { status: 200, body: stories.writingPool(edit) };
  });
  router.add("POST", "/v1/writing-styles/inspect", async ({ request }) => {
    const form = await readMultipartForm(request);
    const options = form.fields.get("options");
    const input = options ? parseBody(readingOptions.or(extractionSettings), parseOptions(options)) : undefined;
    return { status: 200, body: stories.inspectWriting(form.files.get("books") ?? [], input) };
  });
  router.add("POST", "/v1/writing-styles/extract", async ({ request, response }) => {
    const form = await readMultipartForm(request);
    const input = parseBody(extractionRequest, parseOptions(form.fields.get("options")));
    return eventStream(response, async (send, signal) => {
      const data = await stories.narrator.extract(form.files.get("books") ?? [], input, signal, step => send({ type: "progress", step }));
      send({ type: "result", result: { ...data, costs: stories.writingCosts(input.requestId) } });
    });
  });
  router.add("DELETE", "/v1/writing-styles/import/:id", ({ params }) => {
    stories.discardImport(parseBody(z.uuid(), params.id));
    return { status: 200, body: { discarded: true } };
  });
  router.add("POST", "/v1/writing-styles/trial", async ({ request, response }) => {
    const input = parseBody(writingTrial, await readJsonBody(request, 1024 * 1024));
    if (stories.writingCosts(input.requestId).requests) throw new AppError(409, "STORY_TRIAL_USED", "这次试写已经计量，请重新发起。");
    return eventStream(response, async (send, signal) => {
      const data = await stories.narrator.tryWriting(input, signal, step => send({ type: "progress", step }));
      send({ type: "result", result: { ...data, costs: stories.writingCosts(input.requestId) } });
    });
  });
  const id = (params: Record<string,string>) => parseBody(storyId, params.id);
  router.add("GET", "/v1/stories", () => ({ status: 200, body: stories.list() }));
  router.add("PUT", "/v1/story-project", async ({ request }) => {
    const data = parseBody(saveProject, await readJsonBody(request, 4 * 1024 * 1024));
    return { status: 200, body: stories.project(data.revision, data.draft) };
  });
  router.add("POST", "/v1/story-project/style-trial", async ({ request, response }) => {
    const signal = lifetime(response);
    const { image, costs } = await stories.styleTrial(parseBody(styleTrial, await readJsonBody(request)), signal);
    return { status: 200, cacheControl: "private, no-store",
      body: { data: "data:" + image.media + ";base64," + image.data.toString("base64"), costs } };
  });
  router.add("POST", "/v1/story-project/proof/preview", async ({ request }) => {
    const data = parseBody(publish, await readJsonBody(request));
    return { status: 200, body: stories.proofPreview(data.revision) };
  });
  router.add("POST", "/v1/story-project/proof", async ({ request, response }) => {
    const data = parseBody(trial, await readJsonBody(request));
    return { status: 200, body: await stories.proof(data.revision, data.requestId, lifetime(response), data.approved) };
  });
  router.add("POST", "/v1/story-project/reference", async ({ request }) => {
    const data = parseBody(reference, await readJsonBody(request, 12 * 1024 * 1024));
    return { status: 200, body: await stories.reference(data.revision, data.data) };
  });
  router.add("GET", "/v1/story-project/images/:asset", ({ params }) => {
    const image = stories.studioImage(parseBody(storyId, params.asset));
    return { status: 200, body: image.data, contentType: image.media, cacheControl: "private, no-store" };
  });
  router.add("POST", "/v1/story-project/visual", async ({ request, response }) => {
    const data = parseBody(z.object({ revision, edit: visualEdit }).strict(), await readJsonBody(request, 12 * 1024 * 1024));
    return { status: 200, body: await stories.projectVisual(data.revision, data.edit, lifetime(response)) };
  });
  router.add("POST", "/v1/story-project/source", async ({ request, response }) => {
    const { url, work } = parseBody(z.object({ url: z.string().min(1).max(2048), work: z.string().trim().max(80) }).strict(),
      await readJsonBody(request));
    return { status: 200, body: await stories.narrator.sources.document(url, work, lifetime(response)) };
  });
  router.add("POST", "/v1/story-project/discuss", async ({ request, response }) => {
    const { draft } = parseBody(project, await readJsonBody(request, 4 * 1024 * 1024));
    if (request.headers.accept === "application/x-ndjson") return eventStream(response, async (send, signal) => {
      const result = await stories.narrator.discuss(draft, signal, reply => send({ type: "reply", reply }));
      send({ type: "discussion", result });
    });
    return { status: 200, body: await stories.narrator.discuss(draft, lifetime(response)) };
  });
  router.add("POST", "/v1/story-project/propose", async ({ request, response }) => {
    const data = parseBody(propose, await readJsonBody(request, 4 * 1024 * 1024));
    if (request.headers.accept === "application/x-ndjson") return eventStream(response, async (send, signal) => {
      const plan = await stories.narrator.propose(data.draft, data.instruction, signal, preview => send({ type: "preview", preview }));
      send({ type: "plan", plan });
    });
    return { status: 200, body: await stories.narrator.propose(data.draft, data.instruction, lifetime(response)) };
  });
  router.add("POST", "/v1/story-project/supplement", async ({ request }) => {
    const data = parseBody(z.object({ revision, changes: supplement }).strict(), await readJsonBody(request, 1024 * 1024));
    return { status: 200, body: stories.supplement(data.revision, data.changes) };
  });
  for (const endpoint of ["/v1/story-project/review", "/v1/stories/:id/review"]) {
    router.add("POST", endpoint, async ({ request, response, params }) => {
      const input = parseBody(review, await readJsonBody(request));
      return { status: 200, body: await stories.narrator.review(params.id ? id(params) : null, input.revision, input.request, lifetime(response)) };
    });
  }
  router.add("POST", "/v1/stories/:id/assist", async ({ request, response, params }) => {
    const data = parseBody(assist, await readJsonBody(request));
    return { status: 200, body: await stories.narrator.assist(id(params), data.purpose, data.revision, lifetime(response), data.anchor) };
  });
  router.add("POST", "/v1/stories/:id/turns", async ({ request, response, params }) => {
    const story = id(params);
    const data = parseBody(turnInput, await readJsonBody(request));
    return eventStream(response, (send, signal) => stories.turn(story, data, send, signal));
  });
  router.add("POST", "/v1/stories/:id/stop", async ({ request, params }) => {
    const data = parseBody(stop, await readJsonBody(request));
    return { status: 200, body: await stories.stop(id(params), data.requestId, data.keep) };
  });
  router.add("POST", "/v1/stories", async ({ request }) => {
    const data = parseBody(publish, await readJsonBody(request));
    return { status: 201, body: stories.publish(data.revision) };
  });
  router.add("GET", "/v1/stories/:id", ({ params }) => ({ status: 200, body: stories.detail(id(params)) }));
  router.add("POST", "/v1/stories/:id/open", ({ params }) => ({ status: 200, body: stories.detail(id(params), true) }));
  router.add("GET", "/v1/stories/:id/volumes/:volume", ({ params, url }) => ({
    status: 200, body: stories.history(id(params), parseBody(z.coerce.number().int().positive(), params.volume),
      parseBody(volumeQuery, Object.fromEntries(url.searchParams))),
  }));
  router.add("POST", "/v1/stories/:id/search", async ({ params, request }) => ({
    status: 200, body: stories.search(id(params), parseBody(storySearchQuery, await readJsonBody(request))),
  }));
  router.add("GET", "/v1/stories/:id/thread", ({ params, url }) => ({
    status: 200, body: stories.thread(id(params), parseBody(threadQuery, Object.fromEntries(url.searchParams))),
  }));
  router.add("GET", "/v1/stories/:id/progress", ({ params }) => ({
    status: 200, body: stories.readingPosition(id(params)),
  }));
  router.add("PUT", "/v1/stories/:id/progress", async ({ request, params }) => {
    const data = parseBody(progress, await readJsonBody(request));
    stories.progress(id(params), data.revision, data.mark);
    return { status: 200, body: { saved: true } };
  });
  router.add("PATCH", "/v1/stories/:id", async ({ request, response, params }) => {
    const data = parseBody(change, await readJsonBody(request, 12 * 1024 * 1024));
    return { status: 200, body: await stories.applyEdit(id(params), data.revision, data.edit, lifetime(response)) };
  });
  router.add("GET", "/v1/stories/:id/media", ({ params }) => ({ status: 200, body: stories.media(id(params)) }));
  router.add("POST", "/v1/stories/:id/images/stop", ({ params }) => ({ status: 200, body: stories.stopPainting(id(params)) }));
  router.add("POST", "/v1/stories/:id/images", async ({ params, request }) => ({
    status: 202, body: stories.paint(id(params), parseBody(paintInput, await readJsonBody(request))),
  }));
  router.add("GET", "/v1/stories/:id/images/:asset", ({ params }) => {
    const image = stories.image(id(params), parseBody(storyId, params.asset));
    return { status: 200, body: image.data, contentType: image.media, cacheControl: "private, no-store" };
  });
  router.add("DELETE", "/v1/stories/:id", async ({ request, params }) => {
    const data = parseBody(remove, await readJsonBody(request));
    stories.remove(id(params), data.revision);
    return { status: 200, body: { deleted: true } };
  });
}
