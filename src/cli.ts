import { Command } from "commander";
import { existsSync, readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  draftFromAnswers,
  draftPaths,
  detectCustomProvider,
  takeoverNotice,
  missingNewAnswers,
  yesGuard,
  PI_NOTE,
  validateDraft,
} from "./runtime/runtime.js";
import { loadDescriptor, validateDescriptor } from "./engine/descriptor.js";
import { runEngine } from "./engine/engine.js";
import { getBuiltIn, listBuiltIn } from "./descriptors/index.js";
import { rollback as ledgerRollback, readLedger, LedgerCorruptedError } from "./ledger/ledger.js";
import { initRecon, analyzeRecon, type ReconFixture, type ReconMeta } from "./adapt/recon.js";

/**
 * T01 CLI 骨架 + T05b connect 运行时接线(issue #23)。
 * 出口约定:帮助/版本/plan 预览/list/--detect = 0;错误 = 1;错误一律中文、统一走 run() 出口。
 * 审查修复:子命令逐一挂 exitOverride(否则 connect --bogus 等会绕过 run() 直接 process.exit);
 * configureOutput 静默 commander 英文横幅,错误按 err.code 出纯中文文案,不复读英文消息。
 *
 * connect 行为(T05b):
 * - connect <描述文件路径> → 默认 plan 只读预览(通道降级/接管代价明示);--apply 才真写
 * - connect --new → 生成描述文件草稿+自包含测试骨架(非交互=flags 全给;交互=逐题问)
 * - connect --detect → 检测模式:list 清单+pi 注明+外挂用法
 * - connect --yes → 仅限 header 预选(T08),M1 恒报错
 * - connect <id>(非路径非 --new)→ 查内置描述注册表(T07 起逐家落地);未内置报中文含清单+路径提示
 * list 行为(T05b):输出内置清单状态+pi 不进一期注明+外挂用法。
 */
export const COMMANDS = ["connect", "adapt", "status", "doctor", "rollback", "list"] as const;

const placeholderError = (name: string): Error =>
  new Error(`[占位] ${name} 命令将在后续票实现(见对应 issue)`);

const NEED_HARNESS =
  "connect 需要指定 harness(内置 id 或描述文件路径),或使用 --new 生成草稿";

/** 问答收集(--new 交互模式;非 TTY 环境由 missingNewAnswers 拦截引导用 flags)。 */
async function askMissing(missing: string[]): Promise<Record<string, string>> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answers: Record<string, string> = {};
  try {
    for (const q of missing) answers[q] = (await rl.question(`${q}: `)).trim();
  } finally {
    rl.close();
  }
  return answers;
}

/** 空串归一为 undefined(T05b 审查 P1-1:交互回车默认→"" 直穿 ?? 兜底)。 */
const cleanStr = (v: string | undefined): string | undefined =>
  v && v.trim() ? v.trim() : undefined;

