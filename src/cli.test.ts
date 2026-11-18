import { describe, it, expect, vi, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, buildProgram, COMMANDS } from "./cli.js";

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * 输出通道实测(审查订正):commander 的 help/version 走 process.stdout.write,
 * 英文错误横幅已被 configureOutput 静默(不应再有 stderr.write 泄漏),
 * 本工具的中文错误统一走 console.error(vitest 接管 console 后须 spy console 本身)。
 */
function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  // vitest 接管 console:console.log 不直通 process.stdout.write(T01 stderr 教训对称),
  // 业务输出走 console.log 须 spy console 本身
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(" "));
  });
  return out;
}

function captureStderr(): { consoleErr: string[]; rawWrite: string[] } {
  const consoleErr: string[] = [];
  const rawWrite: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    consoleErr.push(args.join(" "));
  });
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    rawWrite.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { consoleErr, rawWrite };
}

describe("T01 CLI 骨架", () => {
  it("GWT: Given --help When 运行 Then 按命令行列出全部六命令且退出码 0", async () => {
    const out = captureStdout();
    const code = await run(["--help"]);
    const text = out.join("");
    expect(code).toBe(0);
    // 强断言:按命令行匹配(连接号裸词),排除 program description 恰好含 connect/adapt 的巧合
    for (const c of COMMANDS) expect(text).toMatch(new RegExp(`^\\s+${c}\\b`, "m"));
    // 且注册的命令集合与常量一致
    const names = buildProgram().commands.map((c) => c.name()).sort();
    expect(names).toEqual([...COMMANDS].sort());
  });

  it("GWT: Given 未知命令 When 运行 Then 非零退出+中文报错+无英文横幅泄漏", async () => {
    const { consoleErr, rawWrite } = captureStderr();
    const code = await run(["definitely-not-a-command"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("未知命令");
    // configureOutput 静默后,commander 的英文横幅不应出现在 stderr
    expect(rawWrite.join("")).not.toMatch(/error:/i);
  });

  it("GWT: Given connect 无参数 When 运行 Then 非零退出且中文报错缺 harness(T05b 接线后 connect 实装)", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("harness");
  });

  it("GWT: Given --version When 运行 Then 退出码 0 且输出版本", async () => {
    const out = captureStdout();
    const code = await run(["--version"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain("0.0.1");
  });

  it("审查补充: Given 子命令级未知选项 connect --bogus When 运行 Then 非零退出+中文报错(exitOverride 子命令覆盖)", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect", "--bogus"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("未知选项");
  });

  it("审查补充: Given 子命令超参 connect foo bar When 运行 Then 非零退出+中文报错", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect", "foo", "bar"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("参数过多");
  });

  it("审查补充: Given 子命令级 --help connect --help When 运行 Then 退出码 0", async () => {
    const out = captureStdout();
    const code = await run(["connect", "--help"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain("connect");
  });

  it("GWT(非默认输入): Given 尚未实装的四命令逐个运行 When 占位 Then 全部非零退出且报占位(T05b 后 connect/list 已实装)", async () => {
    for (const c of ["adapt", "status", "doctor", "rollback"] as const) {
      const { consoleErr } = captureStderr();
      const code = await run([c]);
      expect(code, `命令 ${c} 应非零退出`).toBe(1);
      expect(consoleErr.join(""), `命令 ${c} 应报占位`).toContain("占位");
      vi.restoreAllMocks();
    }
  });
});

/**
 * T05b connect 运行时交互 CLI 层(issue #23):flag 契约/--new 非交互落盘/
 * list--detect pi 注明/外挂描述文件 plan 降级明示/--best 接管代价提示。
 * 引擎六步本体在 engine.test.ts 覆盖,此处测 CLI→runtime→engine 接线。
 */
describe("T05b connect 运行时交互(CLI 层)", () => {
  let tmp: string;
  const mkTmp = (): string => {
    tmp = mkdtempSync(join(tmpdir(), "tdai-connect-t05b-"));
    return tmp;
  };

  afterEach(() => {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
    tmp = "";
  });

  it("GWT: Given connect --yes 且 M1 无 header 预选 When 运行 Then 非零退出且报仅限 header 预选", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect", "x", "--yes"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("--yes");
    expect(consoleErr.join("")).toContain("header 预选");
  });

  it("审查 P2-7 接线: Given header 预选双家 --yes When 运行 Then 放行(plan 正常输出)", async () => {
    const out = captureStdout();
    const code = await run(["connect", "hermes", "--yes"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain("plan(hermes");
  });

  it("审查 P3-5: connect hermes plan 输出含凭据文案与硬约束(⚠ x-task-id/x-conversation-id)", async () => {
    const out = captureStdout();
    const code = await run(["connect", "hermes"]);
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("凭据提示");
    expect(text).toContain("x-task-id");
    expect(text).toContain("手动更换");
    expect(text).toContain("8096"); // 官方 Proxy 端口(T08 审查 P2-6)
  });

  it("GWT: Given --new 全答案 flags(非交互)When 运行 Then 退出 0 且草稿+测试骨架落盘且 yaml 可加载", async () => {
    const out = captureStdout();
    const dir = mkTmp();
    const code = await run([
      "connect",
      "--new",
      "--id",
      "my-harness",
      "--config-file",
      join(dir, "config.json"),
      "--protocol",
      "openai-chat",
      "--proxy-base",
      "http://127.0.0.1:8420",
      "--proxy-client",
      "codebuddy",
      "--instance",
      "my-harness",
      "--out",
      dir,
    ]);
    expect(code).toBe(0);
    const yamlText = readFileSync(join(dir, "my-harness", "descriptor.yaml"), "utf-8");
    const skeleton = readFileSync(join(dir, "my-harness", "descriptor.test.ts"), "utf-8");
    expect(yamlText).toContain("my-harness");
    // 骨架自包含设计:parse yaml+绝对路径契约断言(不依赖本仓内部模块,用户侧可独立跑)
    expect(skeleton).toContain("isAbsolute");
    expect(skeleton).toContain("parse");
    expect(out.join("")).toContain("草稿");
  });

  it("GWT(边界): Given --new 缺必答 id When 运行 Then 非零退出且中文报错", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect", "--new", "--config-file", "C:\\x\\c.json"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("--new");
  });

  it("审查 P2-3: Given --new 同 id 二次生成 When 运行 Then 非零退出且报已存在不覆盖", async () => {
    const dir = mkTmp();
    const base = [
      "connect",
      "--new",
      "--id",
      "dup-harness",
      "--config-file",
      join(dir, "c.json"),
      "--proxy-base",
      "http://127.0.0.1:8420",
      "--proxy-client",
      "codebuddy",
      "--instance",
      "dup-harness",
      "--out",
      dir,
    ];
    const first = captureStdout();
    expect(await run(base)).toBe(0);
    vi.restoreAllMocks();
    const { consoleErr } = captureStderr();
    const second = await run(base);
    expect(second).toBe(1);
    expect(consoleErr.join("")).toContain("已存在");
    void first;
  });

  it("审查 P2-5: Given --new 与 --detect 同给 When 运行 Then 互斥中文报错(不静默吞 flag)", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect", "--new", "--detect"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("互斥");
  });

  it("审查 P2-2: Given --protocol 非法值 When 运行 Then 中文报错枚举", async () => {
    const { consoleErr } = captureStderr();
    const code = await run([
      "connect",
      "--new",
      "--id",
      "p-test",
      "--config-file",
      "C:\\x\\c.json",
      "--protocol",
      "bogus",
      "--proxy-base",
      "http://127.0.0.1:8420",
      "--proxy-client",
      "codebuddy",
      "--instance",
      "p-test",
    ]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("--protocol");
  });

  it("GWT: Given list When 运行 Then 退出 0 且输出注明 pi 不进一期(header-only/无配置模板)", async () => {
    const out = captureStdout();
    const code = await run(["list"]);
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("pi");
    expect(text).toContain("header-only");
    expect(text).toContain("无配置模板");
  });

  it("GWT: Given connect --detect When 运行 Then 退出 0 且输出含 pi 注明与通道模型提示", async () => {
    const out = captureStdout();
    const code = await run(["connect", "--detect"]);
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("pi");
    expect(text).toContain("header-only");
  });

  it("GWT: Given 外挂描述文件 connect <路径>(默认 plan 只读)When 运行 Then 退出 0 且降级明示且不写盘", async () => {
    const out = captureStdout();
    const dir = mkTmp();
    const yamlPath = join(dir, "harness.yaml");
    writeFileSync(
      yamlPath,
      [
        "id: my-guide-harness",
        "detect:",
        "  configFile: " + JSON.stringify(join(dir, "config.json")),
        "channels:",
        "  - type: guide",
        "    protocol: openai-chat",
        "  - type: mcp",
        "    mcpServers:",
        "      file: " + JSON.stringify(join(dir, "mcp.json")),
        "      serverName: tdai-memory",
        "",
      ].join("\n"),
      "utf-8",
    );
    const code = await run(["connect", yamlPath]);
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("降级");
    // plan 只读:不产生 mcp.json、不产生备份/账本
    expect(() => readFileSync(join(dir, "mcp.json"))).toThrow();
    expect(out.join("")).toContain("plan");
  });

  it("GWT: Given 现有配置指向非 proxy 自定义供应商 When connect --best Then plan 文案显著提示模型接管代价", async () => {
    const dir = mkTmp();
    const cfgPath = join(dir, "settings.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://my-relay.example.com" } }),
      "utf-8",
    );
    const yamlPath = join(dir, "harness.yaml");
    writeFileSync(
      yamlPath,
      [
        "id: my-best-harness",
        "detect:",
        "  configFile: " + JSON.stringify(cfgPath),
        "channels:",
        "  - type: proxy",
        "    protocol: anthropic-messages",
        "    write:",
        "      file: " + JSON.stringify(cfgPath),
        "      format: json",
        "    template:",
        "      env:",
        "        ANTHROPIC_BASE_URL: http://127.0.0.1:8420/my-best-harness/my-best-harness",
        "  - type: mcp",
        "    mcpServers:",
        "      file: " + JSON.stringify(join(dir, "mcp.json")),
        "      serverName: tdai-memory",
        "",
      ].join("\n"),
      "utf-8",
    );
    const out = captureStdout();
    const code = await run(["connect", yamlPath, "--best"]);
    expect(code).toBe(0);
    const text = out.join("");
    expect(text).toContain("⚠");
    expect(text).toContain("模型接管");
    expect(text).toContain("my-relay.example.com");
    // plan 只读:检测对象配置未被改写
    expect(readFileSync(cfgPath, "utf-8")).toContain("my-relay.example.com");
  });
});

