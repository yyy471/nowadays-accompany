import type { RoleplayFrame } from "../roleplay-frame.js";
import type { ContextProvider } from "./provider.js";
import { capabilities, cardSupplement, exampleBoundary, identity } from "./identity.js";
import {
  directSession, performance, phoneSession, presetItems, privateSession, sceneSchema, sceneSession, stageInstructions,
} from "./session.js";
import {
  attire, channelEntry, continuity, currentInput, rollingSummary, sceneEntry, sceneState, stagePerformance,
  stageReference, stateAndClock,
} from "./turn.js";
import { autonomy, closing, task, taskPerformance } from "./activity.js";
import { experience, experienceBoundary, recall, turnGrounding } from "./evidence.js";
import { reminders } from "./reminders.js";
import { groupContext } from "./group-turn.js";

/** 只由能力、渠道和预设决定启用项，不按角色名或卡片文案注册分支。 */
export class ContextProviderFactory {
  create({ input, policy, projection, card, stage }: RoleplayFrame): ContextProvider[] {
    const providers: ContextProvider[] = [identity, capabilities];
    if (!policy.adminSeat) providers.push(exampleBoundary);

    if (input.autonomy || policy.exchange) providers.push(privateSession);
    else if (policy.phoneReply) providers.push(phoneSession);
    else {
      providers.push(sceneSession);
      if (policy.sceneFeatureActive) providers.push(sceneSchema);
      if (stage?.review && !policy.proseOnly) providers.push(stageInstructions);
      if (policy.hasOutfitTag || policy.hasSpriteOrVoiceTag || policy.hasPlaceTag) providers.push(performance);
    }
    if (policy.directCharacterReply) providers.push(directSession);
    if (policy.groupChat) providers.push(groupContext);
    providers.push(presetItems, rollingSummary);

    if (policy.roleplay && policy.guardrailsEnabled) providers.push(continuity);
    providers.push(stateAndClock);
    if (policy.sceneFeatureActive) providers.push(sceneState);
    if (projection.onDemandReference) providers.push(cardReference);
    const normalReply = !input.autonomy && !policy.exchange && !input.segmentHalt;
    const enteringScene = stage?.entering && normalReply && policy.roleplay && policy.sceneReply;
    if (stage?.entering && !enteringScene) providers.push(channelEntry);
    if (stage) providers.push(stageReference);
    providers.push(currentInput);
    if (input.taskBrief || input.continuation) providers.push(task);
    if (["task_return", "task_waiting", "task_failed"].includes(policy.presentationMode)) {
      providers.push(taskPerformance);
      if (stage && (!normalReply || !policy.roleplay)) providers.push(stagePerformance);
    }
    if (input.autonomy) providers.push(autonomy);
    providers.push(attire);
    if (policy.directCharacterReply && policy.roleplay && policy.antiOmniscience) providers.push(experience);
    providers.push(recall, closing);
    if (normalReply) {
      providers.push(reminders);
      const grounded = policy.roleplay && policy.directCharacterReply && policy.antiOmniscience;
      if (grounded) providers.push(turnGrounding);
      if (enteringScene) providers.push(sceneEntry);
      if (policy.roleplay && stage) providers.push(stagePerformance);
      if (grounded && (input.interval || input.accountSources?.length)) providers.push(experienceBoundary);
    }
    if (policy.directCharacterReply && policy.roleplay && card.supplement) providers.push(cardSupplement);
    return providers;
  }
}

const cardReference: ContextProvider = ({ projection }, draft) => {
  draft.add("turnRequired", "card.reference", "用户本轮请求的原卡材料", projection.onDemandReference ?? "");
};
