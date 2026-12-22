// modelFamily.test.js
//
// R9（决策 0023）：模型族系推断（src/application/modelFamily.js）契约测试。
//
// 定位（第 346 批修订，Owner 2026-12-21 路线重做批准）：展示为主；唯一的门控
// 消费方是 application/routeCheck.js（会审席位族系核对；未知不拦、--why 可越过），
// 其余消费面仍是展示闭集。测试钉住
// (a) 归一语义（剥 [1m] 后缀/取首段）、(b) backend 兜底、(c) 未识别 → 未知族系、
// (d) 真实入库模板七 worker 的族系事实、(e) 消费面闭集（除 routeCheck 这一处
// 门控例外与四个展示面外，dispatch/delivery/runManager 等控制面路径出现即红
// ——静态扫描 src 的 import 边）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

import { modelFamilyOf, familyLabel, UNKNOWN_FAMILY } from "../../src/application/modelFamily.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");

test("R9: model id 归一——剥 [..] 类后缀、取首段（/ 或 - 之前）命中族系", () => {
  assert.equal(modelFamilyOf({ modelId: "glm-5.3[1m]", backend: "claude-code" }), "glm",
    "glm-5.3[1m] → glm（[1m] 是上下文窗口后缀，不是族系差异）");
  assert.equal(modelFamilyOf({ modelId: "deepseek-v4-flash" }), "deepseek");
  assert.equal(modelFamilyOf({ modelId: "deepseek-v4-pro" }), "deepseek",
    "同族不同档（flash/pro）归同族系");
  assert.equal(modelFamilyOf({ modelId: "kimi-code/k3" }), "kimi", "kimi-code/k3 → kimi（取 / 前首段再取 - 前首段）");
  assert.equal(modelFamilyOf({ modelId: "claude-opus-5" }), "claude");
  assert.equal(modelFamilyOf({ modelId: "GLM-5.2" }), "glm", "大小写归一");
  assert.equal(modelFamilyOf({ modelId: "  kimi-code/k3  " }), "kimi", "首尾空白容忍");
});

test("R9: 无 model 块的 worker 按 backend 名兜底（tester/codex 形状）", () => {
  assert.equal(modelFamilyOf({ backend: "codex" }), "gpt",
    "无 model 块的 codex 车道兜底为 GPT 族系——与写了 gpt 型号的 codex 车道同族（决定 0090）");
  assert.equal(modelFamilyOf({ backend: "claude-code" }), "claude");
  // 已退役 backend 名（决定 0123 前的旧转录）不再命中兜底表 → UNKNOWN（不抛）。
  assert.equal(modelFamilyOf({ backend: "kimi-code" }), UNKNOWN_FAMILY);
  assert.equal(modelFamilyOf({ backend: "deepseek-harness" }), UNKNOWN_FAMILY);
});

test("R9: 未识别 → 未知族系（不猜）；model 优先于 backend 兜底", () => {
  assert.equal(modelFamilyOf({}), UNKNOWN_FAMILY, "无 model 无 backend → 未知");
  assert.equal(modelFamilyOf({ modelId: "totally-unknown-v9", backend: "mystery" }), UNKNOWN_FAMILY);
  assert.equal(modelFamilyOf({ backend: "some-future-backend" }), UNKNOWN_FAMILY,
    "backend 兜底表未列的后端 → 未知（不猜）");
  assert.equal(modelFamilyOf({ modelId: "glm-5.3[1m]", backend: "codex" }), "glm",
    "model id 命中时优先于 backend 兜底");
});

test("R9: familyLabel 展示标签闭集；未知 token 一律未知族系", () => {
  assert.equal(familyLabel("glm"), "GLM");
  assert.equal(familyLabel("deepseek"), "DeepSeek");
  assert.equal(familyLabel("gpt"), "GPT");
  assert.equal(familyLabel("minimax"), "MiniMax");
  assert.equal(modelFamilyOf({ modelId: "codex-mini-latest" }), "gpt", "codex 系型号归 GPT 族系");
  assert.equal(familyLabel("codex"), UNKNOWN_FAMILY, "codex 不再是独立族系 token（决定 0090）");
  assert.equal(familyLabel("no-such-family"), UNKNOWN_FAMILY);
  assert.equal(familyLabel(undefined), UNKNOWN_FAMILY);
});

test("2026-12-21: MiniMax 族系——modelId 首段直接命中（MiniMax-M4 一类），不需要 backend 兜底", () => {
  assert.equal(modelFamilyOf({ modelId: "MiniMax-M4" }), "minimax", "大小写归一 + 首段命中");
  assert.equal(modelFamilyOf({ modelId: "minimax-m2.5" }), "minimax", "同族不同档归同族系");
  assert.equal(modelFamilyOf({ backend: "minimax-code" }), UNKNOWN_FAMILY,
    "backend 兜底表不列 minimax-code：modelId 命中不了就诚实未知（不猜）");
});

