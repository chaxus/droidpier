import { inputToMsgs, keyToMsg, leavesScreen, pasteToMsgs, shortcutToMsg, textToMsgs, toDevice, wheelToSwipe } from "../../shared/input-map.ts";
import { failText } from "../../shared/fail-text.ts";
import { drawHighlight } from "./highlight.ts";
import { fitSize, frameLatencyMs } from "../../shared/screen.ts";
import { createClipSync } from "./clip-sync.ts";
import { createPhoneList } from "./phone-list.ts";
import { createConnection, type BootMsg, type ConnState, type VersionErrorCode } from "./connection.ts";
import { createHeldKeys } from "./held-keys.ts";
import { createPointerTracker } from "./pointer.ts";
import { isDevtoolsSrc } from "./devtools-src.ts";
import { gatewayAnswers, gatewayPort, isLoopbackHost, isSupportedBrowser, parsePort, siteOrigin, type LocalPermission } from "./launch.ts";
import { createRenderer } from "./renderer.ts";
import { createVideoPipe, webCodecsDecoder } from "./video.ts";
import { createUploads } from "./uploads.ts";
import { filesFromDrop, type DropEntry } from "./drop-entries.ts";
import { parseZoom, ZOOM_STEPS } from "../../shared/zoom.ts";
import { readPref, writePref } from "./prefs.ts";
import { parseTheme, THEMES } from "../../shared/theme.ts";
import { LANGS, parseLang, setLangSource, t, type Lang } from "../../shared/i18n.ts";
import { registerTools } from "./webmcp.ts";
import { gatewayBanner, gatewayBelow, shouldRequestUpdate, timeoutText, tooOldText, type GatewayBanner, type GatewayInfo, type UpdateReport } from "./gateway-update.ts";
import type { LogFilter } from "../../shared/logcat.ts";
import { type IosSimInfo, isIosSimUdid, type MumuInfo, GATEWAY_LEVEL, INSTALL_IDS, installCmd, type AvdCatalog, type AvdInfo, type ClientMsg, type EnvItemId, type EnvReport, type HighlightBox, type InstallProgress, type DeviceCaps, type Licence, type Rotation } from "../../shared/protocol.ts";

// 从这个功能级别起网关一定认 renameAvd、deleteAvd（shared/protocol.ts 的 GATEWAY_LEVEL）
const AVD_EDIT_LEVEL = 1;
/**
 * 停止设备（和先停再删）等网关回复的上限：网关最多等设备停 60 秒（gateway/src/server.ts 的 stopByName），再留出读列表的时间。
 * 别的请求是 15 秒，停止要更久：模拟器退出前要存快速启动快照，几台一起跑时 10 秒常常不够（2026-11-22 实测）
 */
const STOP_REPLY_MS = 75_000;
// 从这个级别起网关认 stopAvd 和 deleteAvd 的 stop
const AVD_STOP_LEVEL = 2;
// 从这个级别起网关有日志面板（logcatOpen 等）；更旧的网关不显示「日志」按钮
const LOGCAT_LEVEL = 3;
// 从这个级别起网关能给 WebMCP 读日志（logcatRead）；更旧的网关上 droidpier_read_logcat 直接说网关要更新
const LOGCAT_READ_LEVEL = 4;
// 从这个级别起网关认 nshApps / nshOpen 和日志过滤的 tag；更旧的网关不显示「nsh 页面」和「只看 nsh」
const NSH_LEVEL = 12;
// 从这个级别起网关能检测、清除设备的代理（proxyCheck / proxyClear）；旧网关不认，等不到回复
const PROXY_LEVEL = 7;
// 从这个级别起网关认 indicatePage（页面列表里悬停时整页高亮）
const INDICATE_LEVEL = 8;
// 从这个级别起网关能给 iOS 模拟器装 App（拖进来的 .app、.zip、.ipa）；旧网关回「暂不支持」
const IOS_APP_LEVEL = 9;
// 从这个级别起网关按页面的语言发文字（hello 的 lang、lang 消息）；旧网关不认 lang 消息，不发
const LANG_LEVEL = 10;

// 以前记端口和启动口令的键，都不用了，清掉
const OLD_KEYS = ["droidpier.port", "droidpier.launch"];

// 网关不在默认端口时它打开的是 /app/#port=<端口>；# 一直留在地址栏里，刷新也还在
function resolvePort(): number {
  try {
    for (const k of OLD_KEYS) localStorage.removeItem(k);
  } catch {}
  return gatewayPort({ hashPort: parsePort(location.hash), loc: location });
}

// Chrome 不同版本给这个权限起过不同的名字，挨个试；都不认就是 null
async function localPermission(): Promise<LocalPermission> {
  for (const name of ["loopback-network", "local-network-access", "local-network"]) {
    try {
      return (await navigator.permissions.query({ name } as unknown as PermissionDescriptor)).state;
    } catch {}
  }
  return null;
}
const GATEWAY_PORT = resolvePort();
// 官网的来源和从它安装网关的命令：连不上网关时给的命令、页面菜单里的官网和文档链接都用它
const SITE = siteOrigin(location);
const INSTALL = installCmd(SITE);
// 设备画面的缩放存在这台浏览器里；存储不可用（隐私模式等）时每次都适应窗口
const ZOOM_KEY = "droidpier.zoom";
// 页面外观存在这台浏览器里；存储不可用（隐私模式等）时每次都跟随系统
const THEME_KEY = "droidpier.theme";
const SIDEBAR_KEY = "droidpier.sidebar";
// 界面语言存在这台浏览器里，默认英文；host 自己的提示也按它出（shared/i18n.ts）
const LANG_KEY = "droidpier.lang";
let hostLang: Lang = parseLang(readPref(LANG_KEY));
setLangSource(() => hostLang);
// 还不知道设备尺寸、容器也没量出来时，hello 用这个尺寸（网关会夹到设备尺寸内）
const FALLBACK_CSS = { width: 540, height: 1170 };
const RESIZE_DEBOUNCE_MS = 150;
// 转向后等页面按新方向排好屏幕区的最长时间；过了还没排（页面没跟着变）就按现有屏幕区换画布
const TURN_RELAYOUT_MS = 300;

type Player = { hostEvent(name: string, payload: unknown): void };
type Boot = BootMsg & { seconds: number };

