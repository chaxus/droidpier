// App 里的 nsh 页面（H5 调试面板的「nsh 页面」一行）：列出安装包里内置的 nsh 包，在 App 的 nsh 容器里打开，可让它连本机的 nsh dev。
// nsh 页面画的是原生 View、JS 跑在 QuickJS 里，没有 WebView 的调试 socket，DevTools 用不上；能做的是换成本机 dev server 上的代码（热更新、日志在 nsh dev 的终端里）。
import { isPkgName, type NshApp, type NshPackage } from "../../shared/protocol.ts";

/**
 * 能从 App 外面启动的 nsh 容器：长桥 App 的 exported Activity，读 extra 的 id（nsh 包）和 dev_server（ws 地址，只有带 nsh-dev 的 debug 包会去连）；
 * 从外面启动时 page、route_url 被忽略。nsh 本身没有这样的通用入口（2026-12-11 反编译 global.longbridge.android.debug 5.7.0 实测）。
 */
export const NSH_CONTAINER = "global.longbridge.android.nsh.NshContainerActivity";

const ENTRY_RE = /^assets\/nsh-pkg\/[\w.-]+\.nshpkg$/;
// 拼进 adb shell 命令，用单引号括起来：路径里不能有引号
const APK_RE = /^\/[\w./~=+-]+\.apk$/;
const MARK = "@@droidpier-nshpkg@@";
const APK_MARK = "@@droidpier-apk@@";
/** 一条命令把所有第三方 App 的安装包都列一遍：App 多的真机要几秒，不能用 adb 默认的 5 秒（超时会被当成 adb 卡住）。 */
const SCAN_TIMEOUT_MS = 30_000;
/** 每个 .nshpkg 读多少字节：文件头的 JSON 实测最长约 5 KB（capabilities 列得长，2026-12-11），后面是字节码；超出的包认不出。 */
const HEAD_BYTES = 16384;
/** 文件头：NSHP、u32 版本、u32 JSON 长度（小端），然后是 JSON。 */
const HEAD_FIXED = 12;

/** pm list packages -f 的输出 → 包名和安装包路径。路径里可能有 =（/data/app/~~xx==/），包名取最后一个 = 之后。 */
export function parseApkPaths(out: string): { pkg: string; apk: string }[] {
  const result: { pkg: string; apk: string }[] = [];
  for (const line of out.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("package:")) continue;
    const eq = l.lastIndexOf("=");
    const apk = l.slice("package:".length, eq);
    const pkg = l.slice(eq + 1);
    if (eq > 0 && APK_RE.test(apk) && isPkgName(pkg)) result.push({ pkg, apk });
  }
  return result;
}

/** 多个安装包的 unzip -l 输出（每个前面一行 APK_MARK 和路径）→ 每个安装包里 assets/nsh-pkg/ 下的 .nshpkg 文件名（最后一列）。 */
export function parseNshListing(out: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  let entries: string[] | null = null;
  for (const line of out.split("\n")) {
    const l = line.trim();
    if (l.startsWith(`${APK_MARK} `)) {
      entries = [];
      result.set(l.slice(APK_MARK.length + 1), entries);
      continue;
    }
    const name = l.split(/\s+/).pop() ?? "";
    if (entries && ENTRY_RE.test(name)) entries.push(name);
  }
  return result;
}

/**
 * .nshpkg 的开头（原始字节）→ 包的 id、名字、版本。按文件头里的长度切出 JSON（{"app":{...},...}）；
 * 不是 nshpkg、读到的字节不够、id 不合包名写法时 null。
 */
export function parseNshHeader(raw: Buffer): NshPackage | null {
  if (raw.length < HEAD_FIXED || raw.toString("latin1", 0, 4) !== "NSHP") return null;
  const end = HEAD_FIXED + raw.readUInt32LE(8);
  if (end > raw.length) return null;
  let app: Record<string, unknown>;
  try {
    app = (JSON.parse(raw.toString("utf8", HEAD_FIXED, end)) as { app?: Record<string, unknown> }).app ?? {};
  } catch {
    return null;
  }
  const { id, name, version, build } = app;
  if (!isPkgName(id)) return null;
  return {
    id,
    name: typeof name === "string" ? name : id,
    version: typeof version === "string" ? version : "",
    build: typeof build === "number" ? build : 0,
  };
}

