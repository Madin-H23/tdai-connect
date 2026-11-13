import { describe, it, expect, vi, afterEach } from "vitest";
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

  it("GWT: Given 占位命令 connect When 运行 Then 非零退出且提示占位", async () => {
    const { consoleErr } = captureStderr();
    const code = await run(["connect"]);
    expect(code).toBe(1);
    expect(consoleErr.join("")).toContain("占位");
    expect(consoleErr.join("")).toContain("connect");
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

  it("GWT(非默认输入): Given 全部六命令逐个运行 When 占位 Then 全部非零退出且报占位", async () => {
    for (const c of COMMANDS) {
      const { consoleErr } = captureStderr();
      const code = await run([c]);
      expect(code, `命令 ${c} 应非零退出`).toBe(1);
      expect(consoleErr.join(""), `命令 ${c} 应报占位`).toContain("占位");
      vi.restoreAllMocks();
    }
  });
});
