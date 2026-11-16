import { isAbsolute } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * T05 描述文件(通用适配器核心,GWT issue #5):声明式 harness 描述(YAML)+ schema 校验。
 * memoryProvider 为多记忆系统抽象预留字段(一期只实现 tdai)。
 * 安全模型(T05 审查 P1-3 裁决):外挂描述文件 = 信任其声明的写入路径——描述文件
 * 由用户/社区提供,加载方(T05/CLI)在 plan 文案中展示完整绝对目标路径,由人工确认
 * 后才写入;写入前按声明格式预解析既有目标(格式不符即抛错,不做格式转换)。
 * format 契约(T05 审查 P1-2):M1 显式只支持 json;其余格式(toml/yaml/env)立票。
 */
export type ChannelType = "proxy" | "hook+mcp" | "mcp" | "guide";

export interface ChannelWrite {
  file: string;
  format: ConfigFormat;
  anchor?: string;
}

export type ConfigFormat = "json" | "toml" | "yaml" | "env";

export interface ChannelSpec {
  type: ChannelType;
  protocol?: "anthropic-messages" | "openai-chat" | "openai-responses";
  /** proxy 通道的声明式写入(无此项=需代码钩子;外挂描述文件无钩子时降级) */
  write?: ChannelWrite;
  /** proxy 通道写入的键值模板(anchor 之下) */
  template?: Record<string, unknown>;
  /** mcp 通道注册信息 */
  mcpServers?: { file: string; serverName: string; url?: string };
}

export interface HarnessDescriptor {
  id: string;
  detect: { configFile: string };
  channels: ChannelSpec[];
  /** 多记忆系统预留(一期固定 tdai) */
  memoryProvider?: string;
  hooks?: Record<string, string>;
  /** 凭据提示(Q12 分档):内置 adapter 告知用户凭据谁填/填哪/防入库——CLI plan 输出 */
  credentialNote?: string;
  /** 硬约束文案(如 header 预选双家的 x-task-id 必填/x-conversation-id 手动更换)——plan 确认与 verify 提示 */
  hardNotes?: string[];
}

const CHANNEL_TYPES = new Set(["proxy", "hook+mcp", "mcp", "guide"]);

export function loadDescriptor(yamlText: string): HarnessDescriptor {
  // 空/非对象 YAML 文档 → 空对象,交由 validateDescriptor 报缺字段(不裸崩,审查 P2-4)
  const doc = (parseYaml(yamlText) ?? {}) as HarnessDescriptor;
  return doc;
}

export function validateDescriptor(d: HarnessDescriptor): string[] {
  const errors: string[] = [];
  if (!d || typeof d !== "object") return ["描述文件不是对象"];
  if (!d.id || typeof d.id !== "string") errors.push("缺少 id(harness 标识)");
  if (!Array.isArray(d.channels) || d.channels.length === 0) {
    errors.push("缺少 channels(通道声明,至少一项)");
  }
  if (!d.detect?.configFile) errors.push("缺少 detect.configFile");
  if (Array.isArray(d.channels)) {
    for (const ch of d.channels) {
      if (!CHANNEL_TYPES.has(ch.type)) {
        errors.push(`channel.type 非法: ${String(ch.type)}(允许 ${[...CHANNEL_TYPES].join("/")})`);
      }
      // format 契约(T05 审查 P1-2 立票,T08 兑现):json/yaml 两格式;其余仍拒绝
      if (ch.write && ch.write.format !== "json" && ch.write.format !== "yaml") {
        errors.push(
          `write.format 仅支持 json/yaml(${ch.write.format} 不在支持集)`,
        );
      }
      // 路径防护(T05 审查 P1-3):写入目标须绝对路径,plan 文案将展示完整路径供人工确认
      if (ch.write && !isAbsolute(ch.write.file)) {
        errors.push(`write.file 须为绝对路径: ${String(ch.write.file)}`);
      }
      if (ch.mcpServers && !isAbsolute(ch.mcpServers.file)) {
        errors.push(`mcpServers.file 须为绝对路径: ${String(ch.mcpServers.file)}`);
      }
    }
  }
  return errors;
}