/** 一条命令读出的多个文件头：每个前面是一行 MARK。 */
export function parseNshHeaders(out: Buffer): NshPackage[] {
  const mark = Buffer.from(`${MARK}\n`);
  const result: NshPackage[] = [];
  for (let at = out.indexOf(mark); at >= 0; ) {
    const from = at + mark.length;
    const next = out.indexOf(mark, from);
    const p = parseNshHeader(out.subarray(from, next < 0 ? out.length : next));
    if (p) result.push(p);
    at = next;
  }
  return result;
}

/** am start 的报错是不是「这个 App 里没有能从外面启动的容器」（类不存在、包不存在、没有 exported）。 */
export function isNoContainer(message: string): boolean {
  return /does not exist|not exported|Permission Denial/.test(message);
}

export type NshDeps = {
  /** adb -s <设备> 之后的参数（同 makeAdbExec）。 */
  exec: (args: string[]) => Promise<string>;
  /** 同 exec，输出按原始字节返回（文件头里有二进制的长度），超时可以自己给。 */
  execBuffer: (args: string[], timeoutMs?: number) => Promise<Buffer>;
};

/** 一台设备上的 nsh 页面工具。 */
export function createNsh(deps: NshDeps) {
  const sh = (cmd: string) => deps.exec(["shell", cmd]);

  async function packagesOf(apk: string, entries: string[]): Promise<NshPackage[]> {
    const reads = entries.map((e) => `echo ${MARK}; unzip -p '${apk}' '${e}' 2>/dev/null | head -c ${HEAD_BYTES}`);
    return parseNshHeaders(await deps.execBuffer(["shell", `${reads.join("; ")}; true`])).sort((a, b) => a.id.localeCompare(b.id));
  }

  /** 第三方 App 里带内置 nsh 包的，按包名排序。adb 一共跑 2 次，再加每个带 nsh 包的 App 一次。 */
  async function list(): Promise<NshApp[]> {
    const apks = parseApkPaths(await sh("pm list packages -3 -f"));
    if (apks.length === 0) return [];
    // 没有匹配的文件时 unzip 退出码非零：用 true 收住，adb 卡住照样抛出
    const listing = apks.map(({ apk }) => `echo '${APK_MARK} ${apk}'; unzip -l '${apk}' 'assets/nsh-pkg/*.nshpkg' 2>/dev/null`);
    const byApk = parseNshListing((await deps.execBuffer(["shell", `${listing.join("; ")}; true`], SCAN_TIMEOUT_MS)).toString("utf8"));
    const apps: NshApp[] = [];
    for (const { pkg, apk } of apks) {
      const entries = byApk.get(apk) ?? [];
      const packages = entries.length ? await packagesOf(apk, entries) : [];
      if (packages.length) apps.push({ pkg, packages });
    }
    return apps.sort((a, b) => a.pkg.localeCompare(b.pkg));
  }

  /**
   * 在 App pkg 的 nsh 容器里打开 nsh 包 id；devServer 是 nsh dev 的 ws 地址。
   * App 里没有这个容器时返回 "no-container"；adb 的其他失败照样抛出。pkg、id 由调用方按包名的写法校验过。
   */
  async function open(pkg: string, id: string, devServer?: string): Promise<"ok" | "no-container"> {
    const args = ["shell", "am", "start", "-n", `${pkg}/${NSH_CONTAINER}`, "--es", "id", id, ...(devServer ? ["--es", "dev_server", devServer] : [])];
    try {
      await deps.exec(args);
      return "ok";
    } catch (e) {
      if (e instanceof Error && isNoContainer(e.message)) return "no-container";
      throw e;
    }
  }

  return { list, open };
}
