import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { mergeConfig } from "../config-writer/config-writer.js";
import { recordChange } from "../ledger/ledger.js";
import { probeProxy } from "../probe/probe.js";
import type { ChannelSpec, HarnessDescriptor } from "./descriptor.js";

/**
 * T05 描述文件引擎(通用适配器核心,GWT issue #5):
 * 六步 detect→scan→plan→apply→verify(→rollback 归 T03 账本)。
 * - 通道选择:按声明顺序取首个「可执行」通道;proxy 通道无 write 且无钩子 =
 *   外挂描述文件不可执行 → 自动降级下一通道并明示(降级不静默)
 * - **全通道不可执行(T05 审查 P1-1)**:plan 结果带 unexecutable 显式标记;
 *   apply 直接抛错——不空转假成功
 * - format 契约(P1-2):M1 仅 json(校验在 descriptor 层);引擎侧按声明格式
 *   预解析既有目标,格式不符即抛错,不做静默格式转换
 * - 幂等:配置已含目标值 → scanReused=true,changes=[],账本幂等重放留痕
 * - keys:本次写入叶子键(点分自根绝对路径)记入账本——T02 审查交接,供 guardKeys
 */
export interface EngineOptions {
  /** 预留接线字段(T05b CLI 层使用) */
  workDir: string;
  ledgerPath: string;
  /** 探针注入(测试 stub / 真探针),不真连网络 */
  probe?: (opts: { baseUrl: string }) => Promise<{ ok: boolean; detail: string }>;
  mode: "plan" | "apply";
}

export interface PlanChange {
  file: string;
  anchor?: string;
  patch: Record<string, unknown>;
}

export interface EngineResult {
  descriptorId: string;
  /** detect 步结果:声明的配置文件是否存在(T05 审查 P2-1,六步之首入结果) */
  configFileFound: boolean;
  selectedChannel: ChannelSpec;
  degradedFrom?: string;
  degradeNotice?: string;
  /** 全通道不可执行时的显式标记(此时 changes=[] 且 apply 会抛错) */
  unexecutable?: true;
  changes: PlanChange[];
  /** apply 模式:账本事务 id(scanReused 时为幂等重放事务;unexecutable 时缺省) */
  txId?: string | null;
  verify?: { ok: boolean; detail: string };
  scanReused: boolean;
}

/** 提取 patch 的叶子键(点分路径,加 anchor 前缀=自根绝对路径)。 */
function flattenKeys(obj: Record<string, unknown>, prefix: string): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const full = prefix ? `${prefix}.${k}` : k;
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      out.push(...flattenKeys(v as Record<string, unknown>, full));
    } else {
      out.push(full);
    }
  }
  return out;
}

function channelExecutable(ch: ChannelSpec): boolean {
  if (ch.type === "proxy") return !!ch.write;
  if (ch.type === "mcp") return !!ch.mcpServers;
  return false; // guide/hook+mcp 无声明式写入,视为不可执行(降级)
}

function selectChannel(
  channels: ChannelSpec[],
): { selected: ChannelSpec; degradedFrom?: string; degradeNotice?: string } {
  const preferred = channels[0];
  const selected = channels.find((c) => channelExecutable(c)) ?? preferred;
  if (preferred && selected !== preferred) {
    return {
      selected,
      degradedFrom: preferred.type,
      degradeNotice: `${preferred.type} 通道缺声明式写入锚点(需代码钩子),已降级至 ${selected.type} 通道并明示`,
    };
  }
  return { selected };
}

/** 嵌套感知的值比较(T05 审查 P2-6:键序无关,替代 JSON.stringify 字符串比较)。 */
function valueEquals(a: unknown, b: unknown): boolean {
  if (typeof a === "object" && a !== null && typeof b === "object" && b !== null) {
    const ka = Object.keys(a as object).sort();
    const kb = Object.keys(b as object).sort();
    if (ka.join(",") !== kb.join(",")) return false;
    const bb = b as Record<string, unknown>;
    return ka.every((k) =>
      valueEquals((a as Record<string, unknown>)[k], bb[k]),
    );
  }
  return a === b;
}

function deepEqualTarget(
  current: Record<string, unknown>,
  anchor: string | undefined,
  patch: Record<string, unknown>,
): boolean {
  let cur = current;
  if (anchor) {
    for (const seg of anchor.split(".")) {
      const next = cur[seg];
      if (typeof next !== "object" || next === null) return false;
      cur = next as Record<string, unknown>;
    }
  }
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in cur)) return false;
    if (!valueEquals(cur[k], v)) return false;
  }
  return true;
}

