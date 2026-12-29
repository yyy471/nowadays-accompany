import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AppError } from "../../domain/errors.js";
import { modelOption, type ModelChoice, type ModelIdentity } from "../../domain/model-directory.js";
import { revision, storyId, storyProject, type LibraryData, type StoryDetail } from "../../domain/story.js";
import type { StoryService } from "../story/story-service.js";
import { needsCredentialEntry } from "./admin-credentials.js";
import { approval, delegatedTool } from "./admin-delegation.js";

type Stories = Pick<StoryService, "list" | "detail" | "isProjectBusy" | "project" | "turn" | "proofPreview" | "proof">;
const maxIdeaLength = 500;
const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), offset: z.int().nonnegative().default(0) }),
  z.strictObject({ action: z.literal("get"), storyId }),
  z.strictObject({ action: z.literal("project") }),
  z.strictObject({ action: z.literal("save_draft"), revision,
    idea: z.string().trim().min(1).describe(`直聊完整展示并保存至多 ${maxIdeaLength} 字。长构想请在桌面共创中编辑。`) }),
  z.strictObject({ action: z.literal("continue"), storyId, revision }),
  z.strictObject({ action: z.literal("proof_preview"), revision }),
  z.strictObject({ action: z.literal("proof"), revision }),
]);

function checkRevision(expected: number, actual: number) {
  if (expected !== actual) throw new AppError(409, "STORY_VERSION_CONFLICT", "故事或草稿已经更新，请重新核对。");
}

const label = (value: string) => JSON.stringify(value);
function service({ name, modelName, resourceId }: ModelChoice) {
  if (needsCredentialEntry("app_settings", [name, modelName]) || /:\/\/|[A-Za-z]:\\/u.test(name + modelName))
    return "服务 " + resourceId.slice(0, 8);
  return label(name + " / " + modelName);
}

function projectInfo({ revision, draft, proofCosts }: LibraryData["project"], busy = false) {
  return { revision, busy, hasDraft: !!draft, hasIdea: !!draft?.idea.trim(), hasPlan: !!draft?.plan,
    title: draft?.plan?.title ?? null, hasPainter: !!draft?.options.painter,
    hasProof: !!draft?.proof, asCover: !!draft?.proof?.asCover, proofCosts: proofCosts ?? null };
}

// 书签里的未发送输入、锁定原文、资料和正文留在作品中。只传进度、生成状态和费用。
function status(book: StoryDetail) {
  const { id, revision, page, progress, finished, interrupted, awaitingChoice, painting, imageError, costs } = book;
  const turn = book.turns.find(t => t.id === progress.turnId);
  return { storyId: id, revision, title: page.title, volume: book.volumes.at(-1)?.number,
    position: turn ? { volume: turn.volume, sequence: turn.sequence, frame: progress.frame } : null,
    finished, interrupted, awaitingChoice: !!awaitingChoice, painting, imageFailed: !!imageError, costs };
}

