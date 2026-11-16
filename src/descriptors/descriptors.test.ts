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
  it("GWT: 内置清单含 claude-code/codebuddy/workbuddy 三家(T08 追加 hermes/openclaw 后为五家)", () => {
    expect([...BUILT_IN_IDS].sort()).toEqual([
      "claude-code",
      "codebuddy",
      "hermes",
      "openclaw",
      "workbuddy",
    ]);
    expect(listBuiltIn().map((d) => d.id).sort()).toEqual([
      "claude-code",
      "codebuddy",
      "hermes",
      "openclaw",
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
    const { d, cfg, ledger } = sandbox("codebuddy");
    // 清前序用例残留(guardKeys 接入后,残留的非模板值会触发冲突而非覆盖)
    writeFileSync(cfg, JSON.stringify({}), "utf-8");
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

describe("T08 header 预选双家(issue #8,hermes/openclaw)", () => {
  it("仲裁写回: 两家 protocol=anthropic-messages(源码三层证据:白名单:59-60+hermes.ts:22-24 自订正+openclaw.ts:6-7)", () => {
    expect(getBuiltIn("hermes").channels[0]?.protocol).toBe("anthropic-messages");
    expect(getBuiltIn("openclaw").channels[0]?.protocol).toBe("anthropic-messages");
  });

  it("hermes 形态(文档实证): format=yaml+锚点 model+default_headers 四 header(patch 为锚内内容,不带壳)", () => {
    const d = getBuiltIn("hermes");
    expect(validateDescriptor(d)).toEqual([]);
    const ch = d.channels[0] as {
      write?: { file: string; format: string; anchor?: string };
      template?: Record<string, unknown>;
    };
    expect(ch.write?.format).toBe("yaml");
    expect(ch.write?.anchor).toBe("model");
    // T07 实证同型坑:anchor 下钻后 patch 须为锚内内容(不带 model 壳)
    const headers = ((ch.template ?? {}).default_headers ?? {}) as Record<string, string>;
    expect((ch.template ?? {}).base_url).toBeTruthy();
    for (const h of ["x-team-id", "x-agent-id", "x-task-id", "x-conversation-id"]) {
      expect(headers[h], `hermes header ${h}`).toBeTruthy();
    }
  });

  it("openclaw 形态(文档实证): JSON 深锚点 models.providers.memory-proxy+headers 四 header", () => {
    const d = getBuiltIn("openclaw");
    expect(validateDescriptor(d)).toEqual([]);
    const ch = d.channels[0] as {
      write?: { format: string; anchor?: string };
      template?: Record<string, unknown>;
    };
    expect(ch.write?.format).toBe("json");
    expect(ch.write?.anchor).toBe("models.providers.memory-proxy");
    const tpl = (ch.template as Record<string, unknown>) ?? {};
    expect(tpl.api).toBe("openai-completions");
    const headers = (tpl.headers ?? {}) as Record<string, string>;
    for (const h of ["x-team-id", "x-agent-id", "x-task-id", "x-conversation-id"]) {
      expect(headers[h], `openclaw header ${h}`).toBeTruthy();
    }
  });

  it("硬约束文案(票面: plan 确认与 verify 提示): x-task-id 必填+x-conversation-id 手动更换", () => {
    for (const id of ["hermes", "openclaw"] as const) {
      const notes = getBuiltIn(id).hardNotes ?? [];
      expect(notes.join("|"), id).toContain("x-task-id");
      expect(notes.join("|"), id).toContain("必填");
      expect(notes.join("|"), id).toContain("x-conversation-id");
      expect(notes.join("|"), id).toContain("手动");
    }
  });

  it("凭据分档: sk-mem- user_key 明文落盘档→三件套文案(明文+不入库+不持有)", () => {
    for (const id of ["hermes", "openclaw"] as const) {
      const note = getBuiltIn(id).credentialNote ?? "";
      expect(note).toContain("明文");
      expect(note).not.toMatch(/sk-mem-[A-Za-z0-9]{8,}/); // 无真实凭据字面量
    }
  });

  it("GWT: 两家 fixture 矩阵——hermes yaml 幂等+损坏 yaml 中文报错;openclaw JSON 深锚点幂等", async () => {
    let tmp = mkdtempSync(join(tmpdir(), "tdai-t08-"));
    try {
      // hermes yaml 幂等:模板内容写入→scanReused
      const d = getBuiltIn("hermes");
      const cfg = join(tmp, "config.yaml");
      const ch = d.channels[0] as {
        write?: { file: string; format?: string; anchor?: string };
        template?: Record<string, unknown>;
      };
      ch.write!.file = cfg;
      d.detect.configFile = cfg;
      const tpl: Record<string, unknown> = ch.template ?? {};
      const yaml = stringify({ model: { ...tpl }, other: "keep" });
      writeFileSync(cfg, yaml, "utf-8");
      const r1 = await runEngine(d, { workDir: tmp, ledgerPath: join(tmp, "l.json"), mode: "plan" });
      expect(r1.scanReused).toBe(true);

      // 损坏 yaml → 中文报错不覆盖
      writeFileSync(cfg, "model:\n  broken: [unclosed", "utf-8");
      await expect(
        runEngine(d, { workDir: tmp, ledgerPath: join(tmp, "l.json"), mode: "plan" }),
      ).rejects.toThrow(/解析失败.*底层:/s);
      expect(readFileSync(cfg, "utf-8")).toContain("broken");

      // openclaw JSON 深锚点幂等(同值+其他键)
      const d2 = getBuiltIn("openclaw");
      const cfg2 = join(tmp, "openclaw.json");
      const ch2 = d2.channels[0] as { write?: { file: string; format?: string; anchor?: string }; template?: Record<string, unknown> };
      ch2.write!.file = cfg2;
      d2.detect.configFile = cfg2;
      const tpl2: Record<string, unknown> = ch2.template ?? {};
      writeFileSync(
        cfg2,
        JSON.stringify({
          models: { mode: "merge", providers: { "memory-proxy": { ...tpl2 } } },
          extra: "keep",
        }),
        "utf-8",
      );
      const r2 = await runEngine(d2, { workDir: tmp, ledgerPath: join(tmp, "l2.json"), mode: "plan" });
      expect(r2.scanReused).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("审查 P1-1: 用户已填真实值后复跑 apply → guardKeys 冲突拒绝(不静默打回占位符)", async () => {
    const tmp2 = mkdtempSync(join(tmpdir(), "tdai-t08-guard-"));
    try {
      const d = getBuiltIn("hermes");
      const cfg = join(tmp2, "config.yaml");
      const ch = d.channels[0] as {
        write?: { file: string; anchor?: string };
        template?: Record<string, unknown>;
      };
      ch.write!.file = cfg;
      d.detect.configFile = cfg;
      const tpl = ch.template ?? {};
      // 用户已按占位符填入真实值(手工编辑是官方设计的工作流)
      const userYaml = stringify({
        model: {
          ...(tpl as Record<string, object>),
          default_headers: {
            "x-team-id": "team-real-123",
            "x-agent-id": "agent-real-456",
            "x-task-id": "task-real-789",
            "x-conversation-id": "conv-20261117",
          },
        },
        other: "keep",
      });
      writeFileSync(cfg, userYaml, "utf-8");
      await expect(
        runEngine(d, { workDir: tmp2, ledgerPath: join(tmp2, "l.json"), mode: "apply" }),
      ).rejects.toThrow(/冲突|guard/);
      // 文件未被静默覆盖
      expect(readFileSync(cfg, "utf-8")).toContain("team-real-123");
    } finally {
      rmSync(tmp2, { recursive: true, force: true });
    }
  });

  it("审查 P2-4: 非映射 yaml(空文件/顶层标量)→ 中文报错或新建语义,不英文崩溃", async () => {
    const tmp3 = mkdtempSync(join(tmpdir(), "tdai-t08-yaml-"));
    try {
      const d = getBuiltIn("hermes");
      const cfg = join(tmp3, "config.yaml");
      const ch = d.channels[0] as { write?: { file: string; anchor?: string } };
      ch.write!.file = cfg;
      d.detect.configFile = cfg;
      // 空文件 → 新建语义(plan 可走,apply 写入完整内容)
      writeFileSync(cfg, "", "utf-8");
      const r = await runEngine(d, { workDir: tmp3, ledgerPath: join(tmp3, "l.json"), mode: "plan" });
      expect(r.configFileFound).toBe(true);
      // 顶层标量 → 中文结构报错
      writeFileSync(cfg, "just-a-scalar", "utf-8");
      await expect(
        runEngine(d, { workDir: tmp3, ledgerPath: join(tmp3, "l.json"), mode: "plan" }),
      ).rejects.toThrow(/顶层不是映射/);
    } finally {
      rmSync(tmp3, { recursive: true, force: true });
    }
  });

  it("审查 P2-5: hermes verify 探针收到实际接入 URL(含 base_url snake_case 提取)", async () => {
    const tmp4 = mkdtempSync(join(tmpdir(), "tdai-t08-v-"));
    try {
      const d = getBuiltIn("hermes");
      const cfg = join(tmp4, "config.yaml");
      const ch = d.channels[0] as { write?: { file: string; anchor?: string } };
      ch.write!.file = cfg;
      d.detect.configFile = cfg;
      let got = "";
      const applied = await runEngine(d, {
        workDir: tmp4,
        ledgerPath: join(tmp4, "l.json"),
        mode: "apply",
        probe: async (o: { baseUrl: string }) => {
          got = o.baseUrl;
          return { ok: true, detail: "stub" };
        },
      });
      expect(applied.verify?.ok).toBe(true);
      expect(got).toContain("/hermes/");
    } finally {
      rmSync(tmp4, { recursive: true, force: true });
    }
  });

  it("票面验收(沙箱 e2e 三态): 两家 apply→verify(stub)→rollback 逐字节还原", async () => {
    const tmp5 = mkdtempSync(join(tmpdir(), "tdai-t08-e2e-"));
    try {
      const { rollback } = await import("../ledger/ledger.js");
      for (const id of ["hermes", "openclaw"] as const) {
        const d = getBuiltIn(id);
        const cfg = join(tmp5, `${id}-cfg`);
        const ch = d.channels[0] as { write?: { file: string; anchor?: string; format?: string } };
        ch.write!.file = cfg;
        d.detect.configFile = cfg;
        writeFileSync(cfg, ch.write!.format === "yaml" ? "other: keep\n" : JSON.stringify({ other: "keep" }), "utf-8");
        const before = readFileSync(cfg, "utf-8");
        const applied = await runEngine(d, {
          workDir: tmp5,
          ledgerPath: join(tmp5, `${id}-ledger.json`),
          mode: "apply",
          probe: async () => ({ ok: true, detail: "stub" }),
        });
        expect(applied.txId, id).toBeTruthy();
        expect(applied.verify?.ok, id).toBe(true);
        expect(readFileSync(cfg, "utf-8"), id).not.toBe(before);
        rollback(applied.txId as string, { ledgerPath: join(tmp5, `${id}-ledger.json`) });
        expect(readFileSync(cfg, "utf-8"), `${id} rollback`).toBe(before);
      }
    } finally {
      rmSync(tmp5, { recursive: true, force: true });
    }
  });
});

function isAbs(p: string): boolean {
  // 跨平台绝对性:posix 形态两端皆真;win 盘符形态仅 win 真(内置路径运行时由 homedir 生成,两端皆真)
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("\\\\");
}