/** T10 CLI 接线:版本显式指定/非法值中文枚举;list 含 opencode。 */
describe("T10 CLI opencode 版本分叉(--opencode-version)", () => {
  it("GWT: connect opencode --opencode-version 1.x plan 输出 v1 锚点", async () => {
    const out = captureStdout();
    const code = await run(["connect", "opencode", "--opencode-version", "1.x"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain("provider.tencentdb-agent-memory");
  });

  it("GWT: connect opencode --opencode-version 2.0 plan 输出 v2 锚点", async () => {
    const out = captureStdout();
    const code = await run(["connect", "opencode", "--opencode-version", "2.0"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain("providers.tencentdb-agent-memory");
  });

  it("GWT: 非法版本值 → 非零退出+中文枚举(不静默接受)", async () => {
    const err = captureStderr();
    const code = await run(["connect", "opencode", "--opencode-version", "3.0"]);
    expect(code).toBe(1);
    expect(err.consoleErr.join("")).toMatch(/1\.x/);
    expect(err.consoleErr.join("")).toMatch(/2\.0/);
  });

  it("GWT: list 输出含 opencode", async () => {
    const out = captureStdout();
    const code = await run(["list"]);
    expect(code).toBe(0);
    expect(out.join("")).toContain("opencode");
  });

  it("审查 P3-4: --opencode-version 对非 opencode 内置 id → 中文报错(不静默吞)", async () => {
    const err = captureStderr();
    const code = await run(["connect", "codex", "--opencode-version", "1.x"]);
    expect(code).toBe(1);
    expect(err.consoleErr.join("")).toMatch(/仅对内置 opencode 生效/);
  });

  it("审查 P3-4: --opencode-version 与 --detect 同给 → 中文互斥", async () => {
    const err = captureStderr();
    const code = await run(["connect", "--detect", "--opencode-version", "1.x"]);
    expect(code).toBe(1);
    expect(err.consoleErr.join("")).toMatch(/互斥/);
  });
});
