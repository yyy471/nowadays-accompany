import { z } from "zod";
import { bookmark, revision, storyEdit, storyId, storyProject } from "../domain/story.js";
import type { ApiServices } from "./api-services.js";
import type { Router } from "./router.js";
import { readJsonBody } from "./body.js";
import { parseBody } from "./validation.js";

const saveProject = z.object({ revision, draft: storyProject.nullable() }).strict();
const publish = z.object({ revision }).strict();
const change = z.object({ revision, edit: storyEdit }).strict();
const progress = z.object({ revision, mark: bookmark }).strict();
const remove = z.object({ revision, confirm: z.literal(true) }).strict();

export function registerStoryRoutes(router: Router, { stories }: Pick<ApiServices, "stories">) {
  const id = (params: Record<string,string>) => parseBody(storyId, params.id);
  router.add("GET", "/v1/stories", () => ({ status: 200, body: stories.list() }));
  router.add("PUT", "/v1/story-project", async ({ request }) => {
    const data = parseBody(saveProject, await readJsonBody(request, 4 * 1024 * 1024));
    return { status: 200, body: stories.project(data.revision, data.draft) };
  });
  router.add("POST", "/v1/stories", async ({ request }) => {
    const data = parseBody(publish, await readJsonBody(request));
    return { status: 201, body: stories.publish(data.revision) };
  });
  router.add("GET", "/v1/stories/:id", ({ params }) => ({ status: 200, body: stories.detail(id(params)) }));
  router.add("POST", "/v1/stories/:id/open", ({ params }) => ({ status: 200, body: stories.detail(id(params), true) }));
  router.add("GET", "/v1/stories/:id/volumes/:volume", ({ params }) => ({
    status: 200, body: stories.history(id(params), parseBody(z.coerce.number().int().positive(), params.volume)),
  }));
  router.add("GET", "/v1/stories/:id/thread", ({ params }) => ({ status: 200, body: stories.thread(id(params)) }));
  router.add("PUT", "/v1/stories/:id/progress", async ({ request, params }) => {
    const data = parseBody(progress, await readJsonBody(request));
    stories.progress(id(params), data.revision, data.mark);
    return { status: 200, body: { saved: true } };
  });
  router.add("PATCH", "/v1/stories/:id", async ({ request, params }) => {
    const data = parseBody(change, await readJsonBody(request));
    return { status: 200, body: stories.edit(id(params), data.revision, data.edit) };
  });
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