async function runConnect(args: {
  harness?: string;
  opts: Record<string, string | boolean | undefined>;
}): Promise<void> {
  const { harness, opts } = args;
  // 审查 P3-4:--opencode-version 仅对内置 opencode 生效,其余分支显式报互斥(不静默吞 flag)
  const versionFlagGiven = opts.opencodeVersion !== undefined;
  if (versionFlagGiven && (opts.new === true || opts.detect === true)) {
    throw new Error("--opencode-version 与 --new/--detect 互斥:该 flag 仅对 connect <内置 opencode id> 生效");
  }

  if (opts.new === true) {
    // flag 互斥(T05b 审查 P2-5):--new 与 --detect/--best 同给时后者会被静默吞,明示报错
    if (opts.detect === true || opts.best === true) {
      throw new Error("--new 与 --detect/--best 互斥:--new 只生成草稿,检测请在草稿就位后对草稿路径使用");
    }
    const answers: Record<string, string> = {};
    for (const k of ["id", "configFile", "protocol", "channel", "proxyBase", "proxyClient", "instance", "serverName"] as const) {
      const v = cleanStr(opts[k] as string | undefined);
      if (v) answers[k] = v;
    }
    const normalized: Record<string, string | undefined> = {
      id: answers.id,
      configFile: answers.configFile,
      protocol: answers.protocol,
      channelType: answers.channel,
      proxyBase: answers.proxyBase,
      proxyClient: answers.proxyClient,
      instance: answers.instance,
      serverName: answers.serverName,
    };
    let missing = missingNewAnswers(normalized);
    if (missing) {
      // 缺答案:交互补问(TTY 可用才可行,否则明示缺项退出)
      if (!process.stdin.isTTY) {
        throw new Error(`--new 缺少必答项:${missing};非交互环境请用 flags 提供全部答案`);
      }
      const keys = [
        ["id", "harness 标识(字母/数字开头,含 . _ -)"],
        ["configFile", "配置文件绝对路径"],
        ["channelType", "通道类型 proxy|mcp(回车默认 proxy)"],
        ["protocol", "协议 openai-chat|anthropic-messages|openai-responses(回车默认 openai-chat)"],
        ["proxyBase", "记忆代理地址(如 http://127.0.0.1:8420)"],
        ["proxyClient", "伪装 client(官方白名单之一,如 codebuddy)"],
        ["instance", "代理实例名"],
        ["serverName", "mcp 注册名(回车默认 tdai-memory)"],
      ] as const;
      // 只问缺项;回填按 key 精确对应(T05b 审查 P2-1 重构:消恒真三元与重复 filter)
      const missingKeys = keys.filter(([k]) => !normalized[k]);
      const prompted = await askMissing(missingKeys.map(([, q]) => q));
      for (const [k, q] of missingKeys) normalized[k] = cleanStr(prompted[q]);
      missing = missingNewAnswers(normalized);
      if (missing) throw new Error(`--new 缺少必答项:${missing}`);
    }
    const draft = draftFromAnswers({
      id: normalized.id as string,
      configFile: normalized.configFile as string,
      protocol: (normalized.protocol as "openai-chat" | undefined) ?? "openai-chat",
      channelType: (normalized.channelType as "proxy" | "mcp" | undefined) ?? "proxy",
      proxyBase: normalized.proxyBase,
      proxyClient: normalized.proxyClient,
      instance: normalized.instance,
      serverName: normalized.serverName,
    });
    const bad = validateDraft(draft.descriptorYaml);
    if (bad.length > 0) throw new Error(`--new 生成的草稿未通过 schema 校验:${bad.join(";")}`);
    const outDir = (cleanStr(opts.out as string | undefined)) || "./tdai-connect-drafts";
    const paths = draftPaths(resolve(outDir), normalized.id as string);
    // 重跑防静默覆盖(T05b 审查 P2-3):已存在须明示,不无提示覆盖
    if (existsSync(paths.yaml) || existsSync(paths.test)) {
      throw new Error(`草稿已存在:${paths.yaml};请更换 --id 或删除旧草稿后重试(不做无提示覆盖)`);
    }
    mkdirSync(dirname(paths.yaml), { recursive: true });
    writeFileSync(paths.yaml, draft.descriptorYaml, "utf-8");
    writeFileSync(paths.test, draft.testSkeleton, "utf-8");
    console.log(`草稿已生成(经 schema 校验零错误):`);
    console.log(`  描述文件:${paths.yaml}`);
    console.log(`  测试骨架:${paths.test}`);
    console.log("  骨架运行前置:在草稿所在项目 npm i -D yaml@^2 后执行 npx vitest run descriptor.test.ts");
    console.log("请人工核对路径与伪装 client 后,再用 connect <草稿路径> 做 plan 预览。");
    return;
  }

  if (opts.detect === true) {
    console.log("connect --detect(M1 内核阶段):");
    console.log(`  内置 harness:${listBuiltIn().map((d) => d.id).join(" / ")}(T07 起逐家落地,后续票追加)`);
    console.log(`  ${PI_NOTE}`);
    console.log(`  外挂:connect <描述文件路径> 可接任意 harness;--new 可生成草稿`);
    return;
  }

  if (!harness) throw new Error(NEED_HARNESS);

  const looksLikePath = /\.(yaml|yml)$/i.test(harness);
  let descriptor: import("./engine/descriptor.js").HarnessDescriptor;
  // --yes 契约(T08 接线):仅 header 预选双家放行(其 --yes 语义=跳过交互确认;
  // 当前 plan 默认只读+apply 需显式 --apply,--yes 为 no-op 预留;guardKeys 冲突闸不因 --yes 关闭)
  const isHeaderPreset = !looksLikePath && (harness === "hermes" || harness === "openclaw");
  const guard = yesGuard({ yes: opts.yes === true, hasHeaderPreset: isHeaderPreset });
  if (!guard.ok) throw new Error(guard.message ?? "--yes 不生效");

  if (!looksLikePath) {
    // 内置 id(T07 起逐家落地;未知 id 报内置清单);opencode 传版本显式选择(T10)
    if (harness !== "opencode" && versionFlagGiven) {
      throw new Error(`--opencode-version 仅对内置 opencode 生效,当前 harness「${harness}」不支持该 flag`);
    }
    descriptor = getBuiltIn(harness, {
      opencodeVersion: cleanStr(opts.opencodeVersion as string | undefined),
    });
  } else {
    if (versionFlagGiven) {
      throw new Error("--opencode-version 仅对内置 opencode 生效,外挂描述文件请在 YAML 中自行声明版本形态");
    }
    const abs = resolve(harness);
    if (!existsSync(abs)) throw new Error(`描述文件不存在:${abs}`);
    descriptor = loadDescriptor(readFileSync(abs, "utf-8"));
    const errs = validateDescriptor(descriptor);
    if (errs.length > 0) throw new Error(`描述文件校验失败:${errs.join(";")}`);
  }

  // 凭据提示(Q12 分档,descriptor 元数据驱动——T07 审查 P2-2:消 CLI 硬编码 if 分支)
  if (descriptor.credentialNote) {
    console.log(`  ℹ ${descriptor.credentialNote}`);
  }
  // 硬约束文案(T08 票面:出现在 plan 确认提示)
  for (const note of descriptor.hardNotes ?? []) {
    console.log(`  ⚠ ${note}`);
  }

  // --best 检测:现有配置指向非官方默认供应商时,显著提示模型接管代价(plan 文案前置)
  if (opts.best === true && existsSync(descriptor.detect.configFile)) {
    try {
      const cfg = JSON.parse(readFileSync(descriptor.detect.configFile, "utf-8")) as Record<string, unknown>;
      const hit = detectCustomProvider(cfg);
      if (hit.found) console.log(takeoverNotice(hit.provider ?? ""));
    } catch {
      // 配置损坏不阻断 plan(检测是增强信息,非闸门);引擎侧写入前仍会预解析报错
    }
  }

  const result = await runEngine(descriptor, {
    workDir: process.cwd(),
    ledgerPath: resolve(".tdai-connect-ledger.json"),
    mode: opts.apply === true ? "apply" : "plan",
  });

  console.log(`plan(${descriptor.id},通道 ${result.selectedChannel.type}${result.degradedFrom ? `,由 ${result.degradedFrom} 降级` : ""}):`);
  if (result.degradeNotice) console.log(`  ⚠ ${result.degradeNotice}`);
  if (result.configFileFound === false) {
    console.log(`  ⚠ 检测:配置文件不存在(${descriptor.detect.configFile})——首次接入将新建`);
  }
  for (const c of result.changes) {
    console.log(`  变更:${c.file}${c.anchor ? `(锚点 ${c.anchor})` : ""}`);
    console.log(`  写入键:${JSON.stringify(c.patch)}`);
  }
  if (result.changes.length === 0 && result.scanReused) {
    console.log("  已配置过(幂等):无新变更,不重复写入。");
  }
  if (result.selectedChannel.type === "guide") {
    console.log("  guide 通道:仅输出接入指引,不做声明式写入。");
  }
  if (opts.apply === true) {
    console.log(`apply 完成,事务 id:${result.txId ?? "(无变更,未记新事务)"};回滚:rollback <txId>`);
    // verify 提示(T08 审查 P1-3:票面要求硬约束出现在 plan 确认与 verify 提示)
    if (result.verify) {
      console.log(`verify:${result.verify.ok ? "PASS" : "FAIL"}——${result.verify.detail}`);
    }
    for (const note of descriptor.hardNotes ?? []) {
      console.log(`  ⚠ ${note}`);
    }
    console.log("  提醒:复跑 apply 时,若配置中模板管理键已被手工修改(如 x-conversation-id),将按冲突保护要求人工确认,不会静默覆盖。");
  } else {
    console.log("plan 只读预览,未写盘;确认后加 --apply 执行写入。");
  }
}