test("R9: 车道表九车道的族系事实（doc↔config 对账锚；模板退役后以 config/lanes.json 为准）", () => {
  const parsed = JSON.parse(readFileSync(join(ROOT, "config", "lanes.json"), "utf8"));
  const expect = {
    // 0046 §5 步⑥：模板=车道键形状（模型名席位），族系事实按车道对账。
    "glm-pro": "glm",
    "glm-flash": "glm", // GLM-5 系首个原生多模态；researcher 复用政策承载车道
    kimi: "kimi",
    sol: "gpt", // gpt-6.1-sol（0046 §1.5 升主力）
    astra: "gpt", // gpt-6-astra（auditor 家族落点）
    opus: "claude",
    fable: "claude",
    "deepseek-pro": "deepseek",
    "deepseek-flash": "deepseek",
  };
  for (const [id, family] of Object.entries(expect)) {
    const agent = (parsed.lanes ?? []).find((lane) => lane.id === id);
    assert.ok(agent, `车道表缺车道 ${id}`);
    assert.equal(modelFamilyOf({ modelId: agent.model?.id, backend: agent.backend }), family,
      `${id}（model=${agent.model?.id ?? "无"}, backend=${agent.backend}）应推断为 ${family}`);
  }
});

test("R9 守卫(346 修订): 消费面闭集——唯一门控消费方 routeCheck + 四个展示面；其余控制面路径出现即红", () => {
  // 递归收集 src/**/*.js，抽取静态 import；modelFamily 的消费面必须是
  // "展示面 + 唯一门控例外（routeCheck）"的闭集。
  const consumers = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".js")) {
        const text = readFileSync(full, "utf8");
        if (/from\s+["']\.\.?\/(?:application\/)?modelFamily\.js["']/.test(text)) {
          consumers.push(full.replace(/\\/g, "/").split("/src/")[1]);
        }
      }
    }
  };
  walk(join(ROOT, "src"));
  // 展示面闭集：panelReadiness（共享推导）、onboarding 命令层（族系展示标签）、
  // panelDerivation（0065：对抗性派生的族系维——advisory 事实输出进 panel 记录，
  // 同为展示级非门控）、laneProfile（0090：画像读取面的族系列，进
  // lead_preflight.lanes 与 wao lanes）；外加唯一门控例外 routeCheck（第 346 批，
  // Owner 2026-12-21 路线重做批准：会审席位族系核对，未知不拦、--why 可越过）。
  // 其余 dispatch/delivery/runManager 等控制面路径出现即红。
  assert.deepEqual(consumers.sort(), ["application/laneProfile.js", "application/panelDerivation.js", "application/panelReadiness.js", "application/routeCheck.js", "commands/onboarding.js"],
    `modelFamily 消费面必须是"展示闭集 + 唯一门控例外 routeCheck"，实际：${consumers.join(", ")}`);
});

test("R9 守卫(346 修订): 模块头声明唯一门控消费方（防未来被当第二个门控引用）", () => {
  const text = readFileSync(join(ROOT, "src", "application", "modelFamily.js"), "utf8");
  assert.ok(text.includes("展示为主"), "模块头必须声明展示为主");
  assert.ok(text.includes("唯一的门控消费方是 application/routeCheck.js"), "模块头必须点名唯一门控消费方 routeCheck");
  assert.ok(text.includes("未知族系不拦"), "模块头必须写明未知不拦");
  assert.ok(text.includes("--why 可越过"), "模块头必须写明 --why 可越过");
  assert.ok(text.includes("dispatch/delivery 路径仍然禁止 import"), "模块头必须保留其余控制面的禁令");
});

// 2026-10-04 census 抓获补漏的行为钉：kimi-web 与 Kimi 同族（同二进制同
// K 血统）。zcode 有意 UNKNOWN
// （多 provider 宿主，无单一族系缺省——见 modelFamily.js 表注）。
test("2026-10-04: kimi-web 后端兜底族系 = kimi（census 补漏）；zcode 兜底 = 诚实 UNKNOWN", () => {
  assert.equal(modelFamilyOf({ backend: "kimi-web" }), "kimi",
    "kimi-web 席位 modelId 不可解析时兜底到 kimi 族");
  assert.equal(modelFamilyOf({ backend: "zcode" }), UNKNOWN_FAMILY,
    "zcode 多 provider 宿主无单一缺省族系——UNKNOWN 是诚实值，不是漏登");
});
