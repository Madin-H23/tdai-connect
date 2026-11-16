import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { listBuiltIn, getBuiltIn, BUILT_IN_IDS } from "./index.js";
import { validateDescriptor, loadDescriptor } from "../engine/descriptor.js";
import { runEngine } from "../engine/engine.js";

/**
 * T07 纯 JSON 配置三家 adapter(issue #7,GWT):
 * 内置描述文件以 TS 模块交付(运行时展开 homedir——静态 yaml 无法表达平台相关
 * 绝对路径,T05b gemini-cli 示例已实证路径平台语义坑);schema 校验复用 T05。
 * 官方形态取证(白名单 supported-agents.ts:45-48 + setup-claude-code.sh):
 * - claude-code: anthropic 协议;~/.claude/settings.json 写 env.ANTHROPIC_BASE_URL
 *   + env.ANTHROPIC_CUSTOM_HEADERS(header token 形态,官方 setup 脚本实证)
 * - codebuddy: openai-chat 协议
 * - workbuddy: openai-responses 协议(票面:模板按实写)
 */

describe("T07 内置描述文件注册表(index.ts)", () => {
  it("GWT: 内置清单含 claude-code/codebuddy/workbuddy 三家", () => {
    expect([...BUILT_IN_IDS].sort()).toEqual(["claude-code", "codebuddy", "workbuddy"]);
    expect(listBuiltIn().map((d) => d.id).sort()).toEqual([
      "claude-code",
      "codebuddy",
      "workbuddy",
    ]);
  });

  it("GWT: 每家 loadDescriptor+validateDescriptor 零错误且写入目标为运行时绝对路径", () => {
    for (const id of BUILT_IN_IDS) {
      const d = getBuiltIn(id);
      expect(validateDescriptor(d), `${id} schema 校验`).toEqual([]);
      for (const ch of d.channels) {
        if (ch.write) expect(isAbs(ch.write.file), `${id} write.file`).toBe(true);
        if (ch.mcpServers) expect(isAbs(ch.mcpServers.file), `${id} mcp.file`).toBe(true);
      }
    }
  });

  it("票面 GWT: 协议逐家断言(claude-code=anthropic-messages/codebuddy=openai-chat/workbuddy=openai-responses)", () => {
    expect(getBuiltIn("claude-code").channels[0]?.protocol).toBe("anthropic-messages");
    expect(getBuiltIn("codebuddy").channels[0]?.protocol).toBe("openai-chat");
    expect(getBuiltIn("workbuddy").channels[0]?.protocol).toBe("openai-responses");
  });

  it("官方形态对齐+Q12: 模板写 env.ANTHROPIC_BASE_URL,凭据键(CUSTOM_HEADERS 含 token)不进模板且由 CLI 文案明示补填", () => {
    const d = getBuiltIn("claude-code");
    const ch = d.channels[0] as {
      write?: { file: string; anchor?: string };
      template?: Record<string, unknown>;
    };
    const json = JSON.stringify(ch.template ?? {});
    expect(json).toContain("ANTHROPIC_BASE_URL");
    // Q12 有 env 机制档:CLI 不持有凭据——内置模板无 token 字面量/凭据键
    expect(json).not.toContain("ANTHROPIC_CUSTOM_HEADERS");
    expect(json).not.toMatch(/sk-|token/i);
    // 合并形态:patch 自带 env 壳顶层合并(T02 anchor 语义=写入 anchor 之下,设 anchor 会双层嵌套,测试实证)
    expect(ch.write?.anchor).toBeUndefined();
  });

  it("未知 id 明确报错中文", () => {
    expect(() => getBuiltIn("nope")).toThrow(/未内置/);
  });
});

