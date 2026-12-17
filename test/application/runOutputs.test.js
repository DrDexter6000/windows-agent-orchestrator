// test/application/runOutputs.test.js
//
// 生图任务的产出清单（src/run/runOutputs.js）：收口时把本会话新生成的图拷进运行目录并写
// run.outputs 事件。
//
// 夹具纪律：运行目录与"各运行时的私有生图目录"全部建在 os.tmpdir() 下的临时目录里（agy / codex
// 后端用注入的假主目录），绝不碰真实的 ~/.codex、~/.gemini、~/.wao 与仓库的 runs/。
//
// 覆盖面：快照只认本轮新增或变化；拒链接与重解析点；超限拒收（单文件 / 张数 / 总字节）；伪装成
// 图片的文本拒收；png / jpeg / webp 宽高读对；事件形状与落盘文件；子代理会话 id 只取自本运行
// 转录；后端没有声明就没有产出清单；Run 收口钩子只对 image 类型运行跑、只跑一次。

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  RUN_OUTPUT_MAX_FILES,
  RUN_OUTPUT_MAX_FILE_BYTES,
  RUN_OUTPUT_REJECT_REASONS,
  collectRunOutputs,
  isRunOutputName,
  readRunOutputImage,
  readRunOutputs,
  runOutputFilePath,
  snapshotOutputDirs,
} from "../../src/run/runOutputs.js";
import { readImageDimensions, sniffImageContentType } from "../../src/run/imageSniff.js";
import { AntigravityCliBackend, antigravitySubagentConversationIds } from "../../src/backends/antigravityCli.js";
import { CodexBackend } from "../../src/backends/codex.js";
import { Run } from "../../src/run/run.js";

const RUN_ID = "run_20261217190000000abcdef";
const MAIN_ID = "3f1c2b8e-9d47-4c1a-8a2e-1b6d5f0c7e21";
const SUB_ID = "7a9d1c44-5b2e-4f10-9c3d-0e8f6a2b1d55";
const OTHER_ID = "11111111-2222-4333-8444-555555555555";

let root;
before(() => { root = mkdtempSync(join(tmpdir(), "wao-run-outputs-")); });
after(() => { rmSync(root, { recursive: true, force: true }); });

