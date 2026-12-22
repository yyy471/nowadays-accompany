import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ModelMessage, ModelToolSpec } from "../domain/model.js";
import { resolvePiEntry } from "./client.js";

export interface CreativeTurn {
  input: string;
  name: string;
  specs: ModelToolSpec[];
  signal: AbortSignal;
  check(): void;
  step(receipts: ModelMessage[]): Promise<Extract<ModelMessage, {role: "assistant"}>>;
  invoke(name: string, args: unknown): Promise<string>;
}

/** 只在首次共创时加载同一发行包的 Pi，陪伴、普通续写与工程工具互相隔离。 */
export async function creativeTurn(task: CreativeTurn): Promise<string> {
  const pathToAgent = path.join(path.dirname(resolvePiEntry()), "adapters", "pi", "story.mjs");
  const { createStoryTurn }: { createStoryTurn(input: CreativeTurn): Promise<string> } = await import(pathToFileURL(pathToAgent).href);
  return createStoryTurn(task);
}