describe("T07 三家 fixture 矩阵(引擎 plan/apply 全行为,票面验收)", () => {
  let tmp = "";
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "tdai-connect-t07-"));
  });
  afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** 用临时目录覆盖描述文件的 detect/写入目标(沙箱:不触真实用户配置)。 */
  function sandbox(id: string, preexisting?: string): { d: ReturnType<typeof getBuiltIn>; cfg: string; ledger: string } {
    const d = getBuiltIn(id);
    const cfg = join(tmp, `${id}-settings.json`);
    if (preexisting !== undefined) writeFileSync(cfg, preexisting, "utf-8");
    const ch = d.channels[0] as { write?: { file: string } };
    if (ch.write) ch.write.file = cfg;
    d.detect.configFile = cfg;
    return { d, cfg, ledger: join(tmp, `${id}-ledger.json`) };
  }

  it("GWT: 未配置 → apply 新建写入(configFileFound=false→写后存在)", async () => {
    const { d, cfg, ledger } = sandbox("claude-code");
    const plan = await runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "plan" });
    expect(plan.configFileFound).toBe(false);
    const applied = await runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "apply" });
    expect(applied.txId).toBeTruthy();
    const after = JSON.parse(readFileSync(cfg, "utf-8")) as { env?: Record<string, string> };
    expect(after.env?.ANTHROPIC_BASE_URL).toBeTruthy();
  });

  it("GWT: 已配置幂等 → scanReused 不重复写(changes=[])", async () => {
    const { d, cfg, ledger } = sandbox("codebuddy");
    const ch = d.channels[0] as { write?: { file: string }; template?: Record<string, unknown> };
    const tpl = ch.template ?? {};
    writeFileSync(cfg, JSON.stringify({ ...tpl, apiKey: "k" }), "utf-8");
    const r = await runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "plan" });
    expect(r.scanReused).toBe(true);
    expect(r.changes).toEqual([]);
  });

  it("审查 P1-1 回归: claude-code 同值+其他 env 键(真实形态)→ 幂等不谎报变更", async () => {
    const { d, cfg, ledger } = sandbox("claude-code");
    const ch = d.channels[0] as { write?: { file: string }; template?: Record<string, unknown> };
    const tpl = ch.template ?? {};
    // 真实用户 env 必含其他键(T07 审查 NEG4 实证:旧实现要求整棵子树键集全等→谎报)
    writeFileSync(
      cfg,
      JSON.stringify({ env: { ...(tpl as { env: object }).env, OTHER: "1", MINE: "2" }, userKey: "x" }),
      "utf-8",
    );
    const r = await runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "plan" });
    expect(r.scanReused).toBe(true);
    expect(r.changes).toEqual([]);
  });

  it("审查 P1-1 反向: 同键不同值 → scanReused=false 且 changes 非空(防幂等判定恒真假绿)", async () => {
    const { d, cfg, ledger } = sandbox("codebuddy");
    const ch = d.channels[0] as { write?: { file: string }; template?: Record<string, unknown> };
    const tpl = ch.template ?? {};
    writeFileSync(cfg, JSON.stringify({ ...tpl, baseURL: "http://127.0.0.1:9999/other/val" }), "utf-8");
    const r = await runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "plan" });
    expect(r.scanReused).toBe(false);
    expect(r.changes.length).toBe(1);
  });

  it("GWT(损坏输入): 损坏 JSON → apply 抛中文错且不静默覆盖", async () => {
    const { d, cfg, ledger } = sandbox("claude-code", "{broken-json!!");
    await expect(
      runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "apply" }),
    ).rejects.toThrow(/配置文件 JSON 解析失败|损坏/);
    expect(readFileSync(cfg, "utf-8")).toBe("{broken-json!!");
  });

  it("审查 P2-7: plan 模式损坏配置 → 同样中文报错(含底层定位)且不写盘", async () => {
    const { d, cfg, ledger } = sandbox("workbuddy", "{broken!!");
    await expect(
      runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "plan" }),
    ).rejects.toThrow(/解析失败.*底层:/s);
    expect(readFileSync(cfg, "utf-8")).toBe("{broken!!");
  });

  it("审查 P2-1: verify 探针收到 harness 实际接入 URL(非恒探根)", async () => {
    const { d, ledger } = sandbox("codebuddy");
    let got = "";
    const applied = await runEngine(d, {
      workDir: tmp,
      ledgerPath: ledger,
      mode: "apply",
      probe: async (o: { baseUrl: string }) => {
        got = o.baseUrl;
        return { ok: true, detail: "stub" };
      },
    });
    expect(applied.verify?.ok).toBe(true);
    expect(got).toContain("/codebuddy/");
  });

  it("GWT(非默认输入): 既有配置含其他键 → 深合并保留不误删(三家抽两家)", async () => {
    for (const id of ["claude-code", "workbuddy"] as const) {
      const { d, cfg, ledger } = sandbox(id, JSON.stringify({ userKey: "keep", env: { MINE: "1" } }));
      await runEngine(d, { workDir: tmp, ledgerPath: ledger, mode: "apply" });
      const after = JSON.parse(readFileSync(cfg, "utf-8")) as Record<string, unknown>;
      expect(after.userKey, id).toBe("keep");
      expect((after.env as Record<string, unknown>)?.MINE, id).toBe("1");
    }
  });

  it("沙箱 e2e 三态: connect apply→verify(probe stub)→rollback 逐字节还原(票面验收)", async () => {
    const { d, cfg, ledger } = sandbox("codebuddy", JSON.stringify({ apiKey: "k" }));
    const before = readFileSync(cfg, "utf-8");
    // verify 用 stub 探针(沙箱不真连网络)
    const applied = await runEngine(d, {
      workDir: tmp,
      ledgerPath: ledger,
      mode: "apply",
      probe: async () => ({ ok: true, detail: "stub" }),
    });
    expect(applied.verify?.ok).toBe(true);
    expect(readFileSync(cfg, "utf-8")).not.toBe(before);
    const { rollback } = await import("../ledger/ledger.js");
    rollback(applied.txId as string, { ledgerPath: ledger });
    expect(readFileSync(cfg, "utf-8")).toBe(before);
  });

  it("票面 GWT: workbuddy 模板协议字段=openai-responses 且对象→YAML→loadDescriptor 往返一致", () => {
    const d = getBuiltIn("workbuddy");
    const doc = loadDescriptor(stringify(d));
    expect(doc.channels[0]?.protocol).toBe("openai-responses");
    expect(validateDescriptor(doc)).toEqual([]);
  });
});

function isAbs(p: string): boolean {
  // 跨平台绝对性:posix 形态两端皆真;win 盘符形态仅 win 真(内置路径运行时由 homedir 生成,两端皆真)
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
}
