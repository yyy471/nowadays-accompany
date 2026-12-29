import { agreementText } from "../../../../domain/scene-agreement.js";
import { agreementSchema, extractedPatch, type SceneExtractionInput, type SceneExtractionResult } from "./contract.js";
import { turnSources } from "./prompt.js";

/** 保持原场记补丁白名单。只有现场重新核过的约定可以额外写入关系字段。 */
export function checkedExtraction(input: SceneExtractionInput, result: SceneExtractionResult) {
  const patch = result.patch;
  const dynamics = patch?.relationshipAndTone?.relationshipDynamics;
  if (dynamics === undefined || !patch) return extractedPatch.safeParse(patch).data;
  const agreement = agreementSchema.safeParse(result.agreement).data;
  const sources = turnSources(input);
  if (!agreement || !sources || dynamics !== agreementText({ ...input, reply: sources.get("R1")!,
    previous: input.scene.relationshipAndTone.relationshipDynamics }, agreement)) return;
  const { relationshipDynamics: _terms, ...rest } = patch.relationshipAndTone!;
  const verified = extractedPatch.safeParse({ ...patch, relationshipAndTone: Object.keys(rest).length ? rest : undefined });
  if (verified.success) return { ...verified.data, relationshipAndTone: { ...verified.data.relationshipAndTone, relationshipDynamics: dynamics } };
}