/** nsh web.host 入口：把模拟器画面按比例放进 testID="screen"，转发输入，回答 emu.* 调用。 */
export async function createHost(player: Player) {
  let dpr = window.devicePixelRatio || 1;
  let rotation: Rotation = 0;
  // DevTools 的选择元素模式开着、网关知道页面位置（见下面的 setInspect）
  let inspecting = false;
  let device = { width: 0, height: 0 };
  let serial = 0;
  // 设备身份：真机的 serial 是 0，页面要按 deviceId 认设备；kind / caps 决定画面通路和能用的按钮
  let deviceId = "";
  let kind: "emulator" | "phone" = "emulator";
  let caps: DeviceCaps | null = null;
  // 画布当前的 CSS 尺寸，由容器大小和设备宽高比算出
  let css = { width: 0, height: 0 };
  let slotSize = { width: 0, height: 0 };
  // 转向后等屏幕区按新方向排好再换画布：先按旧屏幕区算会缩成一小块，和机身的转动差一帧
  let turnRelayout: ReturnType<typeof setTimeout> | null = null;
  // 连上设备后的第一条方向消息是它原来的方向，不是转了向；页面只在真转向时转动机身
  let oriented = false;
  const size = () => {
    const base = css.width ? css : slotSize.width ? slotSize : FALLBACK_CSS;
    return { width: Math.round(base.width * dpr), height: Math.round(base.height * dpr) };
  };

  // box 铺满占位 View，画布在里面居中；box 绝对定位，不会反过来撑大占位 View
  const box = document.createElement("div");
  box.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;overflow:hidden";
  const frame = document.createElement("div");
  frame.style.cssText = "position:relative";
  const canvas = document.createElement("canvas");
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", t({ en: "Emulator screen", zh: "模拟器屏幕" }));
  // 输入法组字只发生在可编辑元素上：键盘焦点实际放在这个隐藏的 textarea 上
  const ime = document.createElement("textarea");
  ime.setAttribute("aria-hidden", "true");
  ime.tabIndex = -1;
  ime.autocapitalize = "off";
  ime.spellcheck = false;
  ime.style.cssText = "position:absolute;left:0;top:0;width:1px;height:1px;opacity:0;padding:0;border:0;resize:none;pointer-events:none";
  // DevTools 的元素高亮：盖在画面上、不接鼠标（host/src/highlight.ts）
  const hl = document.createElement("div");
  hl.style.cssText = "position:absolute;inset:0;pointer-events:none;overflow:hidden";
  frame.append(canvas, ime, hl);
  let hlBox: HighlightBox | null = null;
  const redrawHighlight = () => drawHighlight(hl, hlBox, css, device, rotation);
  // 画面上的输入会让页面滚动或变化，按旧位置画的框不再准
  const clearHighlight = () => {
    if (!hlBox) return;
    hlBox = null;
    redrawHighlight();
  };
  box.append(frame);

  // 页面状态只存在这里：App 挂载前发的事件会丢，App 挂载后靠 emu.status 一次拿全
  let state: ConnState | VersionErrorCode | "unsupported-browser" = "connecting";
  let upgrade: string | null = null;
  // 每发一次 emu.status 事件加一；App 用它丢掉比已应用的旧的那份
  let rev = 0;
  // 这次连接上网关报的功能级别（undefined：还没收到；null：旧网关）、它对 update 的最近回复，和据此给页面的提示
  let gateway: GatewayInfo | null | undefined;
  let updateReport: UpdateReport | null = null;
  let gatewayNote: GatewayBanner | null = null;
  const paint = () => {
    // 没接上设备时旧画面变暗，避免看起来还连着
    const dim = state !== "connected";
    canvas.style.cssText = `width:${css.width}px;height:${css.height}px;display:block;outline:none;touch-action:none;background:#000;transition:opacity .2s;opacity:${dim ? 0.3 : 1}`;
    if (dim) hlBox = null;
    redrawHighlight();
  };

  let lastSent = { width: 0, height: 0 };
  let resizeTimer: ReturnType<typeof setTimeout> | null = null;
  const sendResize = () => {
    if (resizeTimer !== null) { clearTimeout(resizeTimer); resizeTimer = null; }
    const want = size();
    if (want.width === lastSent.width && want.height === lastSent.height) return;
    if (conn.control({ t: "resize", ...want })) lastSent = want;
  };
  // 按容器重新算画布尺寸；debounce 为真时（拖动窗口）晚一点再让网关换尺寸
  const layout = (debounce: boolean) => {
    const next = fitSize(slotSize, device, rotation);
    if (next.width !== css.width || next.height !== css.height) {
      css = next;
      paint();
    }
    if (!debounce) sendResize();
    else {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(sendResize, RESIZE_DEBOUNCE_MS);
    }
  };
  const ro = new ResizeObserver(() => {
    const slot = box.parentElement;
    if (!slot) return;
    slotSize = { width: slot.clientWidth, height: slot.clientHeight };
    // 转向后第一次排好：网关马上换尺寸，不等防抖
    const turned = turnRelayout !== null;
    if (turnRelayout !== null) { clearTimeout(turnRelayout); turnRelayout = null; }
    layout(!turned);
  });

  let draws = 0;
  // 这台设备连上后画出过画面没有：真机、MuMu 刚开机时要等好几秒才有第一帧，页面这期间说「正在等待画面」
  let painted = false;
  /** 每收到一次 ready 加一，见 webmcp.ts 的 ToolDeps.connection。 */
  let connection = 0;
  let latencyMs = 0;
  let stats = { fps: 0, latencyMs: 0 };

  const renderer = createRenderer(canvas, (tsMs) => {
    draws++;
    if (!painted) {
      painted = true;
      statusEvent();
    }
    // 真机帧没有时间戳（手机时钟和电脑不同），只数帧率
    if (tsMs !== null) latencyMs = frameLatencyMs(Date.now(), tsMs);
  });
  // 真机的 H.264：解码后的 VideoFrame 交给同一个渲染器
  // 解码器出错时让网关重发配置包和关键帧（pause + resume 会重新订阅）；2 秒内最多一次，免得坏流来回重试
  let lastRestart = 0;
  const video = createVideoPipe({
    makeDecoder: (codec, onError) => webCodecsDecoder(codec, (f) => renderer.putVideoFrame(f), (e) => {
      console.warn(`[emu] 视频解码出错：${e.message}`);
      onError();
    }),
    requestRestart: () => {
      if (Date.now() - lastRestart < 2000) return;
      lastRestart = Date.now();
      conn.send({ t: "pause" });
      conn.send({ t: "resume" });
    },
  });
  // 页面没焦点等情况下写不进系统剪贴板，交给 TSX 显示提示条，用户点一下再写；text 为 null 时收起
  const clipSync = createClipSync(
    (text) => navigator.clipboard.writeText(text),
    (text) => player.hostEvent("emu.clip", { text }),
  );

  // 环境检查和安装状态：同 state，App 挂载后靠 emu.status 一次拿全，之后靠 emu.setup 事件（带 rev）
  let env: EnvReport | null = null;
  let installs: InstallProgress[] = [];
  let license: Licence | null = null;
  const setupEvent = () => player.hostEvent("emu.setup", { env, installs, license, rev: ++rev });
  // 创建设备对话框的目录：App 调 emu.catalog 时向网关要一份新的，先返回手上的
  let catalog: AvdCatalog | null = null;

  let avds: AvdInfo[] | null = null;
  const phones = createPhoneList((list) => player.hostEvent("emu.phones", { list }));
  // 装了 MuMu 但播放器没打开（网关的 mumu 消息带 appClosed）：页面给"打开 MuMu"
  let mumuAppClosed = false;
  const mumu = createPhoneList<MumuInfo>((list) => player.hostEvent("emu.mumu", { list, appClosed: list !== null && mumuAppClosed }));
  const iosSims = createPhoneList<IosSimInfo>((list) => player.hostEvent("emu.iosSims", { list }));
  let avdWaiters: Array<(l: AvdInfo[]) => void> = [];
  const boots = new Map<string, { since: number; last: Boot }>();
  const refreshAvds = () => conn.control({ t: "avds" });

  // 拖进来的文件：传输状态只在这里，App 靠 emu.status 拿全、之后靠 emu.uploads 事件（带 rev）
  const uploads = createUploads({
    send: (m) => conn.control(m),
    sendBinary: (b) => conn.sendBinary(b),
    onChange: (list) => player.hostEvent("emu.uploads", { list, rev: ++rev }),
    onNotice: (text) => player.hostEvent("emu.notice", { text }),
    replyTimeoutMs: 10_000,
  });

  const supported = isSupportedBrowser((navigator as { userAgentData?: { brands: { brand: string }[] } }).userAgentData?.brands);
  if (!supported) state = "unsupported-browser";
  const logcatOn = () => (gateway?.level ?? 0) >= LOGCAT_LEVEL;
  const nshOn = () => (gateway?.level ?? 0) >= NSH_LEVEL;
  const statusEvent = () => player.hostEvent("emu.status", { state, serial, deviceId, kind, caps, device, upgrade, logcat: logcatOn(), nsh: nshOn(), painted, rev: ++rev });
  // 横幅的文字按 host 的语言生成：换语言时（emu.setLang）重新推一次
  const gatewayEvent = () => {
    gatewayNote = gateway === undefined ? null : gatewayBanner(gateway, GATEWAY_LEVEL, updateReport, INSTALL);
    player.hostEvent("emu.gateway", { banner: gatewayNote, rev: ++rev });
  };
  const requestUpdate = () => {
    if (gateway !== undefined && shouldRequestUpdate(gateway, GATEWAY_LEVEL)) conn.control({ t: "update" });
  };
  // 推迟了、下载站还没新版本、失败了：每两分钟再让网关查一次（网关那边一分钟最多查一次）
  setInterval(() => {
    const s = updateReport?.state;
    if (s === "deferred" || s === "latest" || s === "failed") requestUpdate();
  }, 2 * 60_000);
  const conn = !supported ? idleConnection() : createConnection({
    url: `ws://127.0.0.1:${GATEWAY_PORT}`,
    installCmd: INSTALL,
    hidden: () => document.hidden,
    pageIsPublic: !isLoopbackHost(location.hostname),
    localPermission,
    gatewayAnswers: () => gatewayAnswers(fetch, GATEWAY_PORT),
    size,
    onOpen: () => {
      lastSent = size();
      // 网关会在 hello 后重发当前的安装进度和许可证
      installs = [];
      license = null;
      setupEvent();
      if (document.hidden) conn.control({ t: "pause" });
      refreshAvds();
    },
    onState: (s) => {
      const prev = state;
      state = s;
      if (s !== "connected") setInspect(false);
      // 设备没在画面上（停了、重启中、断开）：键盘不再交给画面，松开按着的键，页面收起焦点环
      if (s !== "connected" && document.activeElement === ime) ime.blur();
      // 没连上本机网关时页面给出安装命令
      upgrade = s === "no-gateway" ? INSTALL : null;
      paint();
      // 重启中还是同一台设备
      if (s !== "connected" && s !== "rebooting") {
        serial = 0;
        deviceId = "";
        caps = null;
        video.close();
      }
      statusEvent();
      // 设备开了、关了、换了，列表里的运行状态跟着变
      if (prev !== s && s !== "connecting" && s !== "disconnected") refreshAvds();
    },
    onReady: (d, sn, extra) => {
      connection++;
      // 换了设备（或重连）：旧画面不算这台的
      if (extra.deviceId !== deviceId) painted = false;
      // 折叠机换到另一块屏时还是同一台设备，只有尺寸变了：旧屏的画面也不能再用
      const changed = extra.deviceId !== deviceId || d.width !== device.width || d.height !== device.height;
      if (changed) renderer.forget();
      // 换了设备：旧的解码器和它的配置包都不能再用
      if (changed || extra.kind !== "phone") video.close();
      device = d;
      serial = sn;
      deviceId = extra.deviceId ?? (sn ? `emulator-${sn}` : "");
      kind = extra.kind ?? "emulator";
      caps = extra.caps ?? null;
      oriented = false;
      layout(false);
      statusEvent();
      refreshAvds();
    },
    onInspectMode: (on, mapped) => setInspect(on && mapped),
    onHighlight: (box) => {
      hlBox = box;
      redrawHighlight();
    },
    onOrientation: (r) => {
      const turned = oriented;
      oriented = true;
      if (r === rotation) return;
      // 方向变了，正按着的手指按旧方向换算过，先抬起
      pointer.cancel();
      clearHighlight();
      // 旧方向的画面不再给 WebMCP 截图，点的位置会按新方向算错；转屏后网关会重发配置包和一帧新的
      renderer.forget();
      video.close();
      rotation = r;
      if (turnRelayout !== null) clearTimeout(turnRelayout);
      turnRelayout = setTimeout(() => { turnRelayout = null; layout(false); }, TURN_RELAYOUT_MS);
      player.hostEvent("emu.orientation", { rotation, turned });
    },
    onFrame: (h, px) => renderer.put(px, h.width, h.height, h.tsMs),
    onVideo: (h, data) => video.push(h, data),
    onScreenshot: (name, png) => {
      const blob = new Blob([png], { type: "image/png" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
      player.hostEvent("emu.notice", { text: t({ en: `Screenshot ${name} saved`, zh: `已保存截图 ${name}` }) });
    },
    onClip: (text) => clipSync.onClip(text),
    onAvds: (list) => {
      avds = list;
      player.hostEvent("emu.avds", { list });
      const w = avdWaiters;
      avdWaiters = [];
      for (const f of w) f(list);
    },
    onPhones: (list) => phones.onPhones(list),
    onMumu: (list, appClosed) => {
      mumuAppClosed = appClosed;
      mumu.onPhones(list);
    },
    onIosSims: (list) => iosSims.onPhones(list),
    onLogcat: (lines, reset, dropped) => player.hostEvent("emu.logcat", { lines, reset, dropped }),
    onBoot: (b) => {
      const now = Date.now();
      const prev = boots.get(b.name);
      // 新一轮启动（之前那次已经结束）重新计时
      const since = prev && (prev.last.progress === "spawning" || prev.last.progress === "booting") ? prev.since : now;
      const boot: Boot = { ...b, seconds: Math.floor((now - since) / 1000) };
      boots.set(b.name, { since, last: boot });
      player.hostEvent("emu.boot", boot);
      if (b.progress === "ready" || b.progress === "failed") refreshAvds();
    },
    onEnv: (e) => {
      env = e;
      setupEvent();
      refreshAvds();
    },
    onInstall: (p) => {
      installs = [...installs.filter((x) => x.id !== p.id), p];
      setupEvent();
    },
    onLicenses: (l) => {
      license = l;
      setupEvent();
    },
    onUpload: (m) => uploads.onMsg(m),
    onClose: () => {
      uploads.disconnected();
      phones.onDisconnect();
      mumu.onDisconnect();
      iosSims.onDisconnect();
      // 网关在更新后重启：留着"正在自动更新"，等它重新连上报新的级别
      if (updateReport?.state === "restarting") return;
      gateway = undefined;
      updateReport = null;
      gatewayEvent();
    },
    onGateway: (info) => {
      gateway = info;
      updateReport = null;
      gatewayEvent();
      // 日志按钮看网关级别：级别现在才知道
      statusEvent();
      requestUpdate();
    },
    onUpdate: (r) => {
      updateReport = r;
      gatewayEvent();
    },
    onCatalog: (c) => {
      catalog = c;
      player.hostEvent("emu.catalog", { catalog, rev: ++rev });
    },
    // gateway：网关报的错（页面据此放开「启动中…」「切换中…」：网关不认这次操作时只回一条 error）
    onError: (message) => player.hostEvent("emu.notice", { text: message, error: true, gateway: true }),
    onAdbStuck: (message) => player.hostEvent("emu.adbStuck", { message }),
    onReboot: (result, error) => player.hostEvent("emu.notice", result === "done"
      ? { text: kind === "phone" ? t({ en: "Phone restarted. If you have a lock screen, unlock it on the screen", zh: "手机已重启。设了锁屏密码的话，在画面上解锁" }) : t({ en: "Emulator restarted", zh: "模拟器已重启" }) }
      : result === "adb-down"
        ? kind === "phone"
          ? { text: t({ en: "Phone did not finish booting in two minutes: unplug and replug after it boots", zh: "手机两分钟内没开机完成：开机后重新插拔手机" }), error: true }
          : { text: t({ en: "Emulator restarted, but adb inside is not responding yet: H5 debugging temporarily unavailable", zh: "模拟器已重启，但里面的 adb 还没有响应：H5 调试暂时不可用" }), error: true }
        : { text: failText(t({ en: "Restart failed", zh: "重启失败" }), error), error: true }),
    onVersionError: (code, cmd) => {
      state = code;
      upgrade = cmd;
      serial = 0;
      deviceId = "";
      paint();
      statusEvent();
    },
  });
  paint();

  setInterval(() => {
    stats = { fps: draws, latencyMs: draws ? latencyMs : stats.latencyMs };
    draws = 0;
    player.hostEvent("emu.stats", stats);
  }, 1000);

  // DPR 变化（页面缩放、换屏）时按新尺寸取帧
  const watchDpr = () => {
    const mq = matchMedia(`(resolution: ${dpr}dppx)`);
    mq.addEventListener(
      "change",
      () => {
        dpr = window.devicePixelRatio || 1;
        layout(false);
        watchDpr();
      },
      { once: true }
    );
  };
  watchDpr();

  const heldKeys = createHeldKeys((m) => conn.send(m));

  // 滚轮转滑动：50ms 合并，滑动发完再发下一组
  let wheelAccDelta = 0;
  let wheelAt = { x: 0, y: 0 };
  let wheelTimer: ReturnType<typeof setTimeout> | null = null;
  let swipeSending = false;
  let swipePendingDelta = 0;
  let swipePendingAt = { x: 0, y: 0 };
  let swipeGen = 0;
  let swipeLastX = 0;
  let swipeLastY = 0;
  // 原生滚动（caps.scroll）的累加
  let scrollAcc = { dx: 0, dy: 0 };
  let scrollAt = { x: 0, y: 0 };
  let scrollTimer: ReturnType<typeof setTimeout> | null = null;

  // 中断滚轮滑动：无论是否在发，都清掉还没触发的合并 timer 和累积；正在发时补发 touch-up
  function abortWheelSwipe(): void {
    if (wheelTimer !== null) { clearTimeout(wheelTimer); wheelTimer = null; }
    wheelAccDelta = 0;
    swipePendingDelta = 0;
    if (!swipeSending) return;
    swipeGen++;
    swipeSending = false;
    conn.send({ t: "touch", x: swipeLastX, y: swipeLastY, down: false });
  }

  async function sendWheelSwipe(deltaY: number, at: { x: number; y: number }): Promise<void> {
    const steps = wheelToSwipe(deltaY, at, device, rotation);
    if (steps.length === 0) return; // 位移为 0 或不足 min-swipe，丢弃
    const gen = ++swipeGen;
    swipeSending = true;
    swipeLastX = at.x;
    swipeLastY = at.y;
    for (const step of steps) {
      if (step.delayMs > 0) await new Promise<void>((r) => setTimeout(r, step.delayMs));
      if (swipeGen !== gen) return; // 已被中断，调用方已补发 touch-up
      conn.send({ t: "touch", x: step.x, y: step.y, down: step.down });
      swipeLastX = step.x;
      swipeLastY = step.y;
    }
    if (swipeGen !== gen) return;
    swipeSending = false;
    if (swipePendingDelta !== 0) {
      const pd = swipePendingDelta;
      const pa = swipePendingAt;
      swipePendingDelta = 0;
      sendWheelSwipe(pd, pa);
    }
  }

  // 失焦或页面隐藏时补发 keyup 并释放触摸，防止 Android 侧卡键/卡触
  const releaseAll = () => {
    heldKeys.releaseAll();
    pointer.cancel();
    abortWheelSwipe(); // 页面隐藏后 timer 被节流到 ≥1s，必须立即中断
  };

  // 鼠标按下状态，供滚轮处理器判断是否有拖拽进行中
  let pointerIsDown = false;
  const pointer = createPointerTracker((m) => conn.send(m), () => ({ rect: canvas.getBoundingClientRect(), device, rotation }));
  // DevTools 的选择元素模式（网关知道页面位置时）：画面上的鼠标不再变成触摸，改发 inspectPointer，
  // 由网关在 WebView 里高亮、选中（gateway/src/inspect.ts）；不然点击会落到页面自己的点击处理上
  let lastInspectMove = 0;
  function setInspect(on: boolean) {
    if (on === inspecting) return;
    // 正按着的手指先抬起，免得模式切换后留下按住的触摸
    pointer.cancel();
    inspecting = on;
    canvas.style.cursor = on ? "crosshair" : "";
    player.hostEvent("emu.inspectMode", { on });
  }
  const inspectAt = (kind: "move" | "down" | "up", e: { clientX: number; clientY: number }) => {
    const at = toDevice({ x: e.clientX, y: e.clientY }, canvas.getBoundingClientRect(), device, rotation);
    conn.send({ t: "inspectPointer", kind, x: at.x, y: at.y });
  };
  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !device.width) return;
    e.preventDefault();
    pointerIsDown = true;
    abortWheelSwipe(); // 中断进行中的滚轮滑动，防止 pointer id 0 上 touch 事件交叉
    ime.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {}
    if (inspecting) inspectAt("down", e);
    else {
      clearHighlight();
      pointer.down(e);
    }
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!inspecting) return pointer.move(e);
    // 网关那边也只留最新一条，这里再限到约 30 次每秒
    if (!device.width || e.timeStamp - lastInspectMove < 33) return;
    lastInspectMove = e.timeStamp;
    inspectAt("move", e);
  });
  canvas.addEventListener("pointerup", (e) => {
    pointerIsDown = false;
    if (inspecting) inspectAt("up", e);
    else pointer.up(e);
  });
  canvas.addEventListener("pointercancel", () => { pointerIsDown = false; pointer.cancel(); });
  canvas.addEventListener("lostpointercapture", () => { pointerIsDown = false; pointer.cancel(); });

  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    clearHighlight();
    if (pointerIsDown || !device.width) return;
    // deltaMode 转换：PIXEL(0) 不变；LINE(1) ×40px；PAGE(2) × canvas CSS 高度
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? css.height : 1;
    const dy = e.deltaY * unit;
    const rect = canvas.getBoundingClientRect();
    const at = toDevice({ x: e.clientX, y: e.clientY }, rect, device, rotation);
    // 能收原生滚动的设备（真机）：16ms 内的滚轮累加成一条 scroll，横向也发
    if (caps?.scroll) {
      scrollAcc.dx += e.deltaX * unit;
      scrollAcc.dy += dy;
      scrollAt = at;
      scrollTimer ??= setTimeout(() => {
        scrollTimer = null;
        const { dx, dy } = scrollAcc;
        scrollAcc = { dx: 0, dy: 0 };
        if (pointerIsDown || (dx === 0 && dy === 0)) return;
        conn.send({ t: "scroll", x: scrollAt.x, y: scrollAt.y, dx, dy });
      }, 16);
      return;
    }
    if (dy === 0) return; // 纯横向滚动（Shift+wheel 等），忽略
    if (swipeSending) {
      swipePendingDelta += dy;
      swipePendingAt = at;
      return;
    }
    wheelAccDelta += dy;
    wheelAt = at;
    if (wheelTimer !== null) clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => {
      wheelTimer = null;
      // 指针已按下：这次滑动会和拖拽交叉，丢掉
      if (pointerIsDown || wheelAccDelta === 0) return;
      // 位移太小时不发、保留累积，等后续滚动补足；wheelToSwipe 返回 [] 判断
      if (wheelToSwipe(wheelAccDelta, wheelAt, device, rotation).length === 0) return;
      const delta = wheelAccDelta;
      wheelAccDelta = 0;
      sendWheelSwipe(delta, wheelAt);
    }, 50);
  }, { passive: false });
  canvas.addEventListener("focus", () => ime.focus({ preventScroll: true }));

  // Shift+Tab 离开画面（shared/input-map.ts 的 leavesScreen）：焦点交给画面前面最近的、Tab 走得到的控件。
  // 不能交给浏览器默认处理：键盘焦点在画面里的隐藏 textarea 上，它前面就是画布，画布一拿到焦点又转回 textarea
  const focusBefore = () => {
    const prev = [...document.querySelectorAll<HTMLElement>("a[href],button,input,select,textarea,iframe,[tabindex]")].filter((el) => {
      if (el.tabIndex < 0 || frame.contains(el) || el.closest("[inert],[aria-hidden=true]") || (el as HTMLButtonElement).disabled) return false;
      const r = el.getBoundingClientRect();
      // 隐藏的面板（display: none 的 View）里的控件还在 DOM 里，只是没有大小
      return r.width > 0 && r.height > 0 && (canvas.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING) !== 0;
    }).at(-1);
    if (prev) prev.focus();
    else ime.blur();
  };
  const onKey = (type: "keydown" | "keyup") => (e: KeyboardEvent) => {
    // 229：输入法正在处理这个键
    if (e.keyCode === 229) return;
    if (type === "keydown") heldKeys.onKeyDown(e.key);
    if (leavesScreen(e)) {
      e.preventDefault();
      if (type === "keydown") focusBefore();
      return;
    }
    if (type === "keydown") {
      const s = shortcutToMsg(e);
      if (s) {
        // 按住不放会自动重复：电源会反复亮灭屏、截图会连拍，只认第一下；重复的也拦下，不让浏览器缩放、存网页
        e.preventDefault();
        if (!e.repeat) conn.send(s);
        return;
      }
    }
    const m = keyToMsg(e, type);
    if (!m) return;
    e.preventDefault();
    clearHighlight();
    conn.send(m);
    heldKeys.onMsg(m);
  };
  ime.addEventListener("keydown", onKey("keydown"));
  ime.addEventListener("keyup", onKey("keyup"));
  ime.addEventListener("blur", releaseAll);
  // 键盘焦点在不在画面上：页面据此给机身画焦点环、显示「已接管键盘」（窗口失焦时也算离开）
  const keyboardEvent = () => player.hostEvent("emu.keyboard", { on: document.activeElement === ime && document.hasFocus() });
  ime.addEventListener("focus", keyboardEvent);
  ime.addEventListener("blur", keyboardEvent);
  canvas.addEventListener("blur", releaseAll);
  window.addEventListener("blur", releaseAll);
  // 标签页在后台时让网关停推画面
  document.addEventListener("visibilitychange", () => {
    player.hostEvent("emu.visibility", { hidden: document.hidden });
    if (document.hidden) {
      releaseAll();
      conn.control({ t: "pause" });
    } else {
      conn.wake();
      conn.control({ t: "resume" });
      refreshAvds();
    }
  });
  ime.addEventListener("compositionend", (e) => {
    if (e.data) for (const m of textToMsgs(e.data)) conn.send(m);
    ime.value = "";
  });
  // Cmd+V：keyToMsg 放过了 Cmd 组合键，浏览器在焦点元素上触发 paste
  const onPaste = (e: ClipboardEvent) => {
    e.preventDefault();
    const text = e.clipboardData?.getData("text/plain");
    for (const m of pasteToMsgs(text ?? "")) conn.send(m);
  };
  ime.addEventListener("paste", onPaste);
  canvas.addEventListener("paste", onPaste);
  ime.addEventListener("input", (e) => {
    const ie = e as InputEvent;
    if (ie.isComposing) return;
    for (const m of inputToMsgs(ie)) conn.send(m);
    ime.value = "";
  });

  // 文件拖到屏幕上：APK 安装，其他文件放进下载文件夹；iOS 模拟器上装 App（.app 文件夹、.zip、.ipa）。拖到屏幕外不让浏览器自己打开文件
  const dropBlocked = () =>
    state === "connected" ? null : state === "rebooting" ? (kind === "phone" ? t({ en: "Phone is restarting, wait for it to boot", zh: "手机正在重启，等它开机后再试" }) : t({ en: "Emulator is restarting, wait for it to boot", zh: "模拟器正在重启，等它开机后再试" })) : t({ en: "No device connected", zh: "没有连接设备" });
  const takeFiles = (list: File[]) => {
    const why = dropBlocked();
    if (why) return player.hostEvent("emu.notice", { text: why, error: true });
    const ios = caps?.adb === false;
    const gatewayTooOld = ios && gateway !== undefined && gatewayBelow(gateway, IOS_APP_LEVEL) ? tooOldText({ en: "installing apps on iOS simulators", zh: "给 iOS 模拟器装 App" }, INSTALL) : undefined;
    if (list.length) uploads.add(list, { ios, gatewayTooOld });
  };
  // 「发送文件…」：选好的文件和拖进来的走同一条路。不放进 DOM，click() 照样弹出选择框；
  // 要在用户的点击里调用（Chrome 要求用户激活，2026-11-17 实测 host.call 到这里时激活还在）
  const picker = document.createElement("input");
  picker.type = "file";
  picker.multiple = true;
  picker.addEventListener("change", () => {
    const list = [...(picker.files ?? [])];
    picker.value = "";
    takeFiles(list);
  });
  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");
  let dragDepth = 0;
  let shownBlocked: string | null = null;
  const dragEvent = (active: boolean) => {
    shownBlocked = dropBlocked();
    player.hostEvent("emu.drag", { active, blocked: shownBlocked });
  };
  box.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (dragDepth++ === 0) dragEvent(true);
  });
  box.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    // 拖着的过程中设备断开或开始重启：遮罩跟着变
    if (dropBlocked() !== shownBlocked) dragEvent(true);
    e.dataTransfer!.dropEffect = dropBlocked() ? "none" : "copy";
  });
  box.addEventListener("dragleave", (e) => {
    if (!hasFiles(e) || --dragDepth > 0) return;
    dragDepth = 0;
    dragEvent(false);
  });
  box.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    dragEvent(false);
    // 条目要在 drop 事件里同步取，之后就拿不到了；有文件夹（.app）时按条目读，没有时照旧用 files
    const entries = [...e.dataTransfer!.items].filter((i) => i.kind === "file").map((i) => i.webkitGetAsEntry() as DropEntry | null);
    // 拖不了（没连设备、重启中）时不去读整个文件夹，直接给出原因
    if (!entries.some((en) => en?.isDirectory) || dropBlocked()) return takeFiles([...e.dataTransfer!.files]);
    filesFromDrop(entries.filter((en): en is DropEntry => en !== null)).then(
      ({ files, skipped }) => {
        for (const text of skipped) player.hostEvent("emu.notice", { text, error: true });
        takeFiles(files);
      },
      (err: Error) => player.hostEvent("emu.notice", { text: t({ en: `Failed to read folder: ${err.message}`, zh: `读文件夹失败：${err.message}` }), error: true }),
    );
  });
  window.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer!.dropEffect = "none";
  });
  window.addEventListener("drop", (e) => { if (hasFiles(e)) e.preventDefault(); });

  // 占位 View 由 nsh 渲染；出现后把画面和 DevTools 放进去，被重新渲染移走时放回
  // DevTools 前端（appspot）嵌在页面里，连的是 127.0.0.1 网关：Chrome 的本地网络访问检查要求 iframe 显式委托权限，
  // 不加 allow 时 WebSocket 报 ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS（实测 Chrome 157）
  const devtools = document.createElement("iframe");
  devtools.title = "DevTools";
  devtools.allow = "local-network-access; local-network; loopback-network; clipboard-write";
  devtools.style.cssText = "position:absolute;inset:0;width:100%;height:100%;border:0;background:#fff";
  // 地址里的票据只能用一次，重新加载要再要一个地址
  let devtoolsPage: { socket: string; id: string } | null = null;
  // 每次关闭控制台加一：关闭前发出的 inspect，回复晚到时不再打开
  let devtoolsGen = 0;
  const attach = () => {
    const slot = document.querySelector('[data-testid="screen"]');
    if (slot && box.parentElement !== slot) {
      if (box.parentElement) ro.unobserve(box.parentElement);
      slot.appendChild(box);
      ro.observe(slot);
    }
    const dslot = document.querySelector('[data-testid="devtools"]');
    if (dslot && devtools.parentElement !== dslot) dslot.appendChild(devtools);
  };
  new MutationObserver(attach).observe(document.documentElement, { childList: true, subtree: true });
  attach();

  // 浏览器里的 AI 助手（WebMCP）能调用的工具；会改状态的操作在 webmcp.ts 里先弹确认
  registerTools({
    connected: () => state === "connected" && device.width > 0,
    device: () => device,
    rotation: () => rotation,
    connection: () => connection,
    async snapshot() {
      const v = renderer.shownVideo();
      if (v) {
        const oc = new OffscreenCanvas(v.displayWidth, v.displayHeight);
        oc.getContext("2d")!.drawImage(v, 0, 0);
        return { width: v.displayWidth, height: v.displayHeight, jpeg: await oc.convertToBlob({ type: "image/jpeg", quality: 0.8 }) };
      }
      const f = renderer.shown();
      if (!f) return null;
      // 帧里的 alpha 不可靠（画的时候只用 rgb），转成不透明再编码
      const px = new Uint8ClampedArray(f.pixels);
      for (let i = 3; i < px.length; i += 4) px[i] = 255;
      const oc = new OffscreenCanvas(f.width, f.height);
      oc.getContext("2d")!.putImageData(new ImageData(px, f.width, f.height), 0, 0);
      return { width: f.width, height: f.height, jpeg: await oc.convertToBlob({ type: "image/jpeg", quality: 0.8 }) };
    },
    send: (m) => conn.send(m),
    control: (m) => conn.control(m),
    avds: () => (refreshAvds() ? new Promise<AvdInfo[]>((res) => avdWaiters.push(res)) : Promise.resolve(avds ?? [])),
    webviews: () => conn.request({ t: "webviews" }).then((r) => ({ list: r.list, error: r.error })),
    navigate: (socket, id, address) => conn.request({ t: "navigate", socket, id, address })
      .then(({ ok, href, title, error }) => ({ ok, href, title, error })),
    async installApk(file, signal) {
      const before = new Set(uploads.list().map((i) => i.id));
      uploads.add([file]);
      const id = uploads.list().find((i) => !before.has(i.id))?.id;
      // 和网关 adb 长任务的超时一样是 10 分钟，到点不再等，安装本身不受影响
      const until = Date.now() + 10 * 60_000;
      for (;;) {
        const it = uploads.list().find((i) => i.id === id);
        if (!it) return { state: "failed", error: "Transfer record gone" };
        if (it.state === "done" || it.state === "failed") return { state: it.state, error: it.error };
        if (signal.aborted) return { state: it.state, error: "Caller cancelled the wait; install is still running, check the page for progress" };
        if (Date.now() > until) return { state: it.state, error: "Still not done after 10 minutes, check the page for progress" };
        await new Promise((r) => setTimeout(r, 500));
      }
    },
    confirm: (text) => window.confirm(text),
    phones: () => phones.current(),
    current: () => (state === "connected" ? { kind, deviceId } : null),
    caps: () => caps,
    logcatSupported: () => (gateway?.level ?? 0) >= LOGCAT_READ_LEVEL,
    readLogcat: (filter, limit) => conn.request({ t: "logcatRead", filter, limit }).then((r) => ({ lines: r.lines, error: r.error })),
  });

  const sent = (m: ClientMsg) => ({ ok: conn.send(m) });
  const ctl = (m: ClientMsg) => ({ ok: conn.control(m) });
  // 旧网关（不认 stopAvd）只能用 stop 停画面上这台，它立刻回、停完不推列表：这里隔一秒要一次列表，看到它停了才算停完。
  // 上限 STOP_OLD_MS（估的，和当时的网关 stopAvd 等的 10 秒加上读列表的时间差不多）；列表 LIST_WAIT_MS 没回就当这次没看到
  const STOP_OLD_MS = 15_000;
  const LIST_WAIT_MS = 3000;
  // "down"：和网关断了，要列表的请求发不出去；null：发出去了但 LIST_WAIT_MS 内没回
  const nextAvds = () => new Promise<AvdInfo[] | null | "down">((res) => {
    if (!refreshAvds()) return res("down");
    const t = setTimeout(() => res(null), LIST_WAIT_MS);
    avdWaiters.push((l) => {
      clearTimeout(t);
      res(l);
    });
  });
  const stopOld = async (name: string): Promise<{ ok: boolean; error?: string }> => {
    const onScreen = state === "connected" && avds?.some((a) => a.name === name && a.running === "grpc" && a.serial === serial);
    if (!onScreen) return { ok: false, error: tooOldText({ en: "stopping a device not on screen", zh: "停止没连在画面上的设备" }, INSTALL) };
    if (!conn.control({ t: "stop" })) return { ok: false, error: t({ en: "Not connected to the gateway, so nothing was sent. Try again once the gateway reconnects.", zh: "没有连上网关，操作没有发出。等网关重新连上后再试。" }) };
    const end = Date.now() + STOP_OLD_MS;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 1000));
      const list = await nextAvds();
      if (list === "down") return { ok: false, error: t({ en: "Disconnected from gateway, unknown whether the device stopped. Check the device list after reconnecting.", zh: "和网关断开了，不知道设备停了没有。等网关重新连上后看设备列表。" }) };
      if (list && !list.some((a) => a.name === name && a.running !== "no")) return { ok: true };
    }
    return { ok: false, error: t({ en: `Still running after ${STOP_OLD_MS / 1000} seconds, check the device list later`, zh: `等了 ${STOP_OLD_MS / 1000} 秒它还在运行，稍后看设备列表` }) };
  };
  const needName = (fn: string, args: unknown) => {
    const name = (args as { name?: unknown } | undefined)?.name;
    if (typeof name !== "string") throw new Error(`${fn} requires name`);
    return name;
  };
  const needPage = (fn: string, args: unknown) => {
    const a = args as { socket?: unknown; id?: unknown } | undefined;
    if (typeof a?.socket !== "string" || typeof a.id !== "string") throw new Error(`${fn} requires socket and id`);
    return { socket: a.socket, id: a.id };
  };

  const inspect = (page: { socket: string; id: string }) => {
    const gen = devtoolsGen;
    return conn.request({ t: "inspect", ...page }).then((r) => {
      if (gen !== devtoolsGen) return { cancelled: true };
      if ("url" in r) {
        if (!isDevtoolsSrc(r.url, String(GATEWAY_PORT))) return { error: t({ en: "DevTools page URL is untrusted and was rejected", zh: "DevTools 前端地址不可信，已拒绝打开" }) };
        devtoolsPage = page;
        devtools.src = r.url;
        return { opened: true };
      }
      if ("hint" in r) return { hint: r.hint };
      return { error: r.error, adbStuck: r.code === "adb-unresponsive" };
    });
  };

  return {
    call(name: string, args: { key?: string; text?: string; name?: string; address?: string; dir?: string } | undefined) {
      if (name === "emu.key") {
        if (typeof args?.key !== "string") throw new Error("emu.key requires key");
        return sent({ t: "key", key: args.key, eventType: "keypress" });
      }
      // 顺时针不带 dir，旧网关也照样能转；旧网关不认 dir，会把逆时针也转成顺时针
      if (name === "emu.rotate") return sent(args?.dir === "left" ? { t: "rotate", dir: "left" } : { t: "rotate" });
      if (name === "emu.hinge") return sent({ t: "hinge", angle: Number(args?.angle) });
      if (name === "emu.screenshot") return sent({ t: "screenshot" });
      // 确认框里点了"重启"才调用
      if (name === "emu.reboot") return state === "connected" ? ctl({ t: "reboot" }) : { ok: false };
      // 下一份列表到了再返回；没连上网关时直接给缓存
      if (name === "emu.avds") {
        if (!refreshAvds()) return avds ?? [];
        return new Promise<AvdInfo[]>((res) => avdWaiters.push(res));
      }
      if (name === "emu.start") return ctl({ t: "start", name: needName(name, args) });
      if (name === "emu.use") return ctl({ t: "use", name: needName(name, args) });
      if (name === "emu.stop") return state === "connected" ? ctl({ t: "stop" }) : { ok: false };
      // 提示条上的按钮调用，处在用户点击里
      if (name === "emu.copy") {
        if (typeof args?.text !== "string") throw new Error("emu.copy requires text");
        return navigator.clipboard.writeText(args.text).then(() => ({ ok: true }));
      }
      if (name === "emu.webviews") {
        // 读失败不抛：adbStuck 时页面要就地给出"重启模拟器"
        return conn.request({ t: "webviews" }).then((r) => ({ list: r.list, error: r.error, adbStuck: r.code === "adb-unresponsive" }));
      }
      // 检测、清除代理：失败不抛，error 给页面显示，adbStuck 时页面给出重启按钮
      if (name === "emu.proxyCheck" || name === "emu.proxyClear") {
        if (gateway !== undefined && gatewayBelow(gateway, PROXY_LEVEL)) return { ok: false, proxy: null, error: tooOldText({ en: "checking the network", zh: "检测网络" }, INSTALL), adbStuck: false };
        const failed = (e: Error) => ({ ok: false, proxy: null, error: e.message, adbStuck: false });
        if (name === "emu.proxyCheck") {
          return conn.request({ t: "proxyCheck" }).then((r) => ({ ok: r.ok ?? false, proxy: r.proxy, untrusted: r.untrusted ?? [], error: r.error ?? null, adbStuck: r.code === "adb-unresponsive" }), failed);
        }
        if (typeof args?.proxy !== "string") throw new Error("emu.proxyClear requires proxy");
        return conn.request({ t: "proxyClear", proxy: args.proxy }).then((r) => ({ ok: r.ok, proxy: null, error: r.error ?? null, adbStuck: r.code === "adb-unresponsive" }), failed);
      }
      // 拿到前端地址就在 testID="devtools" 的占位 View 里显示，返回 opened 让 TSX 展开控制台
      if (name === "emu.inspect") return inspect(needPage(name, args));
      // 页面列表里悬停：on 为 true 时网关把那个页面整个高亮。旧网关不认这条，会逐条写日志，不发
      if (name === "emu.indicatePage") {
        const on = (args as { on?: unknown } | undefined)?.on === true;
        if (gateway === undefined || gatewayBelow(gateway, INDICATE_LEVEL)) return { ok: false };
        return ctl({ t: "indicatePage", ...needPage(name, args), on });
      }
      if (name === "emu.devtoolsReload") {
        if (!devtoolsPage) return { ok: false };
        return inspect(devtoolsPage).then((r) => ({ ok: "opened" in r, ...r }));
      }
      // 断开 DevTools 连接，不然网关代理和 WebView 调试会话一直挂着
      if (name === "emu.devtoolsClose") {
        devtoolsGen++;
        devtoolsPage = null;
        devtools.src = "about:blank";
        return { ok: true };
      }
      if (name === "emu.navigate") {
        if (typeof args?.address !== "string") throw new Error("emu.navigate requires address");
        return conn.request({ t: "navigate", ...needPage(name, args), address: args.address })
          .then(({ ok, href, title, bridge, error, code }) => ({ ok, href, title, bridge, error, adbStuck: code === "adb-unresponsive" }));
      }
      // App 里的 nsh 页面：失败不抛，页面就地显示原因；adbStuck 时给出重启按钮
      if (name === "emu.nshApps") {
        return conn.request({ t: "nshApps" }).then(
          (r) => ({ apps: r.apps, error: r.error, adbStuck: r.code === "adb-unresponsive" }),
          (e: Error) => ({ apps: [], error: e.message, adbStuck: false }),
        );
      }
      if (name === "emu.nshOpen") {
        const a = args as { pkg?: unknown; id?: unknown; port?: unknown } | undefined;
        if (typeof a?.pkg !== "string" || typeof a.id !== "string" || (a.port !== undefined && typeof a.port !== "number")) throw new Error("emu.nshOpen requires pkg and id");
        return conn.request({ t: "nshOpen", pkg: a.pkg, id: a.id, ...(a.port === undefined ? {} : { port: a.port }) }).then(
          (r) => ({ ok: r.ok, error: r.error, adbStuck: r.code === "adb-unresponsive" }),
          (e: Error) => ({ ok: false, error: e.message, adbStuck: false }),
        );
      }
      // 失败不抛，页面就地显示原因；旧网关不认这条消息，等满超时后同样走这里
      if (name === "emu.renameAvd") {
        const displayName = (args as { displayName?: unknown } | undefined)?.displayName;
        if (typeof displayName !== "string") throw new Error("emu.renameAvd requires displayName");
        return conn.request({ t: "renameAvd", name: needName(name, args), displayName }).then(
          (r) => ({ ok: r.ok, error: r.error }),
          (e: Error) => ({ ok: false, error: (e.message.includes("没有回应") || e.message.includes("did not respond")) ? timeoutText(gateway, AVD_EDIT_LEVEL, { en: "renaming devices", zh: "改名" }, e.message, INSTALL) : e.message }),
        );
      }
      // 同上；删得慢（大目录、avdmanager 起 Java）时页面先超时，网关删完照样广播新列表
      // stop：运行中先停止再删。旧网关不认 stop，照旧回"先关闭这台设备再删除"
      if (name === "emu.deleteAvd") {
        const stop = (args as { stop?: unknown } | undefined)?.stop === true;
        return conn.request({ t: "deleteAvd", name: needName(name, args), ...(stop ? { stop: true as const } : {}) }, stop ? STOP_REPLY_MS : undefined).then(
          (r) => ({ ok: r.ok, error: r.error }),
          (e: Error) => ({ ok: false, error: (e.message.includes("没有回应") || e.message.includes("did not respond")) ? timeoutText(gateway, AVD_EDIT_LEVEL, { en: "deleting devices", zh: "删除设备" }, t({ en: `${e.message}: may still be deleting, check device list later`, zh: `${e.message}：可能还在删，稍后看设备列表` }), INSTALL) : e.message }),
        );
      }
      // 网关等设备真的停了才回（画面上这台、开机中、重启中的都行）。已知是旧网关（级别 < 2）时不发这条，改用 stopOld
      // 侧栏 MuMu 行上点了"启动"、确认了"关机"：状态变化随网关推来的 mumu 列表回来
      if (name === "emu.mumuLaunch") return ctl({ t: "mumuLaunch" });
      if (name === "emu.mumuOpen" || name === "emu.mumuClose") {
        const index = (args as { index?: unknown } | undefined)?.index;
        if (!Number.isInteger(index) || (index as number) < 0) throw new Error(`${name} requires index`);
        return ctl({ t: name === "emu.mumuOpen" ? "mumuOpen" : "mumuClose", index: index as number });
      }
      // 侧栏 iOS 模拟器行上点了"启动"、确认了"关机"：状态变化随 iosSims 列表回来
      if (name === "emu.iosSimOpen" || name === "emu.iosSimClose") {
        const udid = (args as { udid?: unknown } | undefined)?.udid;
        if (typeof udid !== "string" || !isIosSimUdid(udid)) throw new Error(`${name} requires udid`);
        return ctl({ t: name === "emu.iosSimOpen" ? "iosSimOpen" : "iosSimClose", udid });
      }
      // 创建 iOS 模拟器对话框：目录、创建（参数网关再核一遍）。创建最久等 130 秒：网关里 simctl create 最多 60 秒，再加刷新列表
      if (name === "emu.iosCatalog") return conn.request({ t: "iosCatalog" }, 30_000).then((r) => ({ catalog: r.catalog ?? null, error: r.error ?? null }));
      if (name === "emu.createIosSim") {
        const a = args as { name?: unknown; deviceType?: unknown; runtime?: unknown } | undefined;
        if (typeof a?.name !== "string" || typeof a.deviceType !== "string" || typeof a.runtime !== "string") throw new Error("emu.createIosSim requires name, deviceType, and runtime");
        return conn.request({ t: "createIosSim", name: a.name, deviceType: a.deviceType, runtime: a.runtime }, 130_000).then((r) => ({ udid: r.udid ?? null, error: r.error ?? null }));
      }
      if (name === "emu.stopAvd") {
        const target = needName(name, args);
        if (gateway !== undefined && gatewayBelow(gateway, AVD_STOP_LEVEL)) return stopOld(target);
        return conn.request({ t: "stopAvd", name: target }, STOP_REPLY_MS).then(
          (r) => ({ ok: r.ok, error: r.error }),
          (e: Error) => ({ ok: false, error: (e.message.includes("没有回应") || e.message.includes("did not respond")) ? timeoutText(gateway, AVD_STOP_LEVEL, { en: "stopping devices", zh: "停止设备" }, t({ en: `${e.message}: may still be stopping, check device list later`, zh: `${e.message}：可能还在停，稍后看设备列表` }), INSTALL) : e.message }),
        );
      }
      if (name === "emu.status") {
        return {
          state, serial, deviceId, kind, caps, device, upgrade, logcat: logcatOn(), nsh: nshOn(), painted, rev, rotation, gateway: gatewayNote, ...stats, avds, phones: phones.current(), mumu: mumu.current(), iosSims: iosSims.current(), mumuAppClosed: mumu.current() !== null && mumuAppClosed, boots: [...boots.values()].map((b) => b.last),
          env, installs, license, uploads: uploads.list(),
        };
      }
      if (name === "emu.logcatOpen" || name === "emu.logcatFilter") {
        const filter = (args as { filter?: LogFilter } | undefined)?.filter;
        if (!filter) throw new Error(`${name} requires filter`);
        return { ok: conn.send({ t: name === "emu.logcatOpen" ? "logcatOpen" : "logcatFilter", filter }) };
      }
      if (name === "emu.logcatClose") return { ok: conn.send({ t: "logcatClose" }) };
      // 旧网关不认这条，等满超时后同样回空列表
      if (name === "emu.logcatApps") {
        return conn.request({ t: "logcatApps" }).then((r) => ({ foreground: r.foreground, apps: r.apps }), () => ({ foreground: null, apps: [] }));
      }
      // 页面的「发送文件…」按钮调用，处在用户点击里
      if (name === "emu.pickFiles") {
        const why = dropBlocked();
        if (why) return { ok: false, error: why };
        picker.click();
        return { ok: true };
      }
      // 页面的菜单打开时调用：键盘焦点在画面（隐藏的 textarea）或 DevTools 的 iframe 上时让出来，
      // 接着按的 Escape 才到得了页面、关得掉菜单（从父页面 blur iframe 元素就能把焦点从里面拿出来，跨源的也行，2026-11-18 实测）
      if (name === "emu.releaseFocus") {
        const f = document.activeElement;
        if (f === ime || f === devtools) (f as HTMLElement).blur();
        return { ok: true };
      }
      if (name === "emu.uploadsClear") {
        uploads.clear();
        return { ok: true };
      }
      // 页面确认框里点了确认才调用
      if (name === "emu.install") {
        const ids = (args as { ids?: unknown } | undefined)?.ids;
        if (!Array.isArray(ids) || !ids.every((id) => (INSTALL_IDS as readonly unknown[]).includes(id))) throw new Error("emu.install requires ids");
        // 新一轮安装：上一轮的进度不再显示
        installs = [];
        setupEvent();
        return ctl({ t: "install", ids: ids as EnvItemId[] });
      }
      if (name === "emu.catalog") {
        const ok = conn.control({ t: "catalog" });
        return { ok, catalog, rev };
      }
      // 页面确认框里点了确认才调用
      if (name === "emu.createAvd") {
        const a = args as { name?: unknown; device?: unknown; image?: unknown } | undefined;
        if (typeof a?.name !== "string" || typeof a.device !== "string" || typeof a.image !== "string") throw new Error("emu.createAvd requires name, device, and image");
        installs = [];
        setupEvent();
        return ctl({ t: "createAvd", name: a.name, device: a.device, image: a.image });
      }
      // 带着页面上显示的那份许可证的 id：网关只认正在等的那份
      if (name === "emu.acceptLicenses" || name === "emu.rejectLicenses") {
        const id = (args as { id?: unknown } | undefined)?.id;
        if (typeof id !== "number") throw new Error(`${name} requires id`);
        return ctl({ t: name === "emu.acceptLicenses" ? "acceptLicenses" : "rejectLicenses", id });
      }
      if (name === "emu.site") return SITE;
      if (name === "emu.zoom") return parseZoom(readPref(ZOOM_KEY));
      if (name === "emu.setZoom") {
        const zoom = (args as { zoom?: unknown } | undefined)?.zoom;
        if (!ZOOM_STEPS.includes(zoom as number)) throw new Error(`emu.setZoom requires zoom: one of ${ZOOM_STEPS.join(", ")}`);
        return { ok: writePref(ZOOM_KEY, String(zoom)) };
      }
      if (name === "emu.theme") return parseTheme(readPref(THEME_KEY));
      if (name === "emu.setTheme") {
        const theme = (args as { theme?: unknown } | undefined)?.theme;
        if (!THEMES.includes(theme as never)) throw new Error("emu.setTheme requires theme: system, light, or dark");
        return { ok: writePref(THEME_KEY, theme as string) };
      }
      if (name === "emu.lang") return hostLang;
      if (name === "emu.setLang") {
        const lang = (args as { lang?: unknown } | undefined)?.lang;
        if (!LANGS.includes(lang as Lang)) throw new Error("emu.setLang needs lang: en or zh");
        hostLang = lang as Lang;
        if (gateway !== undefined) gatewayEvent();
        if (gateway !== undefined && !gatewayBelow(gateway, LANG_LEVEL)) conn.control({ t: "lang", lang: hostLang });
        return { ok: writePref(LANG_KEY, hostLang) };
      }
      // 侧栏收起与否，存在这台浏览器里
      if (name === "emu.sidebar") return { hidden: readPref(SIDEBAR_KEY) === "hidden" };
      if (name === "emu.setSidebar") {
        const hidden = (args as { hidden?: unknown } | undefined)?.hidden;
        if (typeof hidden !== "boolean") throw new Error("emu.setSidebar requires hidden");
        return { ok: writePref(SIDEBAR_KEY, hidden ? "hidden" : "shown") };
      }
      throw new Error(`no host function ${name}`);
    },
  };
}

// 不连网关（浏览器不支持）时代替连接：什么都发不出去
function idleConnection(): ReturnType<typeof createConnection> {
  return {
    send: () => false,
    control: () => false,
    sendBinary: () => false,
    request: () => Promise.reject(new Error(t({ en: "Not connected to the gateway", zh: "没有连接网关" }))),
    wake: () => {},
  };
}