export function createStoriesTool(stories: Stories, legacyDirector?: () => ModelIdentity | null | undefined) {
  return delegatedTool({
    name: "app_stories", schema, confirm: ["save_draft", "continue", "proof"],
    description: "list 查书架，get 查作品进度、中断、绘影与费用。continue 传 storyId 和作品 revision，从最新正文续写一轮，不替玩家做选择。project 查共创草稿，save_draft 只保存 idea 构想，proof_preview 核对封面试画及参考图，proof 试画一张，均用草稿 revision。写入与生成须确认，正文、未发送输入不返回。",
    prepare(args) {
      if (args.action === "get") return status(stories.detail(args.storyId));
      const { books, project, models } = stories.list();
      if (args.action === "list") {
        const items = books.slice(args.offset, args.offset + 15)
          .map(({ id, title, genre, revision, volumeNumber, painting, finished, needsRepair }) =>
            ({ storyId: id, title, genre, revision, volumeNumber, painting: !!painting, finished, needsRepair }));
        const next = args.offset + items.length;
        return { items, total: books.length, nextOffset: next < books.length ? next : null };
      }
      if (args.action === "continue") {
        const book = stories.detail(args.storyId);
        checkRevision(args.revision, book.revision);
        if (book.finished) throw new AppError(409, "STORY_FINISHED", "故事已经完结。");
        if (book.awaitingChoice) throw new AppError(409, "STORY_CHOICE_REQUIRED", "需要玩家本人在作品中决定。");
        const options = book.options;
        if (!options.writer) throw new AppError(409, "STORY_NO_WRITER", "请先选定执笔型号。");
        const writer = modelOption(models, "text", options.writer);
        if (!writer) throw new AppError(409, "MODEL_CHOICE_UNAVAILABLE", "执笔型号已不可用。");
        const director = modelOption(models, "text", options.director);
        const auto = options.painter && options.drawing !== "manual" && options.imageLimit !== 0;
        const painter = auto && modelOption(models, "image", options.painter);
        const visual = painter && modelOption(models, "text", options.visualDirector === undefined && options.useVisualDirector
          ? legacyDirector?.() : options.visualDirector);
        const targets = [writer, director, painter, visual].filter((m): m is ModelChoice => !!m);
        const services = [...new Set(targets.map(service))].join("、");
        const limit = options.imageLimit === null ? "本卷未设张数上限" : `本卷上限 ${options.imageLimit} 张`;
        const art = painter ? `，可能自动绘影并发送已授权的参考图〔${limit}〕` : "";
        const { turnId, frame, offset } = book.progress;
        return approval(`从 ${label(book.page.title)}〔${book.id.slice(0, 8)}，修订 ${book.revision}〕最新正文续写一轮并移动书签，向 ${services} 提交作品上下文${art}，可能多次计费。`,
          { id: book.id, revision: book.revision, turnId, frame, offset, targets, drawing: options.drawing, imageLimit: options.imageLimit },
          async current => {
            await stories.turn(book.id, { kind: "continue", text: "", revision: book.revision,
              requestId: current.toolCallId ?? randomUUID() }, () => {}, current.signal);
            return status(stories.detail(book.id));
          });
      }
      const info = projectInfo(project, stories.isProjectBusy());
      if (args.action === "project") return info;
      checkRevision(args.revision, project.revision);
      const draft = project.draft;
      if (args.action === "save_draft") {
        if (info.busy) throw new AppError(409, "STORY_BUSY", "请等共创或试画结束后再修改构想。");
        if (Array.from(args.idea).length > maxIdeaLength)
          throw new AppError(400, "ADMIN_STORY_IDEA_TOO_LONG", `构想超过 ${maxIdeaLength} 字，请在桌面「互动故事」的共创界面完整编辑，不要截断或拆分保存。`);
        const next = draft ? { ...draft, idea: args.idea } : storyProject.parse({ idea: args.idea, options: {}, plan: null });
        const reset = draft && draft.idea !== args.idea ? "，清除已有的企划生成恢复点" : "";
        return approval(`${draft ? "替换" : "保存"}共创草稿〔修订 ${project.revision}〕的构想 ${label(args.idea)}${reset}，保留其他字段，不生成或开演。`,
          { revision: project.revision, idea: args.idea }, () => projectInfo(stories.project(project.revision, next)));
      }
      const preview = stories.proofPreview(project.revision);
      const painter = modelOption(models, "image", draft?.options.painter);
      if (!painter) throw new AppError(409, "MODEL_CHOICE_UNAVAILABLE", "绘影型号已不可用。");
      const attachments = preview.attachments.map(a => a.label);
      if (args.action === "proof_preview") {
        return { ...info, width: preview.width, height: preview.height, quality: preview.quality, attachments };
      }
      const refs = attachments.length ? "，发送参考图 " + attachments.map(label).join("、") : "，不带参考图";
      const replace = draft?.proof ? "，替换旧样片" + (draft.proof.asCover ? "并取消原封面选择" : "") : "";
      return approval(`向 ${service(painter)} 提交 ${label(info.title ?? "")} 草稿〔修订 ${project.revision}〕的封面描述${refs}，试画一张 ${preview.width}×${preview.height}〔${preview.quality}〕${replace}，可能计费。`,
        { revision: project.revision, painter, preview }, async current => {
          const result = await stories.proof(project.revision, current.toolCallId ?? randomUUID(), current.signal,
            preview.attachments.map(a => a.id));
          return projectInfo(result);
        });
    },
  });
}