let counter = 0;
const freshDir = (label) => {
  counter += 1;
  const dir = join(root, `${label}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

// ----- 图片夹具：按需拼出已知宽高的最小结构（只够过类型与宽高判定） -----

function png(width, height, pad = 0) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const head = Buffer.alloc(8 + 4 + 4);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8);
  head.write("IHDR", 12, "latin1");
  return Buffer.concat([head, ihdr, Buffer.alloc(4), Buffer.alloc(pad, 7)]);
}

function jpeg(width, height) {
  const app0 = Buffer.concat([Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1")]);
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08], 0);
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof.set([0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 9);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

function riff(chunks) {
  const body = Buffer.concat([Buffer.from("WEBP", "latin1"), ...chunks]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}
function chunk(fourcc, data) {
  const head = Buffer.alloc(8);
  head.write(fourcc, 0, "latin1");
  head.writeUInt32LE(data.length, 4);
  return Buffer.concat([head, data, data.length % 2 === 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
function webpLossy(width, height) {
  const data = Buffer.alloc(14);
  data.set([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a], 0);
  data.writeUInt16LE(width, 6);
  data.writeUInt16LE(height, 8);
  return riff([chunk("VP8 ", data)]);
}
function webpLossless(width, height) {
  const data = Buffer.alloc(10);
  data[0] = 0x2f;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14), 1);
  return riff([chunk("VP8L", data)]);
}
function webpExtended(width, height) {
  const data = Buffer.alloc(10);
  data.writeUIntLE(width - 1, 4, 3);
  data.writeUIntLE(height - 1, 7, 3);
  return riff([chunk("VP8X", data)]);
}

const REAL_PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
const REAL_WEBP_1X1 = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
const REAL_WEBP_LOSSLESS = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** 假转录：只收事件。 */
function fakeTranscript() {
  const appended = [];
  return { appended, append: async (type, payload) => { appended.push({ type, ...payload }); } };
}

/** 声明固定目录的假后端（共享代码只读 generatedImageDirs）。 */
const backendFor = (dirs, skipDirNames = []) => ({ generatedImageDirs: () => ({ dirs, skipDirNames }) });

async function collect({ dirs, baseline = null, runsRoot = freshDir("runs"), skipDirNames = [] }) {
  const transcript = fakeTranscript();
  const payload = await collectRunOutputs({
    backend: backendFor(dirs, skipDirNames), providerSessionId: MAIN_ID, events: [], baseline, runsRoot, runId: RUN_ID, transcript,
  });
  return { payload, transcript, runsRoot };
}

const reasons = (payload) => Object.fromEntries(payload.rejected.map((r) => [r.reason, r.count]));

// ===== 宽高与类型 =====

test("宽高：png / jpeg / webp（有损、无损、扩展）逐一读对；真实可解码的小图也读对", () => {
  const cases = [
    [png(640, 480), "image/png", 640, 480],
    [jpeg(1024, 768), "image/jpeg", 1024, 768],
    [webpLossy(320, 200), "image/webp", 320, 200],
    [webpLossless(512, 256), "image/webp", 512, 256],
    [webpExtended(1920, 1080), "image/webp", 1920, 1080],
    [REAL_PNG_1X1, "image/png", 1, 1],
    [REAL_WEBP_1X1, "image/webp", 1, 1],
    [REAL_WEBP_LOSSLESS, "image/webp", 1, 1],
  ];
  for (const [bytes, mime, width, height] of cases) {
    assert.equal(sniffImageContentType(bytes), mime);
    assert.deepEqual(readImageDimensions(bytes, mime), { width, height }, `${mime} ${width}x${height}`);
  }
});

test("宽高：类型与字节对不上、零宽高、帧头缺失一律读不出（null）", () => {
  assert.equal(readImageDimensions(png(10, 10), "image/jpeg"), null, "类型声明与字节不符");
  assert.equal(readImageDimensions(png(0, 10), "image/png"), null, "零宽");
  assert.equal(readImageDimensions(png(10, 0), "image/png"), null, "零高");
  // jpeg：只有 APP0 段、没有 SOF
  const noSof = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.alloc(14), Buffer.from([0xff, 0xd9])]);
  assert.equal(sniffImageContentType(noSof), "image/jpeg");
  assert.equal(readImageDimensions(noSof, "image/jpeg"), null, "没有帧头");
  assert.equal(readImageDimensions("not bytes", "image/png"), null);
});

// ===== 快照：只认本轮新增或变化 =====

test("快照只认本轮新增：派发时已有的图不收，新增的与被改写的才收", async () => {
  const dir = freshDir("snap");
  writeFileSync(join(dir, "old.png"), png(4, 4));
  writeFileSync(join(dir, "changed.png"), png(5, 5));
  const baseline = snapshotOutputDirs(backendFor([dir]), {});
  assert.equal(baseline.dirs.get(dir).size, 2);

  writeFileSync(join(dir, "new.png"), png(6, 6));
  writeFileSync(join(dir, "changed.png"), png(7, 7, 11)); // 大小变了
  const { payload } = await collect({ dirs: [dir], baseline });
  assert.deepEqual(payload.files.map((f) => f.originalName).sort(), ["changed.png", "new.png"]);
  assert.deepEqual(payload.files.find((f) => f.originalName === "changed.png").width, 7);
});

test("快照：同大小但修改时间变了的文件算变化；没有快照（首轮）时目录里的全部算新增", async () => {
  const dir = freshDir("snap-mtime");
  const file = join(dir, "same-size.png");
  writeFileSync(file, png(8, 8));
  const baseline = snapshotOutputDirs(backendFor([dir]), {});
  const later = new Date(Date.now() + 60_000);
  utimesSync(file, later, later);
  assert.equal((await collect({ dirs: [dir], baseline })).payload.files.length, 1, "mtime 变了");
  assert.equal((await collect({ dirs: [dir], baseline: null })).payload.files.length, 1, "无快照 = 全部新增");
});

test("快照：后端没有声明生图目录 → 返回 null；声明了但目录还不存在 → 空快照", () => {
  assert.equal(snapshotOutputDirs({}, {}), null);
  const missing = join(root, "not-yet-created");
  assert.equal(snapshotOutputDirs(backendFor([missing]), {}).dirs.get(missing).size, 0);
});

// ===== 校验：链接与重解析点 =====

// 创建链接 / 联接点需要权限（受限环境里会 EPERM）：造不出来的那一半不验，两种都造不出来就整条跳过。
function tryLink(target, path, type) {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

test("拒链接与重解析点：目录联接 / 符号链接里的图不收，声明目录本身是链接也不遍历", async (t) => {
  const outside = freshDir("outside");
  writeFileSync(join(outside, "secret.png"), png(9, 9));
  const dir = freshDir("links");
  writeFileSync(join(dir, "real.png"), png(3, 3));
  const dirLink = tryLink(outside, join(dir, "junction"), "junction"); // Windows 目录联接（POSIX 上是符号链接）
  const fileLink = tryLink(join(outside, "secret.png"), join(dir, "link.png"), "file");
  if (!dirLink && !fileLink) {
    t.skip("此环境不允许创建符号链接 / 目录联接");
    return;
  }
  const { payload } = await collect({ dirs: [dir] });
  assert.deepEqual(payload.files.map((f) => f.originalName), ["real.png"]);
  assert.equal(reasons(payload).not_regular_file, (dirLink ? 1 : 0) + (fileLink ? 1 : 0), "联接 / 链接被记为 not_regular_file");

  const linkedDir = join(freshDir("linked-dir-host"), "dir-link");
  if (tryLink(outside, linkedDir, "junction")) {
    const viaLink = await collect({ dirs: [linkedDir] });
    assert.deepEqual(viaLink.payload.files, []);
    assert.deepEqual(reasons(viaLink.payload), { unsafe_dir: 1 }, "声明目录本身是链接");
  }
});

test("子目录里的图要收（深度有界），名字里的 .system_generated 目录整个跳过", async () => {
  const dir = freshDir("nested");
  mkdirSync(join(dir, "gen", "deep"), { recursive: true });
  mkdirSync(join(dir, ".system_generated"), { recursive: true });
  writeFileSync(join(dir, "gen", "deep", "a.png"), png(2, 2));
  writeFileSync(join(dir, ".system_generated", "hidden.png"), png(3, 3));
  const { payload } = await collect({ dirs: [dir], skipDirNames: [".system_generated"] });
  assert.deepEqual(payload.files.map((f) => f.originalName), ["a.png"]);
});

// ===== 校验：类型、上限 =====

test("伪装成图片的文本拒收：扩展名是 png 但内容不是图（文本 / SVG / 只有签名）", async () => {
  const dir = freshDir("fake");
  writeFileSync(join(dir, "text.png"), "this is not really a png\n");
  writeFileSync(join(dir, "vector.png"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>\n');
  writeFileSync(join(dir, "sig-only.png"), Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("<html>\n")]));
  writeFileSync(join(dir, "zero-width.png"), png(0, 5));
  writeFileSync(join(dir, "ok.png"), png(1, 1));
  const { payload } = await collect({ dirs: [dir] });
  assert.deepEqual(payload.files.map((f) => f.originalName), ["ok.png"]);
  assert.deepEqual(reasons(payload), { not_image: 3, bad_dimensions: 1 });
});

test("超限拒收：单文件超 8 MB、超张数、超总字节各记各的原因码", async () => {
  const bigDir = freshDir("too-large");
  writeFileSync(join(bigDir, "huge.png"), png(10, 10, RUN_OUTPUT_MAX_FILE_BYTES));
  writeFileSync(join(bigDir, "fine.png"), png(10, 10));
  const big = await collect({ dirs: [bigDir] });
  assert.deepEqual(big.payload.files.map((f) => f.originalName), ["fine.png"]);
  assert.deepEqual(reasons(big.payload), { too_large: 1 });

  const manyDir = freshDir("too-many");
  for (let i = 0; i < RUN_OUTPUT_MAX_FILES + 3; i += 1) writeFileSync(join(manyDir, `img-${String(i).padStart(2, "0")}.png`), png(20 + i, 20));
  const many = await collect({ dirs: [manyDir] });
  assert.equal(many.payload.files.length, RUN_OUTPUT_MAX_FILES);
  assert.deepEqual(reasons(many.payload), { over_file_limit: 3 });

  const totalDir = freshDir("too-heavy");
  for (let i = 0; i < 5; i += 1) writeFileSync(join(totalDir, `heavy-${i}.png`), png(30 + i, 30, 7 * 1024 * 1024));
  const heavy = await collect({ dirs: [totalDir] });
  assert.equal(heavy.payload.files.length, 4, "4 × 7 MB 在 32 MB 内，第 5 张越过总量");
  assert.deepEqual(reasons(heavy.payload), { over_total_limit: 1 });
});

test("同一张图出现在两个目录（主会话与子会话）只收一次", async () => {
  const a = freshDir("dup-a");
  const b = freshDir("dup-b");
  const bytes = png(40, 40, 5);
  writeFileSync(join(a, "one.png"), bytes);
  writeFileSync(join(b, "copy.png"), bytes);
  const { payload } = await collect({ dirs: [a, b] });
  assert.equal(payload.files.length, 1);
});

// ===== 事件形状与落盘 =====

test("事件形状：WAO 起文件名、原名只记在事件里、字段齐全；文件落在 <运行目录>/outputs/<runId>/", async () => {
  const dir = freshDir("shape");
  const bytes = png(128, 64, 9);
  writeFileSync(join(dir, "My Drawing (1).png"), bytes);
  writeFileSync(join(dir, "notes.txt"), "not an image");
  const { payload, transcript, runsRoot } = await collect({ dirs: [dir] });

  assert.equal(transcript.appended.length, 1);
  assert.equal(transcript.appended[0].type, "run.outputs");
  assert.deepEqual(Object.keys(payload).sort(), ["files", "rejected"]);
  const [file] = payload.files;
  assert.deepEqual(Object.keys(file).sort(), ["bytes", "height", "mime", "name", "originalName", "sha256", "width"]);
  assert.equal(file.name, `01-${sha(bytes).slice(0, 8)}.png`);
  assert.equal(file.originalName, "My Drawing (1).png");
  assert.deepEqual([file.bytes, file.mime, file.width, file.height, file.sha256], [bytes.length, "image/png", 128, 64, sha(bytes)]);
  assert.deepEqual(payload.rejected, [{ reason: "not_image", count: 1 }]);
  assert.ok(RUN_OUTPUT_REJECT_REASONS.includes("not_image"));
  // 被拒项只记原因码与数量：事件里没有路径内容。
  assert.ok(!JSON.stringify(payload).includes(dir) && !JSON.stringify(payload).includes("notes.txt"));

  const written = readdirSync(join(runsRoot, "outputs", RUN_ID));
  assert.deepEqual(written, [file.name]);
  assert.deepEqual(readFileSync(runOutputFilePath(runsRoot, RUN_ID, file.name)), bytes);
});

test("原名里的控制字符被替换、长名被截断，扩展名按文件头定（不信原名）", async () => {
  const dir = freshDir("names");
  writeFileSync(join(dir, `${"x".repeat(150)}.jpg`), png(5, 5)); // 内容是 png
  const { payload } = await collect({ dirs: [dir] });
  assert.equal(payload.files[0].mime, "image/png");
  assert.match(payload.files[0].name, /^01-[0-9a-f]{8}\.png$/);
  assert.equal(payload.files[0].originalName.length, 120);
});

test("没有新图也写事件（files 为空）：读面能区分\"收过口、没图\"与\"没收口\"", async () => {
  const dir = freshDir("empty");
  const { payload, transcript } = await collect({ dirs: [dir] });
  assert.deepEqual(payload, { files: [], rejected: [] });
  assert.equal(transcript.appended.length, 1);
});

test("后端没有声明生图目录 → 返回 null、不写事件、不建输出目录", async () => {
  const transcript = fakeTranscript();
  const runsRoot = freshDir("no-capability");
  const result = await collectRunOutputs({
    backend: {}, providerSessionId: MAIN_ID, events: [], runsRoot, runId: RUN_ID, transcript,
  });
  assert.equal(result, null);
  assert.deepEqual(transcript.appended, []);
  assert.deepEqual(readdirSync(runsRoot), []);
});

test("读面：readRunOutputs 取绑定本运行的最新事件并逐项验形状；畸形项丢弃", () => {
  const good = {
    name: "01-abcdef12.png", originalName: "a.png", bytes: 10, mime: "image/png", width: 2, height: 3, sha256: "a".repeat(64),
  };
  const events = [
    { type: "run.outputs", runId: "run_other", files: [good], rejected: [] },
    { type: "run.outputs", runId: RUN_ID, files: [good], rejected: [] },
    {
      type: "run.outputs",
      runId: RUN_ID,
      files: [
        good,
        { ...good, name: "../escape.png" },
        { ...good, mime: "image/webp" }, // 扩展名与 MIME 对不上
        { ...good, sha256: "short" },
        { ...good, width: 0 },
        null,
      ],
      rejected: [{ reason: "not_image", count: 2 }, { reason: "made_up", count: 1 }, { reason: "too_large", count: -1 }],
    },
  ];
  assert.deepEqual(readRunOutputs(events, RUN_ID), { files: [good], rejected: [{ reason: "not_image", count: 2 }] });
  assert.equal(readRunOutputs(events, "run_missing"), null);
  assert.equal(readRunOutputs([], RUN_ID), null);
});

test("读面：取图校验——名字形状、大小、文件头类型、sha256 必须与登记一致", async () => {
  const dir = freshDir("read-image");
  writeFileSync(join(dir, "a.png"), png(12, 12));
  const { payload, runsRoot } = await collect({ dirs: [dir] });
  const entry = payload.files[0];
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, entry).ok, true);
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, entry).contentType, "image/png");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...entry, sha256: "0".repeat(64) }).ok, false, "sha 不符");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...entry, bytes: entry.bytes + 1 }).ok, false, "大小不符");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...entry, mime: "image/jpeg" }).ok, false, "类型不符");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...entry, name: "../a.png" }).ok, false, "名字形状");
  assert.equal(readRunOutputImage(runsRoot, "run_missing", entry).ok, false, "别的运行没有这个文件");
  // 落盘后被换成文本：文件头类型不符。
  writeFileSync(runOutputFilePath(runsRoot, RUN_ID, entry.name), "swapped for text");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, entry).reason, "not_image");
  assert.equal(isRunOutputName(entry.name), true);
  assert.equal(isRunOutputName("01-ABCDEF12.png"), false);
});

// ===== 后端声明（agy 的子代理 id 取自转录；codex 的 thread 目录） =====

const toolResult = (output) => ({ type: "run.event", kind: "tool_result", tool: "call_1", output, isError: false });

test("agy：子代理会话 id 只取自本运行转录里工具结果的 conversationId 字段；形状不合格的 id 不要", () => {
  const events = [
    toolResult(JSON.stringify({ subagents: [{ conversationId: SUB_ID, status: "done" }, { conversationId: "../../escape" }, { conversationId: "short" }] })),
    toolResult(`{"subagents":[{"conversationId":"${OTHER_ID}","note":"output was cut at 4000 chars...`), // 截断，退回字段正则
    toolResult("plain text with conversationId: nope"),
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: `{"conversationId":"${"9".repeat(36)}"}` }] },
  ];
  assert.deepEqual(antigravitySubagentConversationIds(events), [SUB_ID, OTHER_ID]);
  assert.deepEqual(antigravitySubagentConversationIds(undefined), []);
});

