import { test } from "node:test";
import assert from "node:assert/strict";
import { nshItems, parseDevPort } from "../../ui/nsh-open.ts";

const pkg = (id: string, name: string, version = "1.0.0") => ({ id, name, version, build: 1 });

test("nshItems：一个 App 时标题是名字和版本", () => {
  assert.deepEqual(nshItems([{ pkg: "com.a", packages: [pkg("com.a.nsh.home", "Home"), pkg("com.a.nsh.fund", "Fund", "")] }]), [
    { value: "com.a/com.a.nsh.home", title: "Home 1.0.0", pkg: "com.a", id: "com.a.nsh.home" },
    { value: "com.a/com.a.nsh.fund", title: "Fund", pkg: "com.a", id: "com.a.nsh.fund" },
  ]);
});

test("nshItems：不止一个 App 时标题带包名，同一个 nsh 包在两个 App 里各是一项", () => {
  const items = nshItems([
    { pkg: "com.a", packages: [pkg("x.home", "Home")] },
    { pkg: "com.b", packages: [pkg("x.home", "Home")] },
  ]);
  assert.deepEqual(items.map((i) => [i.value, i.title]), [["com.a/x.home", "Home 1.0.0 · com.a"], ["com.b/x.home", "Home 1.0.0 · com.b"]]);
});

test("parseDevPort：空着是打开自带的，1–65535 是端口，别的写法不认", () => {
  assert.equal(parseDevPort(""), undefined);
  assert.equal(parseDevPort("  "), undefined);
  assert.equal(parseDevPort(" 8790 "), 8790);
  assert.equal(parseDevPort("0"), null);
  assert.equal(parseDevPort("65536"), null);
  assert.equal(parseDevPort("8790a"), null);
  assert.equal(parseDevPort("-1"), null);
});
