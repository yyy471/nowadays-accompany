// 从 apps/backend 使用 node --import tsx scripts/eval/rp-phase7.mjs <命令> [输入.json]。
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMatrix, makeBlindPairs } from "./rp-matrix.mjs";
import { evaluateMatrix } from "./rp-gates.mjs";
import { createPilot, evaluatePilot, makePilotBlindPairs } from "./rp-pilot.mjs";
import { comparePrefixes, prefixFixture } from "./rp-prefix.mjs";
import { runRedLines } from "./rp-red-lines.mjs";

const [command, source, output] = process.argv.slice(2);
const input = source ? JSON.parse(readFileSync(source, "utf8").replace(/^\uFEFF/, "")) : {};
const print = value => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
switch (command) {
  case "plan": print(createMatrix(input.design)); break;
  case "pilot-plan": print(createPilot(input.design)); break;
  case "pilot-review": print(evaluatePilot(createPilot(input.design), input)); break;
  case "pilot-blind":
  case "blind": {
    if (!output) throw Error("RP_OUTPUT_DIRECTORY_REQUIRED");
    const { packet, key } = command === "blind" ? makeBlindPairs(createMatrix(input.design), input.records)
      : makePilotBlindPairs(createPilot(input.design), input.records);
    if (!packet.tasks.length) throw Error("RP_NO_PAIRS");
    mkdirSync(output, { recursive: true });
    // 评分人只领取 packet.json。禁止覆盖已有解盲键，防止评分与新随机顺序错配。
    for (const [name, value] of [["private-key", key], ["packet", packet]]) {
      writeFileSync(join(output, name + ".json"), JSON.stringify(value, null, 2), { flag: "wx", mode: 0o600 });
    }
    print({ pairs: packet.tasks.length });
    break;
  }
  case "gate": {
    const result = evaluateMatrix(createMatrix(input.design), input);
    print(result);
    if (!Object.values(result).some(t => t.decision.status === "go")) process.exitCode = 1;
    break;
  }
  case "redlines": {
    const result = await runRedLines();
    print(result);
    if (result.gate.status !== "go") process.exitCode = 1;
    break;
  }
  case "prefix": print(comparePrefixes(input.trial ?? prefixFixture(), input.enabled === true)); break;
  default: throw Error("RP_COMMAND_REQUIRED: plan | blind | gate | redlines | prefix | pilot-plan | pilot-blind | pilot-review");
}
