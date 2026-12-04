// test/nodeVersionGuard.test.js
//
// TD-40：Node 版本校验守卫（零依赖约束下靠 engines + 启动校验守住 OS 级进程隔离）。
// 行业最佳实践 = taskkill /T/F（WAO 现状，主动 abort）+ 复用内置 Job Object（被动：父死全杀）。
// 自定义 Job Object 违反零依赖且业界无人这样做。故 TD-40 重定义为 engines+启动校验。
//
// 现行支持区间（Owner 2026-12-04 决定）：Node 22 全部小版本 + Node 24 >= 24.23.0；
// 其余（v24 < 24.23.0、v23、v25+、< v22）一律拒绝。区间只在 src/nodeVersionGuard.js
// 判定，本文件按边界取值钉死。
// 纯函数 checkNodeVersion(versionString) → {ok, blocked?, reason?}。

import test from "node:test";
import assert from "node:assert/strict";
import { checkNodeVersion } from "../../src/nodeVersionGuard.js";

// ===== v22 全放行（任意小版本）=====
test("v22 任意小版本放行", () => {
  for (const v of ["v22.0.0", "v22.11.0", "v22.13.1", "v22.20.0", "v22.23.1", "v22.99.99"]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, true, `${v} 应放行`);
    assert.equal(r.blocked, undefined);
  }
});

test("v22 无 v 前缀也放行", () => {
  const r = checkNodeVersion("22.13.1");
  assert.equal(r.ok, true);
});

// ===== v24：只有 >= 24.23.0 放行 =====
test("v24 >= 24.23.0 放行（含边界 24.23.0 与更高的 24.x）", () => {
  for (const v of ["v24.23.0", "v24.23.1", "v24.24.0", "v24.30.1", "v24.100.0"]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, true, `${v} 应放行（v24 的放行下限是 24.23.0）`);
  }
});

test("v24 < 24.23.0 拒绝（24.22.9 是下限之下最大的形态之一）", () => {
  for (const v of ["v24.0.0", "v24.13.1", "v24.22.9", "v24.22.99"]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, false, `${v} 应拒绝（低于 24.23.0）`);
    assert.ok(r.blocked, `${v} 应标 blocked`);
    assert.match(r.reason, /Node 22 或 Node 24（≥24\.23\.0）/, "reason 写明现行支持区间");
    assert.match(r.reason, /package\.json 的 engines\.node/, "reason 指到 package.json 的 engines.node（不是 .nvmrc）");
    assert.doesNotMatch(r.reason, /\.nvmrc/, "reason 不得把支持区间指向 .nvmrc（它只写本机默认 22）");
  }
});

// ===== 其它 major 一律拒绝 =====
test("v23（奇数不稳定版）拒绝——不是生产 lane", () => {
  for (const v of ["v23.0.0", "v23.5.0", "v23.11.1"]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, false, `${v} 应拒绝`);
    assert.ok(r.blocked);
    assert.match(r.reason, /Node 22 或 Node 24（≥24\.23\.0）/, "reason 写明现行支持区间");
  }
});

test("v25 及以后的 major 拒绝（未认证 major 不得静默放行）", () => {
  for (const v of ["v25.0.0", "v26.13.1", "v30.0.0"]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, false, `${v} 未认证 major 应被拒绝`);
    assert.ok(/Node 22 或 Node 24（≥24\.23\.0）/.test(r.reason), `${v} reason 写明支持区间`);
  }
});

test("v21 及更低拒绝（低于支持区间下限）", () => {
  for (const v of ["v20.18.0", "v21.7.0", "v18.0.0", "v16.20.2"]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, false, `${v} 应拒（低于 v22）`);
    assert.match(r.reason, /Node 22 或 Node 24（≥24\.23\.0）/, `${v} reason 写明支持区间`);
  }
});

// ===== 坏输入不崩 =====
test("坏版本字符串 → ok:false（不抛错）", () => {
  for (const v of ["", "notaversion", "v", "abc", "v22", "v22.13", null, undefined]) {
    const r = checkNodeVersion(v);
    assert.equal(r.ok, false, `${JSON.stringify(v)} 应 ok:false`);
    assert.ok(r.reason, "坏输入也应有 reason");
  }
});