/** T26 CLI rollback 接线(补票 #26):账本回滚的用户可感知出口。 */
function runRollback(args: { txId?: string; ledger?: string }): void {
  const ledgerPath = args.ledger ? resolve(args.ledger) : resolve(".tdai-connect-ledger.json");
  const state = readLedger({ ledgerPath });
  if (state.corrupted) {
    throw new LedgerCorruptedError("读取到损坏账本");
  }

  if (!args.txId) {
    // 无参数:列出账本事务清单(txId/时间/tool/keys),标注已回滚(票面 GWT)
    const entries = state.entries;
    if (entries.length === 0) {
      console.log("账本暂无事务记录。");
      return;
    }
    console.log(`账本事务(${ledgerPath})——共 ${entries.length} 笔:`);
    for (const e of entries.slice().reverse()) {
      const mark = e.rolledBack ? " [已回滚]" : "";
      const keys = e.keys?.length ? ` keys=${e.keys.join(",")}` : "";
      console.log(
        `  ${e.txId} | ${e.timestamp} | ${e.tool}${keys} | ${e.file}${mark}`,
      );
    }
    return;
  }

  // 有 txId:直接交给 T03 账本回滚(未知/已回滚/损坏/漂移的中文文案由底层统一给出)。
  // 不在此处用 find 预判 rolledBack——T03 rollback 按 txId 聚合(filter pending 条目),
  // 首条已回滚但同事务其余条目 pending 时,预判会误拒合法回滚(审查 P1)。
  const files = state.entries
    .filter((e) => e.txId === args.txId)
    .map((e) => e.file);
  ledgerRollback(args.txId, { ledgerPath });
  const shown = [...new Set(files)].join(", ");
  console.log(`已回滚 ${shown || "(未知文件)"} (txId ${args.txId})`);
}

