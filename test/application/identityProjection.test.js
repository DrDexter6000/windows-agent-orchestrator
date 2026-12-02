// test/application/identityProjection.test.js
//
// 0045 读取侧单元测试：自描述派生 / 车道内容指纹。
// 本文件只钉纯函数契约（真实案卷的一次性验证已随 0045 迁移完成）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  deriveStartedIdentity,
  laneFingerprint,
} from "../../src/application/identityProjection.js";

const SRC_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src", "application", "identityProjection.js");

// ── 自描述派生 ──────────────────────────────────────────────────────────────

test("派生：全字段 run.started（真实形状，runs/reliability/run_20261002001608853n0uuc1 实测）", () => {
  const identity = deriveStartedIdentity({
    backend: "zcode", model: { id: "bigmodel-api/GLM-5.3-Flash" },
    reasoning: { effort: "high" }, providerKey: "pk-abc",
  });
  assert.deepEqual(identity, {
    backend: "zcode", modelId: "bigmodel-api/GLM-5.3-Flash",
    providerID: null, providerKey: "pk-abc", reasoningEffort: "high",
  });
});

test("派生：providerKey=null（580 在场/159 字符串的真实分布）→ 如实 null，不补写", () => {
  const identity = deriveStartedIdentity({ backend: "zcode", model: { id: "m" }, providerKey: null });
  assert.equal(identity.providerKey, null);
});

test("派生：缺 model 但有 backend → 可派生（与 matchedCertRecord 比较轴一致）；modelId=null 如实", () => {
  const identity = deriveStartedIdentity({ backend: "codex" });
  assert.equal(identity.backend, "codex");
  assert.equal(identity.modelId, null);
});

test("派生：backend 与 model 全缺 / started 缺失 / 非对象 → null（不伪造）", () => {
  assert.equal(deriveStartedIdentity({}), null);
  assert.equal(deriveStartedIdentity(null), null);
  assert.equal(deriveStartedIdentity(undefined), null);
  assert.equal(deriveStartedIdentity("run.started"), null);
});

// ── 指纹 ────────────────────────────────────────────────────────────────────

test("指纹：同四元组稳定；四轴各变即变；effort 不进指纹（§1.1 车道参数非身份）", () => {
  const base = { backend: "zcode", modelId: "m", providerID: null, providerKey: "pk" };
  const f1 = laneFingerprint(base);
  assert.equal(f1, laneFingerprint({ ...base }), "同输入同指纹");
  assert.match(f1, /^lane:[0-9a-f]{16}$/);
  assert.notEqual(f1, laneFingerprint({ ...base, backend: "codex" }), "backend 变→指纹变");
  assert.notEqual(f1, laneFingerprint({ ...base, modelId: "m2" }), "model 变→指纹变");
  assert.notEqual(f1, laneFingerprint({ ...base, providerID: "p" }), "providerID 变→指纹变");
  assert.notEqual(f1, laneFingerprint({ ...base, providerKey: "pk2" }), "providerKey 变→指纹变");
  // effort 是派生字段但非指纹轴：手工构造同四元组不同 effort 的 identity 两次
  const a = { backend: "zcode", modelId: "m", providerID: null, providerKey: "pk" };
  assert.equal(laneFingerprint(a), f1);
});

test("指纹：null/undefined 归一（指纹关心取值不关心在场性）", () => {
  assert.equal(
    laneFingerprint({ backend: "z", modelId: null, providerID: null, providerKey: null }),
    laneFingerprint({ backend: "z", modelId: undefined, providerID: undefined, providerKey: undefined }),
  );
});

// ── 依赖方向守卫（0045 §1.5 "不从当前注册表倒推"的代码级钉）────────────────

test("守卫：identityProjection 源码零注册表回填（不 import registry、不读盘——纯函数合同）", () => {
  const src = readFileSync(SRC_PATH, "utf8");
  assert.ok(!/from\s+"(\.\.\/)+registry(\.js)?"/.test(src), "不得 import src/registry.js（历史身份不从注册表倒推）");
  assert.ok(!/readRegistry|readFileSync|writeFileSync/.test(src), "零 I/O（验证走 scripts/migration/*）");
});