test("agy：生图目录 = <注入主目录>/.wao/runtimes/antigravity-cli/home/.gemini/antigravity-cli/brain/<id>，主会话 + 转录里的子会话", () => {
  const home = freshDir("agy-home");
  const backend = new AntigravityCliBackend({ homeDirFn: () => home });
  const declared = backend.generatedImageDirs({
    providerSessionId: MAIN_ID,
    events: [toolResult(JSON.stringify({ conversationId: SUB_ID }))],
  });
  const brain = join(home, ".wao", "runtimes", "antigravity-cli", "home", ".gemini", "antigravity-cli", "brain");
  assert.deepEqual(declared.dirs, [join(brain, MAIN_ID), join(brain, SUB_ID)]);
  assert.deepEqual(declared.skipDirNames, [".system_generated"]);
  assert.deepEqual(backend.generatedImageDirs({ providerSessionId: null, events: [] }).dirs, [], "没有会话 id 就没有目录");
  assert.deepEqual(backend.generatedImageDirs({ providerSessionId: "../x", events: [] }).dirs, [], "形状不合格的会话 id 不用");
});

test("agy 端到端：主会话与子会话目录里的新图都收，.system_generated 与转录里没出现过的会话目录不收", async () => {
  const home = freshDir("agy-e2e");
  const backend = new AntigravityCliBackend({ homeDirFn: () => home });
  const brain = join(home, ".wao", "runtimes", "antigravity-cli", "home", ".gemini", "antigravity-cli", "brain");
  for (const id of [MAIN_ID, SUB_ID, OTHER_ID]) mkdirSync(join(brain, id, ".system_generated"), { recursive: true });
  writeFileSync(join(brain, MAIN_ID, "main.png"), png(11, 11));
  writeFileSync(join(brain, SUB_ID, "sub.webp"), webpLossy(22, 22));
  writeFileSync(join(brain, MAIN_ID, ".system_generated", "internal.png"), png(33, 33));
  writeFileSync(join(brain, OTHER_ID, "stranger.png"), png(44, 44));

  const transcript = fakeTranscript();
  const payload = await collectRunOutputs({
    backend,
    providerSessionId: MAIN_ID,
    events: [toolResult(JSON.stringify({ conversationId: SUB_ID }))],
    runsRoot: freshDir("agy-e2e-runs"),
    runId: RUN_ID,
    transcript,
  });
  assert.deepEqual(payload.files.map((f) => [f.originalName, f.mime, f.width, f.height]).sort(), [
    ["main.png", "image/png", 11, 11],
    ["sub.webp", "image/webp", 22, 22],
  ]);
});

