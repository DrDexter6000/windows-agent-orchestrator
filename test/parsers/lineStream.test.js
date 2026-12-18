import test from "node:test";
import assert from "node:assert/strict";
import { LineStreamParser, TurnToolTimer } from "../../src/backends/parsers/lineStream.js";

// 用于测试的简单子类：把每行 JSON 的 type 字段作为事件 emit
class TypeCollector extends LineStreamParser {
  constructor() {
    super();
    this.events = [];
  }
  handleLine(obj) {
    this.events.push(obj.type);
    return [];
  }
}

test("feed 多行 JSON，按行切分调用 handleLine", () => {
  const p = new TypeCollector();
  p.feed(JSON.stringify({ type: "a" }) + "\n" + JSON.stringify({ type: "b" }) + "\n");
  assert.deepEqual(p.events, ["a", "b"]);
});

test("非 JSON 行被静默跳过，不抛错", () => {
  const p = new TypeCollector();
  const chunk = [
    JSON.stringify({ type: "good" }),
    "ERROR codex_core::exec: something failed",
    "not json at all",
    JSON.stringify({ type: "also_good" }),
  ].join("\n");
  p.feed(chunk + "\n");
  assert.deepEqual(p.events, ["good", "also_good"]);
});

test("跨 chunk 的不完整行被缓冲，不提前 emit", () => {
  const p = new TypeCollector();
  // 第一个 chunk 只含半行
  p.feed('{"type":"par');
  assert.deepEqual(p.events, []);
  // 第二个 chunk 补全
  p.feed('tial"}\n');
  assert.deepEqual(p.events, ["partial"]);
});

test("最后一个 chunk 无换行尾时，flush 交付残留行", () => {
  const p = new TypeCollector();
  p.feed('{"type":"noNewline"}'); // 无尾部换行
  assert.deepEqual(p.events, []);
  p.flush();
  assert.deepEqual(p.events, ["noNewline"]);
});

test("flush 对空缓冲区是 no-op", () => {
  const p = new TypeCollector();
  p.flush(); // 不应抛错
  assert.deepEqual(p.events, []);
});

test("接受 Buffer 输入（child.stdout 默认给 Buffer）", () => {
  const p = new TypeCollector();
  p.feed(Buffer.from(JSON.stringify({ type: "buf" }) + "\n", "utf8"));
  assert.deepEqual(p.events, ["buf"]);
});

test("CRLF 换行也正确处理（Windows 子进程可能输出 \\r\\n）", () => {
  const p = new TypeCollector();
  p.feed(JSON.stringify({ type: "crlf" }) + "\r\n");
  assert.deepEqual(p.events, ["crlf"]);
});

test("TurnToolTimer: 轮已开始时，工具起点早于轮起点或已闭合终点晚于轮终点判不可信（不静默截断）", () => {
  // 起点早于轮起点（已闭合与未闭合）
  const earlyClosed = new TurnToolTimer();
  earlyClosed.reset(1000);
  earlyClosed.startTool("t1", () => 900);
  earlyClosed.endTool("t1", () => 1500);
  assert.equal(earlyClosed.finishTurn(3000), null, "已闭合工具起点早于轮起点 → null");

  const earlyOpen = new TurnToolTimer();
  earlyOpen.reset(1000);
  earlyOpen.startTool("t1", () => 950);
  assert.equal(earlyOpen.finishTurn(3000), null, "未闭合工具起点早于轮起点 → null");

  // 已闭合区间终点晚于轮终点
  const lateClosed = new TurnToolTimer();
  lateClosed.reset(1000);
  lateClosed.startTool("t1", () => 1500);
  lateClosed.endTool("t1", () => 3100);
  assert.equal(lateClosed.finishTurn(3000), null, "已闭合工具终点晚于轮终点 → null");

  // 未闭合匿名工具正常截到轮结束
  const openAnon = new TurnToolTimer();
  openAnon.reset(1000);
  openAnon.startTool(null, () => 2200, "tool_call");
  assert.equal(openAnon.finishTurn(3000), 1200);
});

test("TurnToolTimer: 工具起点等于轮起点、工具终点等于轮终点时样本均保留", () => {
  const startEdge = new TurnToolTimer();
  startEdge.reset(1000);
  startEdge.startTool("t1", () => 1000);
  startEdge.endTool("t1", () => 1500);
  assert.equal(startEdge.finishTurn(3000), 1500, "起点等于轮起点（1000=1000）正常扣 500ms");

  const endEdge = new TurnToolTimer();
  endEdge.reset(1000);
  endEdge.startTool("t2", () => 2500);
  endEdge.endTool("t2", () => 3000);
  assert.equal(endEdge.finishTurn(3000), 1500, "终点等于轮终点（3000=3000）正常扣 500ms");
});