export async function runEngine(
  d: HarnessDescriptor,
  opts: EngineOptions,
): Promise<EngineResult> {
  const configFile = d.detect.configFile;
  const configFileFound = existsSync(configFile); // detect 步结果入返回(T05 审查 P2-1)

  const { selected, degradedFrom, degradeNotice } = selectChannel(d.channels);
  const changes: PlanChange[] = [];
  let keys: string[] = [];
  let unexecutable: true | undefined;

  if (!channelExecutable(selected)) {
    // 全通道不可执行(T05 审查 P1-1):显式标记,不静默空产出
    unexecutable = true;
  } else if (selected.type === "proxy" && selected.write) {
    const w = selected.write;
    const patch = { ...(selected.template ?? {}) };
    changes.push({ file: w.file, anchor: w.anchor, patch });
    keys = flattenKeys(patch, w.anchor ?? "");
  } else if (selected.type === "mcp" && selected.mcpServers) {
    const m = selected.mcpServers;
    const patch = {
      mcpServers: { [m.serverName]: { url: m.url ?? "http://127.0.0.1:8420/mcp" } },
    };
    changes.push({ file: m.file, patch });
    keys = flattenKeys(patch, "");
  }

  // scan 幂等判定(仅单变更路径,changes 恒 ≤1——审查 P2-3 断言防线)
  let scanReused = false;
  if (changes.length === 1 && existsSync(changes[0].file)) {
    const cur = JSON.parse(readFileSync(changes[0].file, "utf-8")) as Record<string, unknown>;
    scanReused = deepEqualTarget(cur, changes[0].anchor, changes[0].patch);
  }

  if (opts.mode === "plan") {
    return {
      descriptorId: d.id,
      configFileFound,
      selectedChannel: selected,
      ...(degradedFrom ? { degradedFrom, degradeNotice } : {}),
      ...(unexecutable ? { unexecutable } : {}),
      changes,
      scanReused,
    };
  }

  // apply:全通道不可执行 → 抛错,不空转假成功(P1-1)
  if (unexecutable) {
    throw new Error(
      `所有通道均不可执行(harness ${d.id}):各通道缺声明式写入锚点且无代码钩子,无法接入;请检查描述文件 channels 声明`,
    );
  }

  // apply:逐变更写入(经 T02 写入器+T03 账本),scanReused 时幂等重放(写相同内容留痕)
  let txId: string | null = null;
  let verify: EngineResult["verify"];
  for (const change of changes) {
    // 预解析既有目标(P1-3 显式策略):格式不符即抛错,不做静默格式转换
    if (!existsSync(change.file)) {
      mkdirSync(dirname(change.file), { recursive: true });
    }
    const current = existsSync(change.file)
      ? (JSON.parse(readFileSync(change.file, "utf-8")) as Record<string, unknown>)
      : {};
    const merged = mergeConfig("json", JSON.stringify(current), change.patch, {
      anchor: change.anchor,
    });
    const tx = recordChange(change.file, merged, {
      ledgerPath: opts.ledgerPath,
      tool: "T05-engine",
      keys,
    });
    txId = tx.txId;
  }

  // verify:proxy 通道探 baseUrl;mcp 通道解析注册文件断言 serverName 键存在(审查 P2-7)
  const firstChange = changes[0];
  if (firstChange) {
    if (selected.type === "proxy") {
      const probe =
        opts.probe ??
        (async (o: { baseUrl: string }) =>
          probeProxy({ baseUrl: o.baseUrl, timeoutMs: 3000 }));
      const baseUrl = String(
        (firstChange.patch as { baseUrl?: string }).baseUrl ?? "http://127.0.0.1:8420",
      );
      verify = await probe({ baseUrl });
    } else if (selected.mcpServers) {
      const registered = existsSync(firstChange.file)
        ? (JSON.parse(readFileSync(firstChange.file, "utf-8")) as Record<string, unknown>)
        : {};
      const ok = Boolean(
        (registered.mcpServers as Record<string, unknown> | undefined)?.[
          selected.mcpServers.serverName
        ],
      );
      verify = { ok, detail: ok ? "mcp 注册键存在" : "mcp 注册键缺失" };
    }
  }

  return {
    descriptorId: d.id,
    configFileFound,
    selectedChannel: selected,
    ...(degradedFrom ? { degradedFrom, degradeNotice } : {}),
    changes: scanReused ? [] : changes,
    txId,
    verify,
    scanReused,
  };
}
