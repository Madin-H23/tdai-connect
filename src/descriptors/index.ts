/**
 * T07 内置描述文件注册表(issue #7):三家工厂+查询 API。
 * 设计(run38 定账):内置描述以 TS 模块交付——路径运行时由 homedir 展开,
 * 静态 yaml 无法表达平台相关绝对路径(T05b gemini-cli 示例已实证平台语义坑)。
 *
 * 形态依据与待考证(留账):
 * - claude-code:官方 setup-claude-code.sh 实证(settings.json env 双键)——
 *   本模板只写 ANTHROPIC_BASE_URL;tdai 用户 token(header X-Tdai-User-Token)
 *   由用户补填 ANTHROPIC_CUSTOM_HEADERS(Q12 有 env 机制档:CLI 不持有凭据,
 *   内置模板无明文——测试机械断言)。plan 文案明示凭据补填步骤。
 * - codebuddy / workbuddy:白名单协议实证(supported-agents.ts:46/48),但
 *   **配置文件路径与键形状无官方脚本可证**——按协议标准形态给惯例路径,
 *   T11(qwen-code 伪装依赖 codebuddy 模板)落地前须官方取证补正(挂 issue #7)。
 */
import { join } from "node:path";
import { homedir } from "node:os";
import type { HarnessDescriptor } from "../engine/descriptor.js";
import { claudeCodeDescriptor } from "./claude-code.js";
import { codebuddyDescriptor } from "./codebuddy.js";
import { workbuddyDescriptor } from "./workbuddy.js";

export const BUILT_IN_IDS = ["claude-code", "codebuddy", "workbuddy"] as const;

export type BuiltInId = (typeof BUILT_IN_IDS)[number];

const FACTORIES: Record<BuiltInId, () => HarnessDescriptor> = {
  "claude-code": claudeCodeDescriptor,
  codebuddy: codebuddyDescriptor,
  workbuddy: workbuddyDescriptor,
};

/** 内置清单(每次调用返回新鲜对象,防调用方改动污染注册表)。 */
export function listBuiltIn(): HarnessDescriptor[] {
  return BUILT_IN_IDS.map((id) => FACTORIES[id]());
}

export function getBuiltIn(id: string): HarnessDescriptor {
  const factory = (FACTORIES as Record<string, (() => HarnessDescriptor) | undefined>)[id];
  if (!factory) {
    throw new Error(
      `未内置 harness「${id}」(内置清单:${BUILT_IN_IDS.join("/")});外挂描述文件路径须以 .yaml/.yml 结尾(connect <路径>),或用 --new 生成草稿`,
    );
  }
  return factory();
}

/** 内置 proxy 接入 URL(官方 parseProxyUrl 内核形态 <base>/<client>/<instance>)。 */
export function builtInProxyUrl(client: BuiltInId, instance: string, base = "http://127.0.0.1:8420"): string {
  return `${base.replace(/\/+$/, "")}/${client}/${instance}`;
}

export const userHome = (): string => homedir();
export const joinHome = (...p: string[]): string => join(homedir(), ...p);
