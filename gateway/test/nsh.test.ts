import { test } from "node:test";
import assert from "node:assert/strict";
import { createNsh, isNoContainer, NSH_CONTAINER, parseApkPaths, parseNshHeader, parseNshHeaders, parseNshListing } from "../src/nsh.ts";

// 2026-12-11 模拟器上 pm list packages -3 -f 的写法：路径里带 ~~ 和 ==
const APK = "/data/app/~~GXyEp8v4IcMt87RD_fT3vw==/global.longbridge.android.debug-FRwX0BJjzqLnWUfChTKPfg==/base.apk";
const PM_LIST = `package:${APK}=global.longbridge.android.debug\npackage:/data/app/~~a==/com.other-b==/base.apk=com.other\n`;

// 一条命令列出的多个安装包：每个前面一行分隔和路径，后面是 unzip -l 的输出（没有匹配时 unzip 什么也不输出到 stdout）
const LISTING = `@@droidpier-apk@@ ${APK}
Archive:  ${APK}
  Length      Date    Time    Name
---------  ---------- -----   ----
       45  1981-01-01 01:01   assets/nsh-pkg/canary-root.pub
   644270  1981-01-01 01:01   assets/nsh-pkg/com.longbridge.app.nsh.social.nshpkg
  4995050  1981-01-01 01:01   assets/nsh-pkg/com.whale.app.nsh.atm.nshpkg
---------                     -------
  5639365                     3 files
@@droidpier-apk@@ /data/app/~~a==/com.other-b==/base.apk
`;

/** .nshpkg 的开头：NSHP、u32 版本、u32 JSON 长度（小端）、JSON，后面是字节码。pad 把 JSON 加长这么多字节。 */
const header = (app: object, pad = 0) => {
  const json = Buffer.from(JSON.stringify({ app, bytecodeVersion: "quickjs-ng-0.16.2+0fdea21/bc28/le", capabilities: { host: ["a}b"] }, pad: "x".repeat(pad) }));
  const head = Buffer.alloc(12);
  head.write("NSHP", 0, "latin1");
  head.writeUInt32LE(1, 4);
  head.writeUInt32LE(json.length, 8);
  return Buffer.concat([head, json, Buffer.from([0x02, 0xc4, 0x7b, 0x7d])]);
};
/** 一条命令读出的多个文件头：每个前面一行分隔。 */
const headers = (...parts: (Buffer | string)[]) =>
  Buffer.concat(parts.flatMap((p) => [Buffer.from("@@droidpier-nshpkg@@\n"), Buffer.from(p), Buffer.from("\n")]));
const noBuffer = async () => Buffer.alloc(0);

test("parseApkPaths：包名取最后一个 = 之后，路径里的 == 不影响", () => {
  assert.deepEqual(parseApkPaths(PM_LIST), [
    { pkg: "global.longbridge.android.debug", apk: APK },
    { pkg: "com.other", apk: "/data/app/~~a==/com.other-b==/base.apk" },
  ]);
});

test("parseApkPaths：路径里有引号这类字符的行丢掉（要拼进 shell 命令）", () => {
  assert.deepEqual(parseApkPaths("package:/data/app/x'y/base.apk=com.x\npackage:/data/app/a b/base.apk=com.y\n"), []);
});

test("parseNshListing：按安装包分开，只要 assets/nsh-pkg/ 下的 .nshpkg", () => {
  assert.deepEqual([...parseNshListing(LISTING)], [
    [APK, ["assets/nsh-pkg/com.longbridge.app.nsh.social.nshpkg", "assets/nsh-pkg/com.whale.app.nsh.atm.nshpkg"]],
    ["/data/app/~~a==/com.other-b==/base.apk", []],
  ]);
});

test("parseNshHeader：按文件头的长度切出 JSON，取 id、名字、版本、build", () => {
  assert.deepEqual(parseNshHeader(header({ build: 1796284552, id: "com.longbridge.app.nsh.comment.hk", name: "LBNshComment", version: "0.3.6" })), {
    id: "com.longbridge.app.nsh.comment.hk", name: "LBNshComment", version: "0.3.6", build: 1796284552,
  });
});

