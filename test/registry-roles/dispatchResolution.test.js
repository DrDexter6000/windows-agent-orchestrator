// test/registry-roles/dispatchResolution.test.js
//
// 0045 写侧第一增量 W1 单元测试：lanes.json 结构守卫（G1/G2）+ 跨文件绑定校验 +
// 派发目标解析（二选一闭集/别名注解/严格轴比对/错误形状三原则）+ wiringAgent
// 过渡绊线。R3 会审（consult_20261005185623675eln792）裁定语义的机器钉。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ID_RE, RESOLVED_FROM, DISPATCH_ERROR_CODES,
  loadLanesConfig, lanesDocFromRaw, validateLanesStructure, resolveDispatchTarget,
  laneDispatchHold, validDispatchHold, dispatchHoldAdvisoryLine, DISPATCH_HOLD_MAX_CHARS,
} from "../../src/dispatchResolution.js";
import { registryFromDoc, makeLaneFactsHandle, validateRegistryBlocks } from "../../src/registry.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const LIVE = loadLanesConfig();
const ROLES = readdirSync(join(REPO_ROOT, "config", "roles"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => f.slice(0, -3));
// 注册表结构投影：干净检出无私有 config/agents.json（gitignored，R4 auditor_claude
// 实证旧写法在隔离 worktree ENOENT 全红）——入库 fixture 为默认，私有件在场时
// 活体跨文件校验另测（skip-if-absent 显式标注）。
// TD-214（2026-10-06 双席会审裁定 B）：确定性套件只读 tracked fixture——删除
// "有 live 就读 live"的双源回退（同一断言在两种检出下对着两份数据：worktree/
// 干净检出无私有注册表时行为漂移，当日交付验证假红的根因）。live 注册表合规
// 归 doctor/registry validate 面，不进 npm test。fixture 与 lanes.json/example
// 的一致性由 lanesTraits/独立守卫钉（tracked 对 tracked）。
function readRegistryProjection() {
  const doc = JSON.parse(readFileSync(join(REPO_ROOT, "test", "fixtures", "lanes-agents.fixture.json"), "utf8"));
  return { source: "fixture", doc };
}
const REGISTRY_PROJECTION = readRegistryProjection();
// 第 160 批：解析器的 registryAgents 输入 = 合成后的**生效条目**（生产形状：
// laneOverrides 启用的车道 + 自包含条目）。
const REG = Object.fromEntries(
  registryFromDoc(REGISTRY_PROJECTION.doc, LIVE).effectiveEntries(),
);

// ── 活体基线钉（G7 冻结快照：改 lanes.json 必须同 diff 看到这里） ────────────

test("W1 活体：config/lanes.json 17 车道/0 别名/4 角色，结构零 issue（0046 步⑧ -gpt-sol-56；第 98 批 +fable；第 149 批 +sonnet；第 251 批 +minimax；第 252 批 +carbon/neon/hydrogen；第 318 批 +sonnet-agy/opus-agy；第 336 批 hydrogen→helium；第 357 批 +kimi-flash）", () => {
  assert.ok(LIVE.ok, `结构 issues 必须为空，实际：${JSON.stringify(LIVE.issues)}`);
  assert.equal(LIVE.lanes.length, 17);
  const aliases = LIVE.lanes.flatMap((l) => Object.keys(l.aliases ?? {}));
  assert.equal(aliases.length, 0, "0046 步⑥：旧席位名别名表全数清空（机制保留=空表合法）");
  assert.deepEqual(ROLES.sort(), ["auditor", "coder", "researcher", "tester"],
    "0046 步⑤：coder_hq/coder_low/coder_mm 合并为 coder（角色库=config/roles 目录清单；"
      + "LIVE.rolesHint 随别名表清空而为空——那是别名派生 hint，非角色库权威）");
});

test("W1 活体：tracked fixture 两块的归属校验零 issue，合成出 10 条启用车道的生效条目", () => {
  const { issues, infos } = validateRegistryBlocks(REGISTRY_PROJECTION.doc, LIVE);
  assert.deepEqual(issues, [], `块级 issue 必须为空：${JSON.stringify(issues)}`);
  assert.deepEqual(infos, [], "没有退役覆盖");
  const entries = registryFromDoc(REGISTRY_PROJECTION.doc, LIVE).effectiveEntries();
  assert.equal(entries.length, 10, "fixture 启用的 10 条车道都在生效条目里");
  for (const [id, entry] of entries) {
    assert.equal(entry.backend, LIVE.lanes.find((l) => l.id === id).backend, `${id} 的 backend 来自车道表`);
  }
});

test("W1 闭集钉：RESOLVED_FROM / DISPATCH_ERROR_CODES / ID_RE", () => {
  assert.deepEqual([...RESOLVED_FROM], ["alias", "explicit", "legacy-agent"]);
  assert.deepEqual([...DISPATCH_ERROR_CODES], [
    "unknown_lane", "unknown_role", "dispatch_selector_invalid", "unknown_agent",
    "lane_not_enabled", "lanes_config_invalid",
  ]);
  assert.ok(ID_RE.test("glm-flash"));
  assert.ok(!ID_RE.test("GLM_Flash"), "大写/下划线不进字母表");
  assert.ok(!ID_RE.test("../etc/passwd"), "路径穿越形不进字母表（received 回显白名单同此）");
});

// ── R4 守卫加固 ────────────────────────────────────────────────────────────

test("W3a 映射冻结（R4 红队'标签互换'防御）：laneId→轴/wiringAgent/别名→role 全结构快照", () => {
  // 任何改绑（含内容对调保 id 原位的标签互换攻击）都会改变此快照——改绑必须
  // 同 diff 更新本钉，评审可见。
  const snapshot = LIVE.lanes.map((l) => ({
    id: l.id, backend: l.backend, modelId: l.model?.id ?? null,
    effort: l.reasoning?.effort ?? null,
    aliases: Object.fromEntries(Object.entries(l.aliases ?? {}).map(([a, s]) => [a, s.role])),
  })).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(snapshot, [
    { id: "astra", backend: "codex", modelId: "gpt-6.3-astra", effort: "medium", aliases: {} },
    { id: "carbon", backend: "antigravity-cli", modelId: "gemini-4-carbon", effort: "medium", aliases: {} },
    { id: "deepseek-flash", backend: "deepseek-acp", modelId: "deepseek-flash", effort: "max", aliases: {} },
    { id: "deepseek-pro", backend: "deepseek-acp", modelId: "deepseek-v4-pro", effort: "max", aliases: {} },
    { id: "fable", backend: "claude-code", modelId: "claude-fable-5-2", effort: "high", aliases: {} },
    { id: "glm-flash", backend: "zcode", modelId: "bigmodel-api/GLM-5.3-Flash", effort: "max", aliases: {} },
    { id: "glm-pro", backend: "zcode", modelId: "bigmodel-api/GLM-5.4", effort: "max", aliases: {} },
    { id: "helium", backend: "antigravity-cli", modelId: "gemini-helium", effort: "xhigh", aliases: {} },
    { id: "kimi", backend: "kimi-web", modelId: "kimi-code/k3.1-pro", effort: null, aliases: {} },
    { id: "kimi-flash", backend: "kimi-web", modelId: "kimi-code/k3.2-flash", effort: null, aliases: {} },
    { id: "minimax", backend: "minimax-code", modelId: "MiniMax-M4", effort: "max", aliases: {} },
    { id: "neon", backend: "antigravity-cli", modelId: "gemini-4-neon", effort: "high", aliases: {} },
    { id: "opus", backend: "claude-code", modelId: "claude-opus-5-6", effort: "high", aliases: {} },
    { id: "opus-agy", backend: "antigravity-cli", modelId: "claude-opus-5-5", effort: "high", aliases: {} },
    { id: "sol", backend: "codex", modelId: "gpt-6.2-sol", effort: "high", aliases: {} },
    { id: "sonnet", backend: "claude-code", modelId: "claude-sonnet-5-6", effort: "xhigh", aliases: {} },
    { id: "sonnet-agy", backend: "antigravity-cli", modelId: "claude-sonnet-5-5", effort: "high", aliases: {} },
  ]);
  // 0046 §5 步②（2026-10-06）：车道键模型名化重键（kimi-k3→kimi/gpt-astra→astra/
  // gpt-sol-61→sol/claude-opus→opus/ds-acp→deepseek-pro；glm 系与 gpt-sol-56 不变，
  // 后者待⑧步删除）。旧键只留在历史转录里，不作为显示或派发的输入。
  // 0046 §5 步③④b：effort 原子批（sol/astra/opus→high、glm 双道→max；kimi 通道
  // 不表达保持 null）+deepseek 双车道（pro=deepseek-v4-pro/flash=deepseek-flash，
  // 双字段 model 形状，flash 无历史别名=空表）。
  // 0046 §5 步⑤⑥：角色库合并（coder_hq/coder_low/coder_mm→coder）+别名表全清空。
  // 0046 §5 步⑧：gpt-sol-56 车道删除（sol 全量认证绿后执行）。
  // 2026-10-10 Owner 裁定：astra effort high→medium（medium 档认证取证待重跑；
  // 派发门禁不受影响——TD-186：effort 不进门禁身份，仅认证证据适用性视图暂 mismatched）。
  // 第 251 批：+minimax 车道（minimax-code 后端/MiniMax-M4/effort=max——Owner 12-09 定最高档）。
  // 第 252 批：+carbon/neon/hydrogen（第 336 批换成 helium）三条车道（antigravity-cli 后端，effort medium/high/xhigh）。
  // 第 318 批：+sonnet-agy/opus-agy（antigravity-cli 后端，Claude 模型，effort high）。
  // 第 358 批：opus、sonnet 换到 claude-opus-5-6 / claude-sonnet-5-6（Claude Code 2.1.354 起可用）。
  // 第 357 批：+kimi-flash（kimi-web 后端/kimi-code/k3.2-flash，effort 不配，与 kimi 共用本地 serve）。
});

test("W3a 守卫消费（R4）：结构 issues——explicit 整表拒 lanes_config_invalid；alias 降级", () => {
  const badDoc = { ...LIVE, issues: ["lane id \"x\" 重复"] };
  const explicit = R({ lanesDoc: badDoc, lane: "glm-flash", role: "researcher" });
  assert.equal(explicit.kind, "error");
  assert.equal(explicit.code, "lanes_config_invalid");
  assert.match(explicit.message, /整表拒绝/);
  // W4d：坏表 alias → 不再经别名执行路径；researcher 非 registry 键 → unknown_agent（不再静默 legacy）
  const alias = R({ lanesDoc: badDoc, agentId: "researcher" });
  assert.equal(alias.kind, "error");
  assert.equal(alias.code, "unknown_agent", "alias 侧结构坏表=解析拒绝面（W4d：别名已执行化，坏表不可静默降级直查）");
});

test("W4d wiringAgent 禁用（G8 结构化）：lanes.json 含过渡字段 → 结构红", () => {
  const doctored = JSON.parse(readFileSync(join(REPO_ROOT, "config", "lanes.json"), "utf8"));
  doctored.lanes[0].wiringAgent = "some-seat";
  const v = validateLanesStructure(doctored);
  assert.ok(v.some((issue) => issue.includes("wiringAgent") && issue.includes("禁用")), "过渡字段结构性拒绝");
});



// ── 解析：二选一闭集（八种参数组合） ────────────────────────────────────────

// 解析器接**注册表句柄**（车道信息唯一合成入口）：测试句柄与生产句柄同一取用面
// （lanesDoc + listAgents）——注入形状变了，解析语义与断言不变。
const handleOf = (lanesDoc, registryAgents) => ({
  lanesDoc,
  listAgents: () => Object.entries(registryAgents).map(([id, entry]) => ({ id, ...entry })),
});
const R = ({ lanesDoc = LIVE, registryAgents = REG, ...over } = {}) => resolveDispatchTarget({
  handle: handleOf(lanesDoc, registryAgents), roleLibrary: ROLES, ...over,
});

test("W1 解析：alias 命中（机制钉，注入夹具车道表；0046 步⑥ 活体别名表已清空）", () => {
  // 车道接线取自在库车道表（不写当前型号字面值，升级型号时这里跟着走）。
  const flash = LIVE.lanes.find((l) => l.id === "glm-flash");
  const doc = { lanes: [{ id: flash.id, backend: flash.backend, model: flash.model, reasoning: flash.reasoning, aliases: { researcher: { role: "researcher" } } }], sha256: "fixture-alias" };
  const r = R({ agentId: "researcher", lanesDoc: doc });
  assert.equal(r.kind, "resolved");
  assert.equal(r.source, "alias");
  assert.equal(r.agentId, "glm-flash", "W4d：别名=执行——agentId=车道键（接线直取）");
  assert.equal(r.laneId, "glm-flash");
  assert.equal(r.roleId, "researcher");
  assert.equal(r.wiringAgent, undefined, "过渡字段已退役");
});

test("W1 解析：legacy-agent——注册表键在但不在车道表（如临时直配车道键）→ 无注解零破坏", () => {
  // W4d：车道键注册表+空车道表 → 直查形状（无别名可解析=legacy）
  const r = R({ agentId: "glm-flash", lanesDoc: { lanes: [], sha256: "x" } });
  assert.equal(r.source, "legacy-agent");
  assert.equal(r.laneId, null);
});

test("W1 解析：explicit lane+role → wiringAgent 执行 + 身份注记", () => {
  const r = R({ lane: "opus", role: "tester" });
  assert.equal(r.kind, "resolved");
  assert.equal(r.source, "explicit");
  assert.equal(r.agentId, "opus", "W4d：agentId=车道键（接线直取）；0046 步②：claude-opus→opus 重键");
  assert.equal(r.laneId, "opus");
  assert.equal(r.roleId, "tester");
});

test("W1 解析：八种输入组合的闭集判定（混用/缺半/全空/空串冒充）", () => {
  assert.equal(R({ agentId: "researcher", lane: "glm-flash", role: "researcher" }).code, "dispatch_selector_invalid");
  assert.equal(R({ agentId: "researcher", role: "researcher" }).code, "dispatch_selector_invalid");
  assert.equal(R({ lane: "glm-flash" }).code, "dispatch_selector_invalid");
  assert.equal(R({ role: "researcher" }).code, "dispatch_selector_invalid");
  assert.equal(R({}).code, "dispatch_selector_invalid");
  assert.equal(R({ lane: "", role: "" }).code, "dispatch_selector_invalid", "空串不许 truthy 冒充未提供");
  assert.equal(R({ agentId: "" }).code, "dispatch_selector_invalid");
  assert.equal(R({ agentId: null, lane: null, role: null }).code, "dispatch_selector_invalid");
});

// ── 错误形状三原则 ──────────────────────────────────────────────────────────

test("W1 错误：unknown_lane/unknown_role/unknown_agent——码+received 回显白名单+完整 choices", () => {
  const lane = R({ lane: "glm-flsh", role: "researcher" });
  assert.equal(lane.code, "unknown_lane");
  assert.equal(lane.received.lane, "glm-flsh");
  assert.deepEqual(lane.choices.lanes, LIVE.lanes.map((l) => l.id).sort(), "合法 lane 全集（不截断冒充全集）");
  const own = R({ lane: "my-lane", role: "researcher", registryAgents: { ...REG, "my-lane": { backend: "codex" } } });
  assert.equal(own.code, "unknown_lane");
  assert.match(own.message, /只按 agentId 派/, "私有注册表的车道给出正确派法");
  const role = R({ lane: "glm-flash", role: "reviewer" });
  assert.equal(role.code, "unknown_role");
  assert.deepEqual(role.choices.roles, ["auditor", "coder", "researcher", "tester"], "0046 步⑤：合并后角色库");
  const agent = R({ agentId: "ghost" });
  assert.equal(agent.code, "unknown_agent");
  assert.ok(Array.isArray(agent.choices.aliases), "choices.aliases 恒为数组（0046 步⑥ 后活体为空数组）");
  // 非规范字符：received 换固定标记不透传（安全形状纪律）
  const evil = R({ lane: "../etc/passwd", role: "researcher" });
  assert.equal(evil.code, "unknown_lane");
  assert.equal(evil.received.lane, "<未回显：非规范字符>");
});

test("W1 b158a：私有残留四轴与车道表不一致 → 照常解析（G4 注册表赢即拒已退役）", () => {
  // Owner 2026-11-27 决定：车道表是四轴唯一出处（registry.js effectiveRegistryView
  // 合并），私有残留不一致只给事实（doctor/lead_preflight/wao lanes 观察面），
  // 不再拒绝派发。旧用例的 lane_not_enabled 轴拒绝随 G4 退役（"接线缺席"
  // 的拒绝保留，见 W1 错误闭集用例）。
  const flash = LIVE.lanes.find((l) => l.id === "glm-flash");
  const doctored = JSON.parse(readFileSync(join(REPO_ROOT, "config", "lanes.json"), "utf8"));
  doctored.lanes.find((l) => l.id === "glm-flash").model = { id: `${flash.model.id}-swapped` };
  const doc = { ...LIVE, lanes: doctored.lanes };
  const r = R({ lanesDoc: doc, lane: "glm-flash", role: "researcher" });
  assert.equal(r.kind, "resolved");
  assert.equal(r.source, "explicit");
  assert.equal(r.agentId, "glm-flash");
  // effort 维同样只给事实（auditor R3 的"不许展示一值执行另一值"由合并解决：
  // 执行值=车道表值，私有残留不参与）
  const doctored2 = JSON.parse(readFileSync(join(REPO_ROOT, "config", "lanes.json"), "utf8"));
  doctored2.lanes.find((l) => l.id === "glm-flash").reasoning = { effort: flash.reasoning?.effort === "xhigh" ? "high" : "xhigh" };
  const r2 = R({ lanesDoc: { ...LIVE, lanes: doctored2.lanes }, lane: "glm-flash", role: "researcher" });
  assert.equal(r2.kind, "resolved");
});

// ── 结构守卫（G1/G2 负例，直接打真校验器 validateLanesStructure） ────────────

test("W1 守卫：未知键/重复 lane id/别名双挂/wiringAgent 双引用/同轴重复/非法别名值 → 整文件拒", () => {
  const v = (doc) => validateLanesStructure(doc);
  // W4d 终局形状：无 wiringAgent（含它=结构红）。
  const base = { id: "t1", backend: "zcode", model: { id: "m" }, reasoning: { effort: "high" }, certification: { profile: "delta" }, aliases: { coder_low: { role: "coder_low" } } };
  assert.ok(v({ schema: 2, lanes: [{ ...base, evilKey: 1 }] }).length > 0, "未知键拒（G1）");
  assert.ok(v({ schema: 2, lanes: [base, { ...base }] }).length > 0, "重复 lane id 拒");
  assert.ok(v({ schema: 2, lanes: [base, { ...base, id: "t2" }] }).length > 0, "别名跨车道双挂拒（G2 劫持面）");
  assert.ok(v({ schema: 2, lanes: [base, { ...base, id: "t2", aliases: {} }] }).length > 0, "公开轴三元组重复拒（G2）");
  assert.ok(v({ schema: 2, lanes: [{ ...base, wiringAgent: "x" }] }).length > 0, "wiringAgent 过渡字段=结构红（W4d 禁用）");
  assert.ok(v({ schema: 2, lanes: [{ ...base, aliases: { x: { role: "r", extra: 1 } } }] }).length > 0, "别名值只允许 {role}（G3）");
  assert.ok(v({ schema: 1, lanes: [] }).length > 0, "schema 版本拒（须 2）");
  assert.deepEqual(v({ schema: 2, lanes: [base] }), [], "合法形状零 issue");
});

// ── TD-283：dispatchHold（Owner 的车道暂停派发说明，只告知不拦截） ──────────

test("275 结构校验：dispatchHold 出车道表——残留（任何形状）不拒整表，给指路观察；形状守卫移到 lanePolicy", () => {
  const v = (doc) => validateLanesStructure(doc);
  const base = { id: "t1", backend: "zcode", model: { id: "m" }, reasoning: { effort: "high" }, certification: { profile: "delta" }, aliases: {} };
  const base2 = { ...base, id: "t2", model: { id: "m2" } };
  // 旧文件残留（合法形状与否都不再读）：车道表照常合法，零 issue。
  assert.deepEqual(v({ schema: 2, lanes: [{ ...base, dispatchHold: "夹具：暂停说明" }, base2] }), [], "残留不拒整表");
  for (const value of ["", "   ", "x".repeat(DISPATCH_HOLD_MAX_CHARS + 1), 42, "a\u0007b", "\u0085", "\u2028a"]) {
    assert.deepEqual(v({ schema: 2, lanes: [{ ...base, dispatchHold: value }] }), [],
      `残留值 ${JSON.stringify(value).slice(0, 20)} 不影响结构合法（不读值）`);
  }
  // 指路观察经 lanesDocFromRaw 产出（loader 这一跳）。
  const doc = lanesDocFromRaw(JSON.stringify({ schema: 2, lanes: [{ ...base, dispatchHold: "旧表残留" }] }), { path: "fixture/lanes.json" });
  assert.equal(doc.ok, true, "残留文件照常可用");
  assert.equal(doc.observations.length, 1, "恰一条观察");
  assert.match(doc.observations[0], /lanePolicy\["t1"\]\.dispatchHold/);
  assert.match(doc.observations[0], /还在车道表里/);
  // 干净表零观察。
  assert.deepEqual(lanesDocFromRaw(JSON.stringify({ schema: 2, lanes: [base] }), { path: "x" }).observations, []);
});

test("TD-283 helper 三态与夹具数据：带说明/无说明/无句柄视图；查表/文案共用面", () => {
  // 夹具车道表（不读真实 config/lanes.json——Owner 原话不抄第二份）：一条带
  // 暂停说明的车道 + 一条无说明车道。275 批：原话住私有注册表 lanePolicy（经
  // registryFromDoc 的 doc 携带；车道表条目不再有该字段）。
  const FIX = {
    ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
    lanes: [
      { id: "held-lane", backend: "zcode", model: { id: "m" }, reasoning: { effort: "high" }, aliases: {} },
      { id: "plain-lane", backend: "zcode", model: { id: "m2" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  };
  // 暂停映射只从句柄取（车道信息唯一合成入口；不再接受原始车道表）。
  const handle = registryFromDoc({ lanePolicy: { "held-lane": { dispatchHold: "夹具：暂停说明" } } }, FIX);
  assert.equal(laneDispatchHold(handle, "held-lane"), "夹具：暂停说明", "带说明车道 → 原文");
  assert.equal(laneDispatchHold(handle, "plain-lane"), null, "无说明车道 → null");
  assert.equal(laneDispatchHold({}, "held-lane"), null, "无句柄视图（瘦对象）→ null");
  assert.equal(laneDispatchHold(null, "held-lane"), null, "无句柄 → null");
  assert.equal(laneDispatchHold(handle, 123), null, "非字符串 laneId → null");
  assert.equal(validDispatchHold(undefined), null);
  assert.equal(validDispatchHold("  x  "), "  x  ", "原文照录不 trim");
  assert.equal(validDispatchHold("\t"), null, "纯空白无效");
  const line = dispatchHoldAdvisoryLine("held-lane", "夹具：暂停说明");
  assert.match(line, /^\[wao\] advisory: lane held-lane dispatchHold="夹具：暂停说明"/, "advisory 行形制同资源计数行");
  assert.ok(line.includes("不拦截"), "文案明示不拦截");
  assert.ok(line.includes("照常进行"), "文案明示派发照常");
  assert.equal(dispatchHoldAdvisoryLine("x", null), null, "无说明 → 不出 advisory 行");
  assert.equal(dispatchHoldAdvisoryLine("x", "   "), null, "坏形状 → 不出 advisory 行");
});

test("loadLanesConfig：顶层不是对象、lanes 不是数组或条目为 null → ok:false，不抛", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanes-shape-"));
  try {
    for (const [name, body] of [["null", "null"], ["lanes-object", '{"schema":2,"lanes":{}}'], ["lane-null", '{"schema":2,"lanes":[null]}']]) {
      const path = join(dir, `${name}.json`);
      writeFileSync(path, body, "utf8");
      const doc = loadLanesConfig(path);
      assert.equal(doc.ok, false, `${name}：结构红`);
      // 表不可用 → 车道事实句柄无暂停映射（不猜）。
      assert.equal(laneDispatchHold(makeLaneFactsHandle(doc), "x"), null, `${name}：读取面得 null`);
      assert.doesNotThrow(
        () => resolveDispatchTarget({
          handle: handleOf(doc, {}), agentId: "x", roleLibrary: [],
        }),
        `${name}：派发解析不抛`,
      );
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// TD-318（二）：JSON.parse 的 V8 报错自带源文本片段——lanes.json 原文不得随
// issues 进 wao lanes / validate / 派发拒绝的输出（registry 文件同一问题）。
test("TD-318（二）：loadLanesConfig 遇坏 JSON——issue 只有固定文案，不带源文本", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lanes-badjson-"));
  try {
    const path = join(dir, "lanes.json");
    writeFileSync(path, '{"lanes": [{"LEAK_SENTINEL_LANES": undefined}]}', "utf8");
    const doc = loadLanesConfig(path);
    assert.equal(doc.ok, false, "坏 JSON → 结构红");
    assert.equal(doc.lanes.length, 0, "无车道条目");
    const joined = doc.issues.join("\n");
    assert.ok(!joined.includes("LEAK_SENTINEL_LANES"), `issue 不带源文本哨兵（实际：${joined}）`);
    assert.match(doc.issues[0], /lanes\.json不是合法的 JSON/, "固定文案（文件名标签，无 V8 原文）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── TD-318 复核：派发拒绝消息拼进配置来源值——先过控制字符转义 ────────────────
// 拒绝消息被 CLI（src/commands/run.js）原样 throw、MCP（src/mcp/server.js）原样
// 放进 content.text：值里的真实换行能在终端伪造一行。两个生成点（结构 issue
// 明细 / 接线不一致的各轴值）逐外部值转义，固定文案不动。

test("TD-318 复核: lanes_config_invalid 明细含配置值（未知键名带换行）——拒绝消息单行、可见转义", () => {
  const badDoc = { ...LIVE, issues: ['lane "t1" 未知键 "evil\n[FAIL] forged"'] };
  const r = R({ lanesDoc: badDoc, lane: "glm-flash", role: "researcher" });
  assert.equal(r.kind, "error");
  assert.equal(r.code, "lanes_config_invalid");
  assert.ok(!r.message.includes("\n"), `拒绝消息不含真实换行（实际：${JSON.stringify(r.message)}）`);
  assert.ok(r.message.includes("evil\\n[FAIL] forged"), "配置值以可见转义在场");
});

test("TD-318 b158a：换 model 后不再有拒绝消息面（G4 退役）；转义面由 lanes_config_invalid 承担", () => {
  const doctored = JSON.parse(readFileSync(join(REPO_ROOT, "config", "lanes.json"), "utf8"));
  doctored.lanes.find((l) => l.id === "glm-flash").model = { id: "evil\\n[FAIL] forged" };
  const r = R({ lanesDoc: { ...LIVE, lanes: doctored.lanes }, lane: "glm-flash", role: "researcher" });
  // b158a：私有残留四轴不再进拒绝面——解析照常；含控制字符的配置值唯一
  // 进消息的路径是 lanes_config_invalid（结构 issue 明细），该转义面由
  // lanes_config_invalid 用例钉住（本文件在册）。
  assert.equal(r.kind, "resolved");
});
test("W1 绊线（W4d 结构化版）：lanes.json 永不含 wiringAgent（含即结构红，14 号钉）；包版本前置观察", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.ok(!LIVE.lanes.some((l) => typeof l.wiringAgent === "string"),
    "活体 lanes.json 无 wiringAgent（W4d：接线归注册表车道键——结构禁用，非版本条件）");
  // 0.4.0 发版修正：原实现字面 startsWith("0.3") 在 0.4 断裂——绊线意图是
  // "0.3.0 已发布=发布后终身守卫"，任何 ≥0.3.0 的版本同样适用。语义化比较。
  const [major, minor] = pkg.version.split(".").map(Number);
  assert.ok(major === 0 && minor >= 3, `包版本 ${pkg.version}（0.3.0 已发布——结构禁用即终身守卫，≥0.3.0 恒适用）`);
});

test("W1 census：wiringAgent 字面量只许出现在解析器/配置/测试（防扩散钉）", () => {
  const allowed = new Set([
    "src/dispatchResolution.js", "config/lanes.json",
    "test/registry-roles/dispatchResolution.test.js",
  ]);
  const hits = [];
  for (const dir of ["src", "scripts"]) {
    for (const f of readdirSync(join(REPO_ROOT, dir), { recursive: true })) {
      const p = String(f).replace(/\\/g, "/");
      if (!p.endsWith(".js") && !p.endsWith(".mjs")) continue;
      const content = readFileSync(join(REPO_ROOT, dir, p), "utf8");
      if (content.includes("wiringAgent")) hits.push(`${dir}/${p}`);
    }
  }
  for (const h of hits) assert.ok(allowed.has(h), `wiringAgent 字面量越界：${h}（census 钉，新增消费点须扩 allowlist 并注明角色）`);
});
