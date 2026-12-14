// H5 调试面板里「nsh 页面」一行的纯逻辑：下拉框的选项、端口输入（网关一侧见 gateway/src/nsh.ts）。
import type { NshApp } from "../shared/protocol";

export type NshItem = { value: string; title: string; pkg: string; id: string };

/** 下拉框的选项：一个 nsh 包一项；装了不止一个带 nsh 包的 App 时标题带上包名，免得分不清。 */
export function nshItems(apps: NshApp[]): NshItem[] {
  const many = apps.length > 1;
  return apps.flatMap((a) =>
    a.packages.map((p) => ({
      value: `${a.pkg}/${p.id}`,
      title: `${p.name}${p.version ? ` ${p.version}` : ""}${many ? ` · ${a.pkg}` : ""}`,
      pkg: a.pkg,
      id: p.id,
    })),
  );
}

/** 端口输入：空着是打开包里自带的（undefined），1–65535 的整数是 nsh dev 的端口，别的写法 null。 */
export function parseDevPort(text: string): number | undefined | null {
  const t = text.trim();
  if (t === "") return undefined;
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : null;
}