test("parseNshHeader：长度的字节里有 { 也不影响（0x047B 的低字节是 {）", () => {
  const app = { id: "a.one", name: "One", version: "1", build: 1 };
  const raw = header(app, 0x047b - header(app).readUInt32LE(8));
  assert.equal(raw[8], 0x7b);
  assert.deepEqual(parseNshHeader(raw), app);
});

test("parseNshHeader：不是 nshpkg、JSON 没读全、id 不合包名写法时 null", () => {
  assert.equal(parseNshHeader(Buffer.from('PK\u0003\u0004xxxxxxxx{"app":{"id":"a.b"}}')), null);
  assert.equal(parseNshHeader(header({ id: "a.b" }).subarray(0, 30)), null);
  assert.equal(parseNshHeader(header({ id: "a b; rm" })), null);
});

test("parseNshHeaders：按分隔行切开，认不出的跳过", () => {
  const out = headers(header({ id: "a.one", name: "One", version: "1", build: 1 }), "broken");
  assert.deepEqual(parseNshHeaders(out), [{ id: "a.one", name: "One", version: "1", build: 1 }]);
});

test("isNoContainer：类不存在、没有 exported 都算没有容器；adb 卡住不算", () => {
  assert.equal(isNoContainer("Command failed: adb ...\nError type 3\nError: Activity class {x/y} does not exist."), true);
  assert.equal(isNoContainer("java.lang.SecurityException: Permission Denial: starting Intent { ... } not exported from uid 10226"), true);
  assert.equal(isNoContainer("adb 没有响应"), false);
});

test("list：只列带 nsh 包的第三方 App，包按 id 排序", async () => {
  const calls: string[][] = [];
  const nsh = createNsh({
    exec: async (args) => (calls.push(args), PM_LIST),
    execBuffer: async (args, timeoutMs) => {
      calls.push(args);
      // 所有安装包一条命令列完，超时放宽
      if (args[1].startsWith("echo '@@droidpier-apk@@")) return (assert.equal(timeoutMs, 30_000), Buffer.from(LISTING));
      return headers(
        header({ id: "com.whale.app.nsh.atm", name: "ATM", version: "0.0.235", build: 2 }),
        header({ id: "com.longbridge.app.nsh.social", name: "Social", version: "0.1.13", build: 1 }),
      );
    },
  });
  assert.deepEqual(await nsh.list(), [{
    pkg: "global.longbridge.android.debug",
    packages: [
      { id: "com.longbridge.app.nsh.social", name: "Social", version: "0.1.13", build: 1 },
      { id: "com.whale.app.nsh.atm", name: "ATM", version: "0.0.235", build: 2 },
    ],
  }]);
  // pm list、列所有安装包、读带 nsh 包的那个 App 的文件头，一共 3 次 adb
  assert.equal(calls.length, 3);
});

test("open：am start 长桥 App 的容器，带 dev_server 时一起传", async () => {
  const calls: string[][] = [];
  const nsh = createNsh({ exec: async (args) => (calls.push(args), "Starting: Intent { ... }"), execBuffer: noBuffer });
  assert.equal(await nsh.open("com.example.app", "com.example.nsh.home", "ws://127.0.0.1:8790/ws"), "ok");
  assert.equal(await nsh.open("com.example.app", "com.example.nsh.home"), "ok");
  assert.deepEqual(calls, [
    ["shell", "am", "start", "-n", `com.example.app/${NSH_CONTAINER}`, "--es", "id", "com.example.nsh.home", "--es", "dev_server", "ws://127.0.0.1:8790/ws"],
    ["shell", "am", "start", "-n", `com.example.app/${NSH_CONTAINER}`, "--es", "id", "com.example.nsh.home"],
  ]);
});

test("open：容器不存在时回 no-container，别的失败照样抛出", async () => {
  const missing = createNsh({ exec: async () => { throw new Error("Error type 3\nError: Activity class {x/y} does not exist."); }, execBuffer: noBuffer });
  assert.equal(await missing.open("x", "y"), "no-container");
  const stuck = createNsh({ exec: async () => { throw new Error("adb 没有响应"); }, execBuffer: noBuffer });
  await assert.rejects(stuck.open("x", "y"), /adb 没有响应/);
});
