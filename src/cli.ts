import { Command } from "commander";
import { pathToFileURL } from "node:url";

/**
 * T01 CLI 骨架:六命令占位(connect/adapt/status/doctor/rollback/list)。
 * 出口约定:帮助/版本 = 0;占位命令与任何错误 = 1;错误一律中文报错、统一走 run() 出口。
 * 审查修复:子命令逐一挂 exitOverride(否则 connect --bogus 等会绕过 run() 直接 process.exit);
 * configureOutput 静默 commander 英文横幅,错误按 err.code 出纯中文文案,不复读英文消息。
 */
export const COMMANDS = ["connect", "adapt", "status", "doctor", "rollback", "list"] as const;

const placeholderError = (name: string): Error =>
  new Error(`[占位] ${name} 命令将在后续票实现(T01 仅交付 CLI 骨架,见 issue #1)`);

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("tdai-connect")
    .description("记忆系统 × AI harness 一键接入 CLI")
    .version("0.0.1")
    // 静默 commander 自带的英文错误横幅(writeErr),中文报错由 run() 统一负责
    .configureOutput({ writeErr: () => {} });

  program
    .command("connect")
    .description("一键接入指定 harness(detect→scan→plan→apply→verify,可回滚)")
    .argument("[harness]", "harness id 或描述文件路径")
    .action(() => {
      throw placeholderError("connect");
    });

  program
    .command("adapt")
    .description("为未支持的 harness 生成 Proxy 侧适配骨架(init/recon/scaffold/checklist/verify)")
    .argument("[subcommand]", "adapt 子命令")
    .argument("[client]", "客户端名")
    .action(() => {
      throw placeholderError("adapt");
    });

  program
    .command("status")
    .description("查看本机所有 harness × 通道的接入状态矩阵")
    .action(() => {
      throw placeholderError("status");
    });

  program
    .command("doctor")
    .description("对已接入 harness 做端到端体检(配置/连通/注入/版本/EOL)")
    .action(() => {
      throw placeholderError("doctor");
    });

  program
    .command("rollback")
    .description("按事务账本回滚某笔配置变更")
    .argument("[txId]", "事务 id")
    .action(() => {
      throw placeholderError("rollback");
    });

  program
    .command("list")
    .description("列出受支持的 harness 与通道能力")
    .action(() => {
      throw placeholderError("list");
    });

  // commander 的 _exit 不向父级冒泡:子命令级错误/help/version 必须各自挂 exitOverride
  for (const cmd of program.commands) cmd.exitOverride();

  return program;
}

/** 与 commander 的退出码约定对齐:这些"正常退出"返回 0。 */
const OK_EXIT_CODES = new Set([
  "commander.help",
  "commander.helpDisplayed",
  "commander.version",
]);

/** commander 错误码 → 纯中文文案(机器可读 code 判定,不依赖英文措辞正则)。 */
const ERROR_TEXT: Record<string, string> = {
  "commander.unknownCommand": "未知命令,使用 --help 查看可用命令",
  "commander.unknownOption": "未知选项,使用 --help 查看用法",
  "commander.excessArguments": "参数过多,使用 --help 查看用法",
  "commander.invalidArgument": "参数不合法,使用 --help 查看用法",
};

export async function run(argv: string[]): Promise<number> {
  const program = buildProgram();
  program.exitOverride(); // 阻止 commander 内部 process.exit,统一走本函数出口
  try {
    await program.parseAsync(argv, { from: "user" });
    return 0;
  } catch (err) {
    const code = (err as { code?: string }).code ?? "";
    if (OK_EXIT_CODES.has(code)) return 0;
    const known = ERROR_TEXT[code];
    if (known) {
      console.error(`[tdai-connect 错误] ${known}`);
    } else {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[tdai-connect 错误] ${msg}`);
    }
    return 1;
  }
}

// 直接执行入口(经 tsx/dist 运行)
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run(process.argv.slice(2));
}
