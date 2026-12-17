import assert from "node:assert/strict";
import test from "node:test";
import type { ExperienceReference } from "../../src/domain/experience-reference.js";
import { directAudience, experiencePermission, type ExperienceAudience } from "../../src/domain/experience-visibility.js";

const secret: ExperienceReference = {
  roleId:"a", evidenceId:"e", scope:{kind:"direct",windowId:"w",channel:"phone"}, sourceId:"m", sourceRevision:1,
  actorId:"player", recipientIds:["a"], witnessIds:["a","player"], occurredAt:"2026-12-01T00:00:00Z",
  contentHash:"h",status:"completed",
};
const group: ExperienceAudience = {actorId:"a", scope:{kind:"room",roomId:"room",revision:3},
  presentIds:["a","b","new"], recipientIds:["b"]};

test("私聊可影响私人判断，不能因点名获准在群聊公开，现场和短信共享本人原件", () => {
  assert.deepEqual(experiencePermission(secret,group), {mayKnow:true,mayUsePrivately:true,mayDisclose:false,disclosure:"none"});
  assert.equal(experiencePermission(secret,directAudience("a","other","scene")).disclosure,"verbatim");
  assert.equal(experiencePermission(secret,{...group,actorId:"b"}).mayKnow,false);
  assert.equal(experiencePermission({...secret,status:"revoked"},group).mayUsePrivately,false);
});

test("群聊按每一位实际在场者校验，旧镜像不能凭当前成员名单取得额外授权", () => {
  const room = {...secret, scope:group.scope, witnessIds:["a","b"],recipientIds:["b","new"]};
  assert.equal(experiencePermission(room,group).disclosure,"none");
  assert.equal(experiencePermission(room,{...group,presentIds:["a","b"]}).disclosure,"verbatim");
  assert.equal(experiencePermission({...room,witnessIds:[]},group).mayKnow,false);
  assert.equal(experiencePermission(room,{...group,presentIds:[]}).mayDisclose,false);
  assert.equal(experiencePermission(room,{...group,scope:{kind:"room",roomId:"other",revision:3},presentIds:["a","b"]}).mayDisclose,false);
});

test("角色独处自主经历可在直聊中向用户回忆分享，但对未授权群聊保持隔离", () => {
  const solo: ExperienceReference = {
    ...secret, scope: { kind: "autonomy", wakeId: "wake-1" }, actorId: "a", witnessIds: ["a"], recipientIds: [],
  };
  assert.equal(experiencePermission(solo, directAudience("a", "w2", "scene")).disclosure, "verbatim");
  assert.equal(experiencePermission(solo, group).disclosure, "none");
  assert.equal(experiencePermission({ ...solo, status: "revoked" }, directAudience("a", "w2", "scene")).mayKnow, false);
});