/**
 * T13 adapt init/recon CLI 接线(issue #13,用户裁决选项①):把已审内核接到用户可感知出口。
 * 沙箱纪律:root/fixtures 全部由 flag 注入,默认落 cwd 下的上游仓库结构,测试/生产都可隔离。
 * 判断类维度(session header/首帧真输入/options)按内核 needsConfirm 原样标注候选,不替用户拍板。
 */
const ADAPT_USAGE = "adapt 用法: adapt init <client> [--root <dir>] | adapt recon <client> --fixtures <file> [--root <dir>]";

function runAdapt(args: {
  subcommand?: string;
  client?: string;
  root?: string;
  fixtures?: string;
}): void {
  const { subcommand, client } = args;
  const root = resolve(args.root ?? ".");

  if (!subcommand) throw new Error(`adapt 缺少子命令(init/recon)。${ADAPT_USAGE}`);
  if (subcommand !== "init" && subcommand !== "recon") {
    throw new Error(`未知 adapt 子命令「${subcommand}」(当前支持 init/recon)。${ADAPT_USAGE}`);
  }
  if (!client) throw new Error(`adapt ${subcommand} 缺少客户端名。${ADAPT_USAGE}`);

  if (subcommand === "init") {
    // 审查 P2(OCR):root 是普通文件时内核 mkdirSync 撞 ENOTDIR 吐英文栈——前置中文闸守住
    if (existsSync(root) && !statSync(root).isDirectory()) {
      throw new Error(`产物根目录被非目录占用:${root}(--root 须指向目录)`);
    }
    const result = initRecon({ root, client });
    console.log(`adapt init(${client}) 产物目录:${result.dir}`);
    console.log(`  状态:${result.scanReused ? "目录已存在,复用(未覆盖已有抓包数据)" : "初建"}`);
    console.log(`  文件:${result.files.join(" / ")}`);
    console.log("  下一步:按 README.md 抓包→样本填入 fixture→跑 adapt recon --fixtures <样本.json>→把输出人工填入 diff-table.md(判断类须人工确认,不自动写盘)");
    console.log("  ⚠ 抓包前删掉 Authorization/Cookie/token 等凭据值,仅留 header 名与结构(凭据脱敏)。");
    return;
  }

  // recon:--fixtures 指向抓包样本 JSON(单文件;多文件由调用方合并或分别跑)
  // 审查 P2(code-review/OCR):--root 须生效——fixtures 相对 root 解析(绝对路径自动忽略 root),
  // 否则 usage 承诺的 [--root] 是死参数,相对路径静默按 cwd 解析误导用户。
  if (!args.fixtures) throw new Error(`adapt recon 缺少 --fixtures <样本.json>。${ADAPT_USAGE}`);
  const abs = resolve(root, args.fixtures);
  if (!existsSync(abs)) throw new Error(`fixture 文件不存在:${abs}(请检查 --fixtures 路径与 --root)`);
  // 审查 P2(p3c/OCR):目录/权限错误与 JSON 解析错误分开报,避免误诊「不是合法 JSON」
  if (statSync(abs).isDirectory()) throw new Error(`fixture 路径是目录不是文件:${abs}(请指向具体 .json)`);
  let raw: string;
  try {
    raw = readFileSync(abs, "utf-8");
  } catch (err) {
    throw new Error(`fixture 文件读取失败:${abs}——${err instanceof Error ? err.message : String(err)}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`fixture 文件不是合法 JSON:${abs}`);
  }
  const table = analyzeRecon(parsed as ReconFixture);

  // 判断类维度用 needsConfirm + candidates 标注,确定类给实值——与内核 ReconTable 语义一致
  const flag = (m: ReconMeta): string =>
    m.needsConfirm ? ` [需人工确认${m.candidates.length ? `;候选:${m.candidates.join(" | ")}` : ""}]` : "";

  console.log(`adapt recon(${client}) 5 处差异表(来源 ${abs}):`);
  console.log(
    `  1. body shape:字段=${table.bodyShape.field},text 路径=${table.bodyShape.userTextPath},content=${table.bodyShape.contentType}${flag(table.bodyShape)}`,
  );
  console.log(
    `  2. session header:name=${table.sessionHeader.name},body 备份=${table.sessionHeader.bodyFallback ? "有" : "无"}${flag(table.sessionHeader)}`,
  );
  console.log(
    `  3. 首帧 role=user:条数=${table.firstFrameUser.count},真输入索引=${table.firstFrameUser.realInputIndex}${flag(table.firstFrameUser)}`,
  );
  console.log(
    `  4. ask-user tool:name=${table.askUserTool.name},case=${table.askUserTool.case},required=[${table.askUserTool.required.join(",")}]${flag(table.askUserTool)}`,
  );
  console.log(
    `  5. options 上限:truncated=${table.optionsLimit.truncated}${flag(table.optionsLimit)}`,
  );
  console.log("  说明:标注[需人工确认]的判断类结论只给候选,请人工核对抓包后确认;未确认前不接入。");
}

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
    .option("--new", "问答生成新 harness 描述文件草稿+测试骨架")
    .option("--detect", "仅检测:输出清单/pi 注明/外挂用法")
    .option("--best", "自动选最高可用通道(检测到自定义供应商时显著提示接管代价)")
    .option("--apply", "执行写入(默认 plan 只读预览)")
    .option("--yes", "跳过确认(仅限 header 预选通道,T08 落地后生效)")
    .option("--opencode-version <v>", "opencode 版本(1.x|2.0;不指定则读现有配置自动判定,无法判定明示两种选择)")
    .option("--id <id>", "--new: harness 标识")
    .option("--config-file <path>", "--new: 配置文件绝对路径")
    .option("--protocol <p>", "--new: 协议(openai-chat|anthropic-messages|openai-responses)")
    .option("--channel <t>", "--new: 通道类型(proxy|mcp)")
    .option("--proxy-base <url>", "--new: 记忆代理地址")
    .option("--proxy-client <c>", "--new: 伪装 client(官方白名单之一)")
    .option("--instance <i>", "--new: 代理实例名")
    .option("--server-name <n>", "--new: mcp 注册名")
    .option("--out <dir>", "--new: 产出目录(默认 ./tdai-connect-drafts)")
    .action(async (harness: string | undefined, opts: Record<string, string | boolean | undefined>) => {
      await runConnect({ harness, opts });
    });

  program
    .command("adapt")
    .description("为未支持的 harness 生成 Proxy 侧适配骨架(init/recon 已实装;scaffold/checklist/verify 后续票)")
    .argument("[subcommand]", "adapt 子命令(init|recon)")
    .argument("[client]", "客户端名")
    .option("--root <dir>", "产物根目录(默认 cwd;测试/沙箱注入)")
    .option("--fixtures <file>", "recon 抓包样本 JSON 路径")
    .action((subcommand: string | undefined, client: string | undefined, opts: { root?: string; fixtures?: string }) => {
      runAdapt({ subcommand, client, root: opts.root, fixtures: opts.fixtures });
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
    .description("按事务账本回滚某笔配置变更(无参数则列出事务清单)")
    .argument("[txId]", "事务 id")
    .option("--ledger <path>", "账本文件路径(默认 <cwd>/.tdai-connect-ledger.json)")
    .action((txId: string | undefined, opts: { ledger?: string }) => {
      runRollback({ txId, ledger: opts.ledger });
    });

  program
    .command("list")
    .description("列出受支持的 harness 与通道能力")
    .action(() => {
      console.log("受支持 harness(M1 内核阶段):");
      console.log(`  内置清单:${listBuiltIn().map((d) => d.id).join(" / ")}(后续票追加)`);
      console.log(`  ${PI_NOTE}`);
      console.log("  外挂:connect <描述文件路径> 可接任意 harness(示例见 examples/gemini-cli.yaml);--new 可生成草稿");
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
