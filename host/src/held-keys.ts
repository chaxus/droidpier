import type { ClientMsg } from "../../shared/protocol.ts";

/** 跟踪当前按下但还没 keyup 的功能键，失焦时补发 keyup。 */
export function createHeldKeys(send: (m: ClientMsg) => void) {
  // 已发 keydown 但还没发 keyup 的 key 名
  const held = new Set<string>();
  /** 对所有还在按的键补发 keyup，然后清空。 */
  const releaseAll = (): void => {
    for (const key of held) {
      send({ t: "key", key, eventType: "keyup" });
    }
    held.clear();
  };

  return {
    /** 检查一条已发出的 key 消息，记录或清除 held 状态。 */
    onMsg(m: ClientMsg): void {
      if (m.t !== "key") return;
      if (m.eventType === "keydown") {
        held.add(m.key);
      } else if (m.eventType === "keyup") {
        held.delete(m.key);
      }
      // keypress 不记录
    },
    releaseAll,
    /** 页面上每个 keydown 都先经过这里：按下 Cmd 后，别的键松开时 macOS 不发 keyup，得趁现在补发，不然设备上一直按着。 */
    onKeyDown(key: string): void {
      if (key === "Meta") releaseAll();
    },
  };
}