test("codex：生图目录 = <CODEX_HOME，缺省 <主目录>/.codex>/generated_images/<thread id>", () => {
  const home = freshDir("codex-home");
  const viaDefault = new CodexBackend({ homeDirFn: () => home, env: {} });
  assert.deepEqual(viaDefault.generatedImageDirs({ providerSessionId: MAIN_ID }), {
    dirs: [join(home, ".codex", "generated_images", MAIN_ID)], skipDirNames: [],
  });
  const codexHome = freshDir("codex-custom");
  const viaEnv = new CodexBackend({ homeDirFn: () => home, env: { CODEX_HOME: codexHome } });
  assert.deepEqual(viaEnv.generatedImageDirs({ providerSessionId: MAIN_ID }).dirs, [join(codexHome, "generated_images", MAIN_ID)]);
  assert.deepEqual(viaEnv.generatedImageDirs({ providerSessionId: null }).dirs, []);
  assert.deepEqual(viaEnv.generatedImageDirs({ providerSessionId: "a/b" }).dirs, [], "thread id 不能带路径分隔符");
});

// ===== Run 收口钩子 =====

function makeRun({ taskType, backend, handle, transcript, runsRoot, outputsBaseline = null, transcriptFile }) {
  const run = Object.create(Run.prototype);
  Object.assign(run, {
    runId: RUN_ID,
    agent: {},
    backend,
    handle,
    transcript: { ...transcript, filePath: transcriptFile },
    runsRoot,
    taskType,
    _outputsBaseline: outputsBaseline,
    _outputsCollected: false,
  });
  return run;
}

