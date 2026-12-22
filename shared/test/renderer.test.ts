import { test } from "node:test";
import assert from "node:assert/strict";
import { createRenderer } from "../../host/src/renderer.ts";

/** 假画布：WebGL 调用都不做事；requestAnimationFrame 攒着，flush 时才画。 */
function setup(t: import("node:test").TestContext) {
  const gl = new Proxy({}, { get: (_, k) => (/^[A-Z]/.test(String(k)) ? 1 : () => ({})) });
  const jobs: (() => void)[] = [];
  const g = globalThis as { requestAnimationFrame?: unknown };
  const before = g.requestAnimationFrame;
  g.requestAnimationFrame = (f: () => void) => jobs.push(f);
  t.after(() => { g.requestAnimationFrame = before; });
  const draws: (number | null)[] = [];
  const r = createRenderer({ getContext: () => gl, width: 0, height: 0 } as unknown as HTMLCanvasElement, (ts) => draws.push(ts));
  return { r, draws, flush: () => { for (const f of jobs.splice(0)) f(); } };
}
const videoFrame = () => {
  const f = { displayWidth: 2, displayHeight: 2, closed: 0, close: () => void f.closed++ };
  return f;
};

test("dropPending：还没画的旧帧不再画，之后来的新帧照常画", (t) => {
  const { r, draws, flush } = setup(t);
  r.put(new Uint8Array(16), 2, 2, 1);
  r.dropPending();
  flush();
  assert.deepEqual(draws, []);
  assert.equal(r.shown(), null);
  r.put(new Uint8Array(16), 2, 2, 2);
  flush();
  assert.deepEqual(draws, [2]);
});

test("dropPending：还没画的视频帧要释放，已经画上的那帧不动", (t) => {
  const { r, draws, flush } = setup(t);
  const drawn = videoFrame(), waiting = videoFrame();
  r.putVideoFrame(drawn as unknown as VideoFrame);
  flush();
  r.putVideoFrame(waiting as unknown as VideoFrame);
  r.dropPending();
  flush();
  assert.deepEqual(draws, [null]);
  assert.equal(waiting.closed, 1);
  assert.equal(drawn.closed, 0);
  assert.equal(r.shownVideo(), drawn);
});
