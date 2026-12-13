import path from "node:path";
import { modInstructions } from "../../extensions/nowadays-mod.mjs";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"];

/** 由工程池成员的可选参数推出 provider 注册与思考等级所需的最终值。 */
export function resolveModelSpec({ modelName, apiFlavor, maxTokens, contextWindow, thinkingLevel }) {
  // 两个 Google SDK 各自拼接路由前缀，只注册型号的最后一段。
  const modelId = apiFlavor === "google-generative-ai" || apiFlavor === "google-vertex"
    ? modelName.replace(/^(?:publishers\/google\/)?models\//, "") : modelName;
  const completions = apiFlavor === "openai-completions";
  const resolvedMaxTokens = Number.isInteger(maxTokens) && maxTokens >= 1024 && maxTokens <= 131072
    ? maxTokens : completions ? 16384 : 32768;
  const resolvedContextWindow = Number.isInteger(contextWindow) && contextWindow >= 8192 && contextWindow <= 2_000_000
    ? contextWindow : completions ? 128000 : 200000;
  const resolvedThinkingLevel = THINKING_LEVELS.includes(thinkingLevel) ? thinkingLevel : "off";
  return { modelId, maxTokens: resolvedMaxTokens, contextWindow: resolvedContextWindow,
    thinkingLevel: resolvedThinkingLevel, reasoning: resolvedThinkingLevel !== "off" };
}

export async function run(job, runtime) {
  const { prompt, cwd, baseUrl, lease, modelName, apiFlavor, agentDir, allowShell, maxTokens, contextWindow, thinkingLevel } = job;
  let session;
  try {
    const { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, ModelRuntime } =
      await import("@earendil-works/pi-coding-agent").catch(() => { throw Error("PI_SDK_UNAVAILABLE"); });
    const settingsManager = SettingsManager.inMemory({ cacheWarming: { mode: "off" }, retry: { enabled: false, provider: { maxRetries: 0 } } });
    const extensionFactories = [pi => {
      pi.on("before_agent_start", event => ({ systemPrompt: [event.systemPrompt,
        runtime.review ? "只读审查，不修改文件、不执行测试。" : modInstructions, runtime.instructions].join("\n") }));
    }];
    const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, extensionFactories,
      noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true });
    await loader.reload();
    if (loader.getExtensions().errors.length) throw new Error("PI_EXTENSION_LOAD_FAILED");
    const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
    const spec = resolveModelSpec({ modelName, apiFlavor, maxTokens, contextWindow, thinkingLevel });
    const provider = { baseUrl, apiKey: lease, api: apiFlavor,
      models: [{ id: spec.modelId, name: spec.modelId, reasoning: spec.reasoning, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: spec.contextWindow, maxTokens: spec.maxTokens }] };
    modelRuntime.registerProvider("nowadays", provider);
    ({ session } = await createAgentSession({ cwd, agentDir, modelRuntime, model: modelRuntime.getModel("nowadays", spec.modelId),
      customTools: runtime.tools, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd), thinkingLevel: spec.thinkingLevel,
      tools: [...runtime.tools.map(tool => tool.name), ...(!runtime.review && allowShell === true ? [process.platform === "win32" ? "powershell" : "bash"] : [])] }));
    await session.bindExtensions({});
    session.subscribe(event => {
      if (event.toolName === "powershell" || event.toolName === "bash") runtime.observe(event);
    });
    await session.prompt(prompt);
    const last = session.messages.at(-1);
    if (last?.role !== "assistant" || ["error", "aborted"].includes(last.stopReason)) throw new Error("PI_MODEL_FAILED");
    return { result: session.getLastAssistantText() ?? "" };
  } finally { session?.dispose(); }
}