test("Run 收口钩子：只对 image 类型的运行跑；会话 id 取运行时观察到的；子会话 id 取自本运行转录；只跑一次", async () => {
  const dir = freshDir("run-hook");
  writeFileSync(join(dir, "pic.png"), png(15, 15));
  const sessionFile = join(freshDir("run-hook-transcript"), `${RUN_ID}.jsonl`);
  writeFileSync(sessionFile, `${JSON.stringify({ ...toolResult(JSON.stringify({ conversationId: SUB_ID })), runId: RUN_ID, seq: 1 })}\n`);
  const seen = [];
  const backend = { generatedImageDirs: (input) => { seen.push(input); return { dirs: [dir], skipDirNames: [] }; } };

  const image = makeRun({
    taskType: "image", backend, handle: { observedSessionId: () => MAIN_ID }, transcript: fakeTranscript(),
    runsRoot: freshDir("run-hook-runs"), transcriptFile: sessionFile,
  });
  await image._collectRunOutputs();
  await image._collectRunOutputs();
  assert.equal(image.transcript.appended.length, 1, "单发防重");
  assert.equal(seen[0].providerSessionId, MAIN_ID);
  assert.equal(readRunOutputs(image.transcript.appended.map((e) => ({ ...e, runId: RUN_ID })), RUN_ID).files.length, 1);
  assert.ok(seen[0].events.some((e) => e.kind === "tool_result"), "后端拿到的是本运行转录事件");

  const research = makeRun({
    taskType: "research", backend, handle: { observedSessionId: () => MAIN_ID }, transcript: fakeTranscript(),
    runsRoot: freshDir("run-hook-runs2"), transcriptFile: sessionFile,
  });
  await research._collectRunOutputs();
  assert.deepEqual(research.transcript.appended, [], "非 image 类型不收");

  const untyped = makeRun({
    taskType: null, backend, handle: {}, transcript: fakeTranscript(), runsRoot: freshDir("run-hook-runs3"), transcriptFile: sessionFile,
  });
  await untyped._collectRunOutputs();
  assert.deepEqual(untyped.transcript.appended, []);
});

test("Run 收口钩子：运行时没报会话 id 时退回转录里的 provider 会话绑定事实；任何失败都吞掉", async () => {
  const dir = freshDir("run-hook-fallback");
  writeFileSync(join(dir, "pic.png"), png(16, 16));
  const sessionFile = join(freshDir("run-hook-transcript2"), `${RUN_ID}.jsonl`);
  writeFileSync(sessionFile, `${JSON.stringify({
    type: "run.provider_session_bound", runId: RUN_ID, seq: 1, backend: "process", backendSessionId: "proc_1", providerSessionId: MAIN_ID,
  })}\n`);
  const seen = [];
  const backend = { generatedImageDirs: (input) => { seen.push(input.providerSessionId); return { dirs: [dir], skipDirNames: [] }; } };
  const run = makeRun({
    taskType: "image", backend, handle: { observedSessionId: () => { throw new Error("parser gone"); } },
    transcript: fakeTranscript(), runsRoot: freshDir("run-hook-runs4"), transcriptFile: sessionFile,
  });
  await run._collectRunOutputs();
  assert.deepEqual(seen, [MAIN_ID]);
  assert.equal(run.transcript.appended.length, 1);

  const broken = makeRun({
    taskType: "image", backend: { generatedImageDirs: () => { throw new Error("boom"); } }, handle: {},
    transcript: fakeTranscript(), runsRoot: freshDir("run-hook-runs5"), transcriptFile: join(root, "missing.jsonl"),
  });
  await assert.doesNotReject(() => broken._collectRunOutputs());
});
