// test/application/runOutputs.test.js
//
// 生成类任务的产出清单（src/run/runOutputs.js + src/run/mediaSniff.js）：收口时把本会话新生成
// 的媒体文件拷进运行目录并写 run.outputs 事件。
//
// 夹具纪律：运行目录与"各运行时的私有产出目录"全部建在 os.tmpdir() 下的临时目录里（agy / codex
// 后端用注入的假主目录），绝不碰真实的 ~/.codex、~/.gemini、~/.wao 与仓库的 runs/。

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  LEGACY_RUN_OUTPUT_REJECT_REASONS,
  RUN_OUTPUT_MAX_FILES,
  RUN_OUTPUT_MAX_FILE_BYTES,
  RUN_OUTPUT_MAX_TOTAL_BYTES,
  RUN_OUTPUT_REJECT_REASONS,
  collectRunOutputs,
  isRunOutputName,
  readRunOutputImage,
  readRunOutputs,
  runOutputFilePath,
  runOutputsDir,
  snapshotOutputDirs,
} from "../../src/run/runOutputs.js";
import {
  MEDIA_AUDIO_MAX_FILE_BYTES,
  MEDIA_IMAGE_MAX_FILE_BYTES,
  MEDIA_MAX_RUN_TOTAL_BYTES,
  MEDIA_SNIFF_HEADER_BYTES,
  MEDIA_TYPE_REGISTRY,
  MEDIA_VIDEO_MAX_FILE_BYTES,
  readImageDimensions,
  sniffImageContentType,
  sniffMedia,
} from "../../src/run/mediaSniff.js";
import { GENERATION_TASK_TYPES, isGenerationTaskType } from "../../src/transcript.js";
import { composeDeliveryExecutionContract, composeDeliveryRoleContract, composeReadOnlyExecutionContract } from "../../src/application/roleContract.js";
import { RunManager } from "../../src/runManager.js";
import { AntigravityCliBackend } from "../../src/backends/antigravityCli.js";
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

// ----- 媒体夹具：按格式构造最小合法文件头 -----

function ftyp(major, compatible = [], tail = Buffer.alloc(0)) {
  const size = 16 + compatible.length * 4;
  const box = Buffer.alloc(size);
  box.writeUInt32BE(size, 0);
  box.write("ftyp", 4, "latin1");
  box.write(major, 8, "latin1");
  for (const [i, brand] of compatible.entries()) box.write(brand, 16 + i * 4, "latin1");
  return Buffer.concat([box, tail]);
}

function isobmffBox(type, body = Buffer.alloc(0)) {
  const box = Buffer.alloc(8 + body.length);
  box.writeUInt32BE(box.length, 0);
  box.write(type, 4, "latin1");
  body.copy(box, 8);
  return box;
}

const mp4Fixture = (pad = 0) => ftyp("isom", ["isom", "iso2", "mp41"], isobmffBox("mdat", Buffer.alloc(pad, 1)));
const movFixture = () => ftyp("qt  ", ["qt  "], isobmffBox("mdat", Buffer.alloc(4)));
const m4aFixture = () => ftyp("M4A ", ["M4A ", "mp42", "isom"], isobmffBox("mdat", Buffer.alloc(4)));

function ebml(docType) {
  const docBytes = Buffer.from(docType, "latin1");
  const docElem = Buffer.concat([Buffer.from([0x42, 0x82, 0x80 | docBytes.length]), docBytes]);
  const verElem = Buffer.from([0x42, 0x86, 0x81, 0x01]);
  const headerBody = Buffer.concat([verElem, docElem]);
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80 | headerBody.length]), headerBody]);
}

// MPEG-1 Layer III 128 kbps / 44100 Hz：每帧固定 417 字节（FF FB 90 00）。
function mp3FrameFixture(frames = 2) {
  const frame = Buffer.alloc(417, 0);
  frame.set([0xff, 0xfb, 0x90, 0x00], 0);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

function mp3Id3Fixture() {
  const tagPayload = Buffer.alloc(12, 0); // 12 bytes synchsafe = 0x00 0x00 0x00 0x0c
  const id3 = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x0c]);
  return Buffer.concat([id3, tagPayload, mp3FrameFixture(1)]);
}

function wavFixture(dataBytes = 16) {
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0, "latin1");
  fmt.writeUInt32LE(16, 4);
  fmt.writeUInt16LE(1, 8); // PCM
  fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(44100, 12);
  fmt.writeUInt32LE(88200, 16);
  fmt.writeUInt16LE(2, 20);
  fmt.writeUInt16LE(16, 22);
  const data = Buffer.alloc(8 + dataBytes);
  data.write("data", 0, "latin1");
  data.writeUInt32LE(dataBytes, 4);
  const body = Buffer.concat([Buffer.from("WAVE", "latin1"), fmt, data]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

function oggFixture(codec = "\x01vorbis") {
  const payload = Buffer.concat([Buffer.from(codec, "latin1"), Buffer.alloc(12, 0)]);
  const page = Buffer.alloc(27 + 1 + payload.length);
  page.write("OggS", 0, "latin1");
  page[4] = 0;    // version
  page[5] = 0x02; // BOS
  page[26] = 1;   // 1 segment
  page[27] = payload.length;
  payload.copy(page, 28);
  return page;
}

function flacFixture() {
  const streamInfo = Buffer.alloc(34, 0);
  streamInfo.writeUInt16BE(4096, 0); // min block size (>=16)
  streamInfo.writeUInt16BE(4096, 2); // max block size (>=minBlock)
  // 44100 Hz 写入 STREAMINFO 第 10..12 字节的高 20 位
  streamInfo.writeUInt32BE((44100 << 12) >>> 0, 10);
  const blockHeader = Buffer.from([0x80, 0x00, 0x00, 34]);
  return Buffer.concat([Buffer.from("fLaC", "latin1"), blockHeader, streamInfo]);
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** 假转录：只收事件。 */
function fakeTranscript() {
  const appended = [];
  return { appended, append: async (type, payload) => { appended.push({ type, ...payload }); } };
}

/** 声明固定目录的假后端（共享代码只读 generatedOutputDirs）。 */
const backendFor = (dirs, skipDirNames = []) => ({ generatedOutputDirs: () => ({ dirs, skipDirNames }) });

/** 已拍照确认当时没有目录/文件的空白基线。 */
const emptyBaseline = () => ({ dirs: new Map(), dirErrors: new Map(), uncertainReason: null });

async function collect({ dirs, baseline = emptyBaseline(), runsRoot = freshDir("runs"), skipDirNames = [], fsOps, maxTotalBytes }) {
  const transcript = fakeTranscript();
  const payload = await collectRunOutputs({
    backend: backendFor(dirs, skipDirNames), providerSessionId: MAIN_ID, events: [], baseline, runsRoot, runId: RUN_ID, transcript, fsOps, maxTotalBytes,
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

test("快照：同大小但修改时间变了的文件算变化；无基线（null）时不收集，只记 baseline_missing", async () => {
  const dir = freshDir("snap-mtime");
  const file = join(dir, "same-size.png");
  writeFileSync(file, png(8, 8));
  const baseline = snapshotOutputDirs(backendFor([dir]), {});
  const later = new Date(Date.now() + 60_000);
  utimesSync(file, later, later);
  assert.equal((await collect({ dirs: [dir], baseline })).payload.files.length, 1, "mtime 变了");
  const missingRunsRoot = freshDir("no-baseline-runs");
  const noBase = await collect({ dirs: [dir], baseline: null, runsRoot: missingRunsRoot });
  assert.deepEqual(noBase.payload, { files: [], rejected: [{ reason: "baseline_missing", count: 1 }] });
  assert.equal(readdirSync(missingRunsRoot).length, 0, "无基线不建输出目录也不拷文件");
});

test("快照与收口：目录读失败 / 扫描截断记为不确定，对该目录不收且记 snapshot_uncertain（区分目录确认不存在）", async () => {
  const missingDir = join(root, "confirmed-absent");
  const okDir = freshDir("clean-sibling");
  const lockedDir = freshDir("locked-dir");
  const truncatedEntriesDir = freshDir("too-many-entries");
  const deepTruncatedDir = freshDir("too-deep");

  // 1) 目录不存在（ENOENT）：快照成功（uncertainReason=null，dirErrors 无错）。
  const absentSnap = snapshotOutputDirs(backendFor([missingDir]), {});
  assert.equal(absentSnap.uncertainReason, null);
  assert.equal(absentSnap.dirErrors.size, 0);

  // 2) 非 ENOENT lstat 错误 & readdir 错误：快照记 uncertain，收口对该目录不收（干净兄弟目录照收）。
  writeFileSync(join(lockedDir, "secret-img.png"), png(5, 5));
  const snapWithErr = snapshotOutputDirs(backendFor([lockedDir, okDir]), {
    fsOps: {
      lstatSync: (p) => {
        if (p === lockedDir) {
          const e = new Error("EACCES"); e.code = "EACCES"; throw e;
        }
        return fsReal().lstatSync(p);
      },
      readdirSync: (p, opts) => fsReal().readdirSync(p, opts),
    },
  });
  writeFileSync(join(okDir, "ok.png"), png(6, 6));
  assert.equal(snapWithErr.dirErrors.get(lockedDir), "snapshot_uncertain");
  assert.equal(snapWithErr.dirErrors.has(okDir), false);
  const resErr = await collect({ dirs: [lockedDir, okDir], baseline: snapWithErr });
  assert.deepEqual(resErr.payload.files.map((f) => f.originalName), ["ok.png"]);
  assert.deepEqual(reasons(resErr.payload), { snapshot_uncertain: 1 });

  // 收口阶段 readdir 失败：不收，记 snapshot_uncertain。
  const readdirFailRes = await collect({
    dirs: [lockedDir],
    fsOps: {
      readdirSync: (p, opts) => {
        if (p === lockedDir) { const e = new Error("EIO"); e.code = "EIO"; throw e; }
        return fsReal().readdirSync(p, opts);
      },
    },
  });
  assert.deepEqual(readdirFailRes.payload, { files: [], rejected: [{ reason: "snapshot_uncertain", count: 1 }] });

  // 3) 真实条目超 WALK_MAX_ENTRIES (2000) 或深度超 4 层：截断即 uncertain，收口不收。
  for (let i = 0; i < 2005; i += 1) writeFileSync(join(truncatedEntriesDir, `f-${i}.txt`), "x");
  writeFileSync(join(truncatedEntriesDir, "0000.png"), png(7, 7));
  const snapMany = snapshotOutputDirs(backendFor([truncatedEntriesDir]), {});
  assert.equal(snapMany.dirErrors.get(truncatedEntriesDir), "snapshot_uncertain");
  const manyRes = await collect({ dirs: [truncatedEntriesDir], baseline: snapMany });
  assert.deepEqual(manyRes.payload, { files: [], rejected: [{ reason: "snapshot_uncertain", count: 1 }] });

  mkdirSync(join(deepTruncatedDir, "d1", "d2", "d3", "d4", "d5"), { recursive: true });
  writeFileSync(join(deepTruncatedDir, "top.png"), png(8, 8));
  const deepRes = await collect({ dirs: [deepTruncatedDir] });
  assert.deepEqual(deepRes.payload, { files: [], rejected: [{ reason: "snapshot_uncertain", count: 1 }] });
});

test("落盘不覆盖（独占创建）：目标已存在就跳过并记 already_exists，原文件字节保留", async () => {
  const dir = freshDir("exclusive-wx");
  const bytes1 = png(21, 21);
  const bytes2 = png(22, 22);
  writeFileSync(join(dir, "a.png"), bytes1);
  utimesSync(join(dir, "a.png"), new Date(10000), new Date(10000));
  writeFileSync(join(dir, "b.png"), bytes2);
  utimesSync(join(dir, "b.png"), new Date(20000), new Date(20000));

  const runsRoot = freshDir("exclusive-runs");
  const existingName = `01-${sha(bytes1).slice(0, 8)}.png`;
  const existingPath = runOutputFilePath(runsRoot, RUN_ID, existingName);
  mkdirSync(runOutputsDir(runsRoot, RUN_ID), { recursive: true });
  writeFileSync(existingPath, Buffer.from("do-not-overwrite"));

  const { payload } = await collect({ dirs: [dir], runsRoot });
  assert.deepEqual(payload.files.map((f) => f.originalName), ["b.png"]);
  assert.deepEqual(reasons(payload), { already_exists: 1 });
  assert.equal(readFileSync(existingPath, "utf8"), "do-not-overwrite");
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

test("媒体类型登记表：image / video / audio 全部格式正例识别、ftyp 区分 mp4/mov/m4a、伪装文本与错误容器拒收", () => {
  const limitsByKind = Object.fromEntries(MEDIA_TYPE_REGISTRY.map((entry) => [entry.kind, entry.maxBytes]));
  assert.deepEqual(limitsByKind, {
    image: MEDIA_IMAGE_MAX_FILE_BYTES,
    video: MEDIA_VIDEO_MAX_FILE_BYTES,
    audio: MEDIA_AUDIO_MAX_FILE_BYTES,
  });
  assert.equal(MEDIA_TYPE_REGISTRY.length, 11);
  assert.deepEqual(GENERATION_TASK_TYPES, ["image"]);
  assert.equal(isGenerationTaskType("image"), true);
  assert.equal(isGenerationTaskType("code"), false);

  const positives = [
    [png(10, 10), "image", "image/png", "png", MEDIA_IMAGE_MAX_FILE_BYTES],
    [jpeg(10, 10), "image", "image/jpeg", "jpg", MEDIA_IMAGE_MAX_FILE_BYTES],
    [webpLossy(10, 10), "image", "image/webp", "webp", MEDIA_IMAGE_MAX_FILE_BYTES],
    [mp4Fixture(), "video", "video/mp4", "mp4", MEDIA_VIDEO_MAX_FILE_BYTES],
    [movFixture(), "video", "video/quicktime", "mov", MEDIA_VIDEO_MAX_FILE_BYTES],
    [ebml("webm"), "video", "video/webm", "webm", MEDIA_VIDEO_MAX_FILE_BYTES],
    [mp3Id3Fixture(), "audio", "audio/mpeg", "mp3", MEDIA_AUDIO_MAX_FILE_BYTES],
    [mp3FrameFixture(1), "audio", "audio/mpeg", "mp3", MEDIA_AUDIO_MAX_FILE_BYTES],
    [mp3FrameFixture(3), "audio", "audio/mpeg", "mp3", MEDIA_AUDIO_MAX_FILE_BYTES],
    [wavFixture(), "audio", "audio/wav", "wav", MEDIA_AUDIO_MAX_FILE_BYTES],
    [oggFixture("\x01vorbis"), "audio", "audio/ogg", "ogg", MEDIA_AUDIO_MAX_FILE_BYTES],
    [oggFixture("OpusHead"), "audio", "audio/ogg", "ogg", MEDIA_AUDIO_MAX_FILE_BYTES],
    [flacFixture(), "audio", "audio/flac", "flac", MEDIA_AUDIO_MAX_FILE_BYTES],
    [m4aFixture(), "audio", "audio/mp4", "m4a", MEDIA_AUDIO_MAX_FILE_BYTES],
  ];
  for (const [bytes, kind, mime, ext, maxBytes] of positives) {
    assert.deepEqual(sniffMedia(bytes), { kind, mime, ext, maxBytes }, `${mime}`);
    assert.equal(sniffImageContentType(bytes), kind === "image" ? mime : null);
  }

  const negatives = [
    ["plain text", Buffer.from("not media at all\n")],
    ["ftyp unknown brand", ftyp("XXXX", ["YYYY"])],
    ["ftyp truncated", Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d])],
    ["ftyp bad trailing", Buffer.concat([ftyp("isom", ["isom"]), Buffer.from("junk")])],
    ["webm matroska", ebml("matroska")],
    ["webm text prefix", Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("hello")])],
    ["mp3 id3 html", Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00<html>")],
    ["mp3 id3 bad version", Buffer.from("ID3\x09\x00\x00\x00\x00\x00\x05hello")],
    ["aac adts not mp3", Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x00, 0xfc])],
    ["mp3 sync with garbage", Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413), Buffer.from("garbage")])],
    ["wav missing fmt", Buffer.from("RIFF\x0c\x00\x00\x00WAVEjunk\x00\x00\x00\x00")],
    ["wav zero size", Buffer.from("RIFF\x00\x00\x00\x00WAVE....")],
    ["ogg text", Buffer.from("OggS\x00\x02not-really-ogg-at-all")],
    ["ogg theora video", oggFixture("\x80theora")],
    ["flac text", Buffer.from("fLaC not really a flac audio stream at all")],
    ["flac wrong block len", Buffer.from(`fLaC\x00\x00\x00\x10${"x".repeat(34)}`)],
    ["flac zero sample rate", Buffer.concat([Buffer.from("fLaC\x80\x00\x00\x22", "latin1"), Buffer.from([0, 16, 0, 16]), Buffer.alloc(30, 0)])],
  ];
  for (const [label, bytes] of negatives) {
    assert.equal(sniffMedia(bytes), null, `应拒收：${label}`);
  }
});

test("伪装文本拒收：扩展名是媒体名但内容不是登记表格式记 unsupported_type，零宽高记 bad_dimensions", async () => {
  const dir = freshDir("fake");
  writeFileSync(join(dir, "text.png"), "this is not really a png\n");
  writeFileSync(join(dir, "vector.png"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>\n');
  writeFileSync(join(dir, "fake.mp4"), "not an mp4 video\n");
  writeFileSync(join(dir, "fake.mp3"), "ID3<html>not mp3</html>");
  writeFileSync(join(dir, "zero-width.png"), png(0, 5));
  writeFileSync(join(dir, "ok.png"), png(1, 1));
  const { payload } = await collect({ dirs: [dir] });
  assert.deepEqual(payload.files.map((f) => f.originalName), ["ok.png"]);
  assert.deepEqual(reasons(payload), { unsupported_type: 4, bad_dimensions: 1 });
});

test("按类上限与总量上限：图片超 8 MB / 音频超 64 MB / 视频超 512 MB 拒收，音频 > 8 MB 放行，总量放宽至 1024 MB", async () => {
  assert.equal(RUN_OUTPUT_MAX_FILE_BYTES, 8 * 1024 * 1024);
  assert.equal(RUN_OUTPUT_MAX_TOTAL_BYTES, MEDIA_MAX_RUN_TOTAL_BYTES);
  assert.ok(RUN_OUTPUT_MAX_TOTAL_BYTES > 32 * 1024 * 1024);

  const bigDir = freshDir("too-large");
  writeFileSync(join(bigDir, "huge.png"), png(10, 10, MEDIA_IMAGE_MAX_FILE_BYTES));
  writeFileSync(join(bigDir, "fine.png"), png(10, 10));
  // 9 MB 的 wav（超过图片 8 MB 上限，但在音频 64 MB 上限内）应放行。
  writeFileSync(join(bigDir, "big-song.wav"), wavFixture(9 * 1024 * 1024));
  const big = await collect({ dirs: [bigDir] });
  assert.deepEqual(big.payload.files.map((f) => f.originalName).sort(), ["big-song.wav", "fine.png"]);
  assert.deepEqual(reasons(big.payload), { too_large: 1 });

  // 音频 > 64 MB 与视频 > 512 MB（用 fsOps 注入文件大小；wav 头里的 RIFF 总长同步写大以匹配 stat.size）。
  const overDir = freshDir("over-kind-limits");
  const overAudioBytes = wavFixture(64);
  overAudioBytes.writeUInt32LE(MEDIA_AUDIO_MAX_FILE_BYTES + 1 - 8, 4);
  const overVideoBytes = mp4Fixture(64);
  writeFileSync(join(overDir, "over.wav"), overAudioBytes);
  writeFileSync(join(overDir, "over.mp4"), overVideoBytes);
  const overReads = [];
  const overRes = await collect({
    dirs: [overDir],
    fsOps: {
      lstatSync: (p) => {
        const real = fsReal().lstatSync(p);
        if (p.endsWith("over.wav")) return { isFile: () => true, isSymbolicLink: () => false, size: MEDIA_AUDIO_MAX_FILE_BYTES + 1, mtimeMs: real.mtimeMs };
        if (p.endsWith("over.mp4")) return { isFile: () => true, isSymbolicLink: () => false, size: MEDIA_VIDEO_MAX_FILE_BYTES + 1, mtimeMs: real.mtimeMs };
        return real;
      },
      readdirSync: (p, opts) => fsReal().readdirSync(p, opts),
      createReadStream: (p, opts) => {
        overReads.push({ p, opts });
        return fsReal().createReadStream(p, opts);
      },
    },
  });
  assert.deepEqual(overRes.payload.files, []);
  assert.deepEqual(reasons(overRes.payload), { too_large: 2 });
  assert.equal(overReads.some((r) => r.p.endsWith("over.mp4")), false, "超过全局上限的视频在读之前直接拒、零读取");
  assert.equal(overReads.filter((r) => r.p.endsWith("over.wav")).length, 1, "超音频上限的 wav 只读一次文件头");

  const manyDir = freshDir("too-many");
  for (let i = 0; i < RUN_OUTPUT_MAX_FILES + 3; i += 1) writeFileSync(join(manyDir, `img-${String(i).padStart(2, "0")}.png`), png(20 + i, 20));
  const many = await collect({ dirs: [manyDir] });
  assert.equal(many.payload.files.length, RUN_OUTPUT_MAX_FILES);
  assert.deepEqual(reasons(many.payload), { over_file_limit: 3 });

  // 5 × 7 MB = 35 MB（大于旧 32 MB 上限）：在放宽后的总量上限内全部收下。
  const relaxedDir = freshDir("relaxed-total");
  for (let i = 0; i < 5; i += 1) writeFileSync(join(relaxedDir, `heavy-${i}.png`), png(30 + i, 30, 7 * 1024 * 1024));
  const relaxed = await collect({ dirs: [relaxedDir] });
  assert.equal(relaxed.payload.files.length, 5, "35 MB 在放宽后的每运行总量上限内");
  assert.deepEqual(relaxed.payload.rejected, []);

  // 超总量上限仍记 over_total_limit，且按 stat 预扣直接在读之前拒绝（被拒文件零读取）。
  const limitDir = freshDir("over-total");
  for (let i = 0; i < 3; i += 1) {
    const f = join(limitDir, `clip-${i}.mp4`);
    writeFileSync(f, mp4Fixture(20 + i));
    utimesSync(f, new Date(10000 + i * 1000), new Date(10000 + i * 1000));
  }
  const quotaReads = [];
  const overTotal = await collect({
    dirs: [limitDir],
    maxTotalBytes: 120,
    fsOps: {
      createReadStream: (p, opts) => {
        quotaReads.push(p);
        return fsReal().createReadStream(p, opts);
      },
    },
  });
  assert.equal(overTotal.payload.files.length, 2);
  assert.deepEqual(reasons(overTotal.payload), { over_total_limit: 1 });
  assert.equal(quotaReads.some((p) => p.endsWith("clip-2.mp4")), false, "超过剩余总量的第 3 个文件零读取");
});

test("大文件不整份进内存：超单类上限只读头不读体；流式落盘（按块读/写）的 sha256 与内容一致", async () => {
  const dir = freshDir("stream-and-header");
  // 1) 真实 > 8 MB 图片：只读至多 MEDIA_SNIFF_HEADER_BYTES（64 KB）文件头即判为 image/png 并按 stat.size 拒绝，不读剩余 8 MB。
  const hugePngBytes = png(12, 12, MEDIA_IMAGE_MAX_FILE_BYTES);
  const hugePngPath = join(dir, "huge.png");
  writeFileSync(hugePngPath, hugePngBytes);
  utimesSync(hugePngPath, new Date(1000), new Date(1000));

  // 2) > 2 × 头部窗口的合法大 WAV（200 KB）与大 PNG（150 KB）：头校验通过后流式哈希与流式落盘。
  const bigWavBytes = wavFixture(200 * 1024);
  const bigWavPath = join(dir, "big.wav");
  writeFileSync(bigWavPath, bigWavBytes);
  utimesSync(bigWavPath, new Date(2000), new Date(2000));

  const bigPngBytes = png(32, 16, 150 * 1024);
  const bigPngPath = join(dir, "big.png");
  writeFileSync(bigPngPath, bigPngBytes);
  utimesSync(bigPngPath, new Date(3000), new Date(3000));

  const readsByFile = new Map();
  const { payload, runsRoot } = await collect({
    dirs: [dir],
    fsOps: {
      createReadStream: (p, opts) => {
        const stat = readsByFile.get(p) ?? { calls: 0, opts: [], bytes: 0 };
        stat.calls += 1;
        stat.opts.push(opts);
        readsByFile.set(p, stat);
        const s = fsReal().createReadStream(p, opts);
        s.on("data", (chunk) => { stat.bytes += chunk.length; });
        return s;
      },
    },
  });

  assert.deepEqual(reasons(payload), { too_large: 1 });
  assert.equal(payload.files.length, 2);

  // 超限图片仅读头部（不读完整 8 MB 文件体）。
  const hugeRead = readsByFile.get(hugePngPath);
  assert.equal(hugeRead.calls, 1);
  assert.equal(hugeRead.bytes, MEDIA_SNIFF_HEADER_BYTES, "超限 png 仅读 64 KB 文件头");
  assert.ok(hugeRead.bytes < hugePngBytes.length);

  // 合法大文件（200 KB wav / 150 KB png）使用 stat.size 过长检、流式算出的 sha256 与落盘内容逐字节一致。
  const [wavEntry, pngEntry] = payload.files;
  assert.equal(wavEntry.kind, "audio");
  assert.equal(wavEntry.bytes, bigWavBytes.length);
  assert.equal(wavEntry.sha256, sha(bigWavBytes));
  assert.deepEqual(readFileSync(runOutputFilePath(runsRoot, RUN_ID, wavEntry.name)), bigWavBytes);

  assert.equal(pngEntry.kind, "image");
  assert.deepEqual([pngEntry.width, pngEntry.height], [32, 16]);
  assert.equal(pngEntry.bytes, bigPngBytes.length);
  assert.equal(pngEntry.sha256, sha(bigPngBytes));
  assert.deepEqual(readFileSync(runOutputFilePath(runsRoot, RUN_ID, pngEntry.name)), bigPngBytes);

  // 也支持在超大 WebP 文件头窗口内用 totalBytes 验总长并读取宽高（无需整文件在内存）。
  const realSize = 2_000_000;
  const webpHead = webpLossy(400, 300);
  webpHead.writeUInt32LE(realSize - 8, 4);
  assert.equal(sniffImageContentType(webpHead, realSize), "image/webp");
  assert.deepEqual(readImageDimensions(webpHead, "image/webp", realSize), { width: 400, height: 300 });
  assert.equal(sniffMedia(webpHead, realSize - 1), null, "stat.size 与 RIFF 头对不上时拒绝");
});

test("头部窗口回退：大 EXIF JPEG 跨 64 KB 找 SOF；跨窗 ID3v2 校验 MPEG 帧同步（伪装 HTML 拒收）", async () => {
  // 1) JPEG 的两段 APP1（各 55 KB，合计 > 100 KB）把 SOF0 推到 64 KB 窗口之后：分段跳过 EXIF 找回宽高，不记 bad_dimensions。
  const appSeg = (size) => {
    const b = Buffer.alloc(2 + size, 0x22);
    b.set([0xff, 0xe1], 0);
    b.writeUInt16BE(size, 2);
    return b;
  };
  const sof = Buffer.alloc(19);
  sof.set([0xff, 0xc0, 0x00, 0x11, 0x08], 0);
  sof.writeUInt16BE(480, 5);
  sof.writeUInt16BE(640, 7);
  sof.set([0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01], 9);
  const bigExifJpg = Buffer.concat([Buffer.from([0xff, 0xd8]), appSeg(55_000), appSeg(55_000), sof, Buffer.from([0xff, 0xd9])]);

  // 2) ID3v2 标签 80 KB（synchsafe）：后面跟真实 MPEG 帧应通过；后面跟 HTML 必须拒收（不凭 tagSize > 0 放行）。
  const makeLargeId3 = (tailBytes) => {
    const tagSize = 80 * 1024;
    const id3 = Buffer.from([
      0x49, 0x44, 0x33, 0x03, 0x00, 0x00,
      (tagSize >>> 21) & 0x7f, (tagSize >>> 14) & 0x7f, (tagSize >>> 7) & 0x7f, tagSize & 0x7f,
    ]);
    return Buffer.concat([id3, Buffer.alloc(tagSize, 0x00), tailBytes]);
  };
  const goodLargeMp3 = makeLargeId3(mp3FrameFixture(2));
  const fakeLargeId3 = makeLargeId3(Buffer.from("<html>definitely-not-mpeg-audio</html>"));

  assert.equal(sniffMedia(fakeLargeId3.subarray(0, MEDIA_SNIFF_HEADER_BYTES), fakeLargeId3.length), null, "ID3 跨窗在纯缓冲入口不盲放");

  const dir = freshDir("header-fallbacks");
  writeFileSync(join(dir, "big-exif.jpg"), bigExifJpg);
  utimesSync(join(dir, "big-exif.jpg"), new Date(1000), new Date(1000));
  writeFileSync(join(dir, "cover-art.mp3"), goodLargeMp3);
  utimesSync(join(dir, "cover-art.mp3"), new Date(2000), new Date(2000));
  writeFileSync(join(dir, "fake-art.mp3"), fakeLargeId3);
  utimesSync(join(dir, "fake-art.mp3"), new Date(3000), new Date(3000));

  const { payload, runsRoot } = await collect({ dirs: [dir] });
  assert.deepEqual(payload.files.map((f) => f.originalName), ["big-exif.jpg", "cover-art.mp3"]);
  assert.deepEqual(reasons(payload), { unsupported_type: 1 });
  assert.deepEqual([payload.files[0].width, payload.files[0].height], [640, 480]);
  assert.equal(payload.files[1].mime, "audio/mpeg");
  assert.equal(payload.files[1].sha256, sha(goodLargeMp3));
  assert.deepEqual(readFileSync(runOutputFilePath(runsRoot, RUN_ID, payload.files[0].name)), bigExifJpg);
});

test("失败路径（fsOps 注入）：哈希阶段长度变化 → unreadable；落盘阶段内容变化/写失败 → unreadable 且半截文件被删", async () => {
  const { open: openFile } = await import("node:fs/promises");

  // ① 哈希阶段文件长度变化（lstat 看到 100 KB，接续哈希读取返回截断字节）→ unreadable、无清单项。
  const hashDir = freshDir("hash-shrink");
  const sampleBytes = png(16, 16, 100 * 1024);
  const hashFile = join(hashDir, "shrink.png");
  writeFileSync(hashFile, sampleBytes);
  const hashRuns = freshDir("hash-shrink-runs");
  const shrinkRes = await collect({
    dirs: [hashDir],
    runsRoot: hashRuns,
    fsOps: {
      createReadStream: (p, opts) => {
        const s = fsReal().createReadStream(p, opts);
        if (p === hashFile && opts?.start === MEDIA_SNIFF_HEADER_BYTES) {
          return (async function* truncatedStream() {
            for await (const chunk of s) {
              yield chunk.subarray(0, 100);
              break;
            }
          })();
        }
        return s;
      },
    },
  });
  assert.deepEqual(shrinkRes.payload, { files: [], rejected: [{ reason: "unreadable", count: 1 }] });

  // ②a 落盘阶段内容变化（算 sha 之后拷贝流返回篡改字节）→ unreadable、目标文件被删、无清单项。
  const copyTamperDir = freshDir("copy-tamper");
  const copyFile = join(copyTamperDir, "tamper.png");
  writeFileSync(copyFile, sampleBytes);
  const copyTamperRuns = freshDir("copy-tamper-runs");
  let readCalls = 0;
  const copyTamperRes = await collect({
    dirs: [copyTamperDir],
    runsRoot: copyTamperRuns,
    fsOps: {
      createReadStream: (p, opts) => {
        readCalls += 1;
        // 第 1 次头部、第 2 次接续算 sha256、第 3 次（opts.start === undefined）是流式落盘：改写末尾字节。
        if (p === copyFile && opts?.start === undefined) {
          const orig = fsReal().createReadStream(p, opts);
          return (async function* mutatedStream() {
            for await (const chunk of orig) {
              const copy = Buffer.from(chunk);
              copy[copy.length - 1] ^= 0xff;
              yield copy;
            }
          })();
        }
        return fsReal().createReadStream(p, opts);
      },
    },
  });
  assert.ok(readCalls >= 3);
  assert.deepEqual(copyTamperRes.payload, { files: [], rejected: [{ reason: "unreadable", count: 1 }] });
  assert.deepEqual(readdirSync(runOutputsDir(copyTamperRuns, RUN_ID)), [], "校验不符时已删半截/误写入的目标文件");

  // ②b 落盘阶段写失败（写完第一块后报 EIO）→ unreadable、半截目标文件被删、无清单项。
  const writeFailDir = freshDir("write-fail");
  writeFileSync(join(writeFailDir, "fail.png"), sampleBytes);
  const writeFailRuns = freshDir("write-fail-runs");
  const writeFailRes = await collect({
    dirs: [writeFailDir],
    runsRoot: writeFailRuns,
    fsOps: {
      openExclusive: async (destPath) => {
        const handle = await openFile(destPath, "wx");
        let writes = 0;
        return {
          write: async (buf, offset, length) => {
            writes += 1;
            if (writes >= 2) {
              const err = new Error("EIO: mock disk write error");
              err.code = "EIO";
              throw err;
            }
            return handle.write(buf, offset, length);
          },
          close: () => handle.close(),
        };
      },
    },
  });
  assert.deepEqual(writeFailRes.payload, { files: [], rejected: [{ reason: "unreadable", count: 1 }] });
  assert.deepEqual(readdirSync(runOutputsDir(writeFailRuns, RUN_ID)), [], "写失败后半截目标文件被彻底删除");
});

test("同一张图出现在多个声明目录里只收一次", async () => {
  const a = freshDir("dup-a");
  const b = freshDir("dup-b");
  const bytes = png(40, 40, 5);
  writeFileSync(join(a, "one.png"), bytes);
  writeFileSync(join(b, "copy.png"), bytes);
  const { payload } = await collect({ dirs: [a, b] });
  assert.equal(payload.files.length, 1);
});

// ===== 事件形状与落盘 =====

test("事件形状：图片有 kind/width/height，视频与音频有 kind 且缺席宽高；文件名扩展名取自登记表", async () => {
  const dir = freshDir("shape");
  const imgBytes = png(128, 64, 9);
  const vidBytes = mp4Fixture(8);
  const movBytes = movFixture();
  const webmBytes = ebml("webm");
  const mp3Bytes = mp3Id3Fixture();
  const oggBytes = oggFixture();
  const flacBytes = flacFixture();
  const m4aBytes = m4aFixture();
  const fixtures = [
    ["My Drawing (1).png", imgBytes, 1000],
    ["clip.mp4", vidBytes, 2000],
    ["shot.mov", movBytes, 3000],
    ["loop.webm", webmBytes, 4000],
    ["track.mp3", mp3Bytes, 5000],
    ["voice.ogg", oggBytes, 6000],
    ["master.flac", flacBytes, 7000],
    ["note.m4a", m4aBytes, 8000],
  ];
  for (const [name, bytes, ms] of fixtures) {
    const p = join(dir, name);
    writeFileSync(p, bytes);
    utimesSync(p, new Date(ms), new Date(ms));
  }
  writeFileSync(join(dir, "notes.txt"), "not a media output");
  const { payload, transcript, runsRoot } = await collect({ dirs: [dir] });

  assert.equal(transcript.appended.length, 1);
  assert.equal(transcript.appended[0].type, "run.outputs");
  assert.deepEqual(Object.keys(payload).sort(), ["files", "rejected"]);
  assert.equal(payload.files.length, 8);
  const [img, mp4, mov, webm, mp3, ogg, flac, m4a] = payload.files;
  assert.deepEqual(Object.keys(img).sort(), ["bytes", "height", "kind", "mime", "name", "originalName", "sha256", "width"]);
  assert.equal(img.kind, "image");
  assert.equal(img.name, `01-${sha(imgBytes).slice(0, 8)}.png`);
  assert.equal(img.originalName, "My Drawing (1).png");
  assert.deepEqual([img.bytes, img.mime, img.width, img.height, img.sha256], [imgBytes.length, "image/png", 128, 64, sha(imgBytes)]);

  for (const [entry, expectedKind, expectedMime, expectedExt, bytes] of [
    [mp4, "video", "video/mp4", "mp4", vidBytes],
    [mov, "video", "video/quicktime", "mov", movBytes],
    [webm, "video", "video/webm", "webm", webmBytes],
    [mp3, "audio", "audio/mpeg", "mp3", mp3Bytes],
    [ogg, "audio", "audio/ogg", "ogg", oggBytes],
    [flac, "audio", "audio/flac", "flac", flacBytes],
    [m4a, "audio", "audio/mp4", "m4a", m4aBytes],
  ]) {
    assert.deepEqual(Object.keys(entry).sort(), ["bytes", "kind", "mime", "name", "originalName", "sha256"], `${expectedExt} 无宽高键`);
    assert.equal("width" in entry, false);
    assert.equal("height" in entry, false);
    assert.equal(entry.kind, expectedKind);
    assert.equal(entry.mime, expectedMime);
    assert.ok(entry.name.endsWith(`.${expectedExt}`));
    assert.deepEqual(readFileSync(runOutputFilePath(runsRoot, RUN_ID, entry.name)), bytes);
  }

  assert.deepEqual(payload.rejected, [{ reason: "unsupported_type", count: 1 }]);
  assert.ok(RUN_OUTPUT_REJECT_REASONS.includes("unsupported_type"));
  assert.ok(!RUN_OUTPUT_REJECT_REASONS.includes("not_image"));
  assert.ok(LEGACY_RUN_OUTPUT_REJECT_REASONS.includes("not_image"));
  // 被拒项只记原因码与数量：事件里没有路径内容。
  assert.ok(!JSON.stringify(payload).includes(dir) && !JSON.stringify(payload).includes("notes.txt"));

  const written = readdirSync(join(runsRoot, "outputs", RUN_ID));
  assert.equal(written.length, 8);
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

test("读面：readRunOutputs 校验新格式（含 video/audio 无宽高）并兼容旧转录的缺 kind 图片与 not_image 原因码", () => {
  const goodImg = {
    name: "01-abcdef12.png", kind: "image", originalName: "a.png", bytes: 10, mime: "image/png", width: 2, height: 3, sha256: "a".repeat(64),
  };
  const legacyImg = {
    name: "02-abcdef12.png", originalName: "legacy.png", bytes: 10, mime: "image/png", width: 2, height: 3, sha256: "b".repeat(64),
  };
  const goodVideo = {
    name: "03-abcdef12.mp4", kind: "video", originalName: "clip.mp4", bytes: 100, mime: "video/mp4", sha256: "c".repeat(64),
  };
  const goodAudio = {
    name: "04-abcdef12.mp3", kind: "audio", originalName: "song.mp3", bytes: 50, mime: "audio/mpeg", sha256: "d".repeat(64),
  };
  const events = [
    { type: "run.outputs", runId: "run_other", files: [goodImg], rejected: [] },
    { type: "run.outputs", runId: RUN_ID, files: [goodImg], rejected: [] },
    {
      type: "run.outputs",
      runId: RUN_ID,
      files: [
        goodImg,
        legacyImg,
        goodVideo,
        goodAudio,
        { ...goodImg, name: "../escape.png" },
        { ...goodImg, mime: "image/webp" }, // 扩展名与 MIME 对不上
        { ...goodImg, kind: "video" },      // kind 与扩展名对不上
        { ...goodVideo, width: 100, height: 100 }, // 非图片带了宽高
        { name: "05-abcdef12.mp4", originalName: "no-kind.mp4", bytes: 10, mime: "video/mp4", sha256: "e".repeat(64) }, // 非图片缺 kind
        { ...goodImg, sha256: "short" },
        { ...goodImg, width: 0 },
        null,
      ],
      rejected: [
        { reason: "not_image", count: 2 },
        { reason: "unsupported_type", count: 3 },
        { reason: "made_up", count: 1 },
        { reason: "too_large", count: -1 },
      ],
    },
  ];
  assert.deepEqual(readRunOutputs(events, RUN_ID), {
    files: [goodImg, { ...legacyImg, kind: "image" }, goodVideo, goodAudio],
    rejected: [{ reason: "not_image", count: 2 }, { reason: "unsupported_type", count: 3 }],
  });
  assert.equal(readRunOutputs(events, "run_missing"), null);
  assert.equal(readRunOutputs([], RUN_ID), null);
});

test("读面：取图校验——非图片直接拒绝，图片校验名字形状、大小、文件头类型、sha256", async () => {
  const dir = freshDir("read-image");
  writeFileSync(join(dir, "a.png"), png(12, 12));
  writeFileSync(join(dir, "b.mp4"), mp4Fixture());
  const { payload, runsRoot } = await collect({ dirs: [dir] });
  const imgEntry = payload.files.find((f) => f.kind === "image");
  const vidEntry = payload.files.find((f) => f.kind === "video");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, imgEntry).ok, true);
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, imgEntry).contentType, "image/png");
  assert.deepEqual(readRunOutputImage(runsRoot, RUN_ID, vidEntry), { ok: false, reason: "not_image" }, "非图片不经取图接口取");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...imgEntry, sha256: "0".repeat(64) }).ok, false, "sha 不符");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...imgEntry, bytes: imgEntry.bytes + 1 }).ok, false, "大小不符");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...imgEntry, mime: "image/jpeg" }).ok, false, "类型不符");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, { ...imgEntry, name: "../a.png" }).ok, false, "名字形状");
  assert.equal(readRunOutputImage(runsRoot, "run_missing", imgEntry).ok, false, "别的运行没有这个文件");
  // 落盘后被换成文本：文件头类型不符。
  writeFileSync(runOutputFilePath(runsRoot, RUN_ID, imgEntry.name), "swapped for text");
  assert.equal(readRunOutputImage(runsRoot, RUN_ID, imgEntry).reason, "not_image");
  assert.equal(isRunOutputName(imgEntry.name), true);
  assert.equal(isRunOutputName(vidEntry.name), true);
  assert.equal(isRunOutputName("01-ABCDEF12.png"), false);
});

// ===== 后端声明（agy 主会话目录；codex thread 目录） =====

test("agy：产出目录 = <注入主目录>/.wao/runtimes/antigravity-cli/home/.gemini/antigravity-cli/brain/<主会话 id>，只收主会话目录", () => {
  const home = freshDir("agy-home");
  const backend = new AntigravityCliBackend({ homeDirFn: () => home });
  const declared = backend.generatedOutputDirs({
    providerSessionId: MAIN_ID,
    events: [{ type: "run.event", kind: "tool_result", tool: "antigravity-step-1", output: "{}", isError: false, subagentConversationIds: [SUB_ID] }],
  });
  const brain = join(home, ".wao", "runtimes", "antigravity-cli", "home", ".gemini", "antigravity-cli", "brain");
  assert.deepEqual(declared.dirs, [join(brain, MAIN_ID)]);
  assert.deepEqual(declared.skipDirNames, [".system_generated"]);
  assert.deepEqual(backend.generatedOutputDirs({ providerSessionId: null, events: [] }).dirs, [], "没有会话 id 就没有目录");
  assert.deepEqual(backend.generatedOutputDirs({ providerSessionId: "../x", events: [] }).dirs, [], "形状不合格的会话 id 不用");
});

test("agy 端到端：只收主会话目录里的产出，.system_generated 与子代理/其它会话目录都不收", async () => {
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
    events: [],
    baseline: emptyBaseline(),
    runsRoot: freshDir("agy-e2e-runs"),
    runId: RUN_ID,
    transcript,
  });
  assert.deepEqual(payload.files.map((f) => [f.originalName, f.kind, f.mime, f.width, f.height]), [
    ["main.png", "image", "image/png", 11, 11],
  ]);
});

test("codex：产出目录与实际启动子进程 env 同源（合并 resolvedCredentials 与 agent.env，相对路径按 cwd 解析）", () => {
  const home = freshDir("codex-home");
  const backend = new CodexBackend({ homeDirFn: () => home });
  const prevEnv = process.env.CODEX_HOME;
  delete process.env.CODEX_HOME;
  try {
    assert.deepEqual(backend.generatedOutputDirs({ providerSessionId: MAIN_ID }), {
      dirs: [join(home, ".codex", "generated_images", MAIN_ID)], skipDirNames: [],
    });
    const credHome = freshDir("codex-cred");
    const agentHome = freshDir("codex-agent");
    assert.deepEqual(
      backend.generatedOutputDirs({ providerSessionId: MAIN_ID, resolvedCredentials: { CODEX_HOME: credHome } }).dirs,
      [join(credHome, "generated_images", MAIN_ID)],
      "采用 resolvedCredentials.CODEX_HOME",
    );
    assert.deepEqual(
      backend.generatedOutputDirs({
        providerSessionId: MAIN_ID,
        resolvedCredentials: { CODEX_HOME: credHome },
        agent: { backend: "codex", cwd: home, env: { CODEX_HOME: agentHome } },
      }).dirs,
      [join(agentHome, "generated_images", MAIN_ID)],
      "agent.env.CODEX_HOME 压过 resolvedCredentials（与 spawn buildChildEnv 同序）",
    );
    const workCwd = freshDir("codex-rel-cwd");
    assert.deepEqual(
      backend.generatedOutputDirs({
        providerSessionId: MAIN_ID,
        agent: { backend: "codex", cwd: workCwd, env: { CODEX_HOME: ".codex-local" } },
      }).dirs,
      [join(resolve(workCwd, ".codex-local"), "generated_images", MAIN_ID)],
      "相对 CODEX_HOME 按子进程 cwd 解析",
    );
    assert.deepEqual(backend.generatedOutputDirs({ providerSessionId: null }).dirs, []);
    assert.deepEqual(backend.generatedOutputDirs({ providerSessionId: "a/b" }).dirs, [], "thread id 不能带路径分隔符");
  } finally {
    if (prevEnv === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevEnv;
  }
});

// ===== Run 收口钩子 =====

function makeRun({
  taskType, backend, agent = {}, handle, transcript, runsRoot,
  outputsBaseline = null, transcriptFile, resolvedCredentials = null, effectiveCwd = null,
}) {
  const run = Object.create(Run.prototype);
  Object.assign(run, {
    runId: RUN_ID,
    agent,
    effectiveCwd: effectiveCwd ?? agent.cwd,
    backend,
    handle,
    transcript: { ...transcript, filePath: transcriptFile },
    runsRoot,
    taskType,
    _outputsBaseline: outputsBaseline,
    _outputsCollected: false,
    _resolvedCredentials: resolvedCredentials,
  });
  return run;
}

test("Run 收口钩子：只对 image 类型的运行跑；带有效基线才收、传递 resolvedCredentials；无基线恢复不收集且不覆写已有 run.outputs", async () => {
  const dir = freshDir("run-hook");
  writeFileSync(join(dir, "pic.png"), png(15, 15));
  const sessionFile = join(freshDir("run-hook-transcript"), `${RUN_ID}.jsonl`);
  writeFileSync(sessionFile, `${JSON.stringify({ type: "run.event", kind: "tool_result", tool: "antigravity-step-1", output: "{}", isError: false, runId: RUN_ID, seq: 1 })}\n`);
  const seen = [];
  const backend = { generatedOutputDirs: (input) => { seen.push(input); return { dirs: [dir], skipDirNames: [] }; } };

  const image = makeRun({
    taskType: "image",
    backend,
    agent: { env: { CODEX_HOME: dir } },
    resolvedCredentials: { CODEX_HOME: dir },
    handle: { observedSessionId: () => MAIN_ID },
    transcript: fakeTranscript(),
    runsRoot: freshDir("run-hook-runs"),
    outputsBaseline: emptyBaseline(),
    transcriptFile: sessionFile,
  });
  await image._collectRunOutputs();
  await image._collectRunOutputs();
  assert.equal(image.transcript.appended.length, 1, "单发防重");
  assert.equal(seen[0].providerSessionId, MAIN_ID);
  assert.deepEqual(seen[0].resolvedCredentials, { CODEX_HOME: dir });
  assert.equal(readRunOutputs(image.transcript.appended.map((e) => ({ ...e, runId: RUN_ID })), RUN_ID).files.length, 1);
  assert.ok(seen[0].events.some((e) => e.kind === "tool_result"), "后端拿到的是本运行转录事件");

  // 无基线恢复（如同 run 重放 / 终态后崩溃恢复）：不收集图片、记 baseline_missing。
  const recoveryRuns = freshDir("run-hook-recovery-runs");
  const recovered = makeRun({
    taskType: "image",
    backend,
    handle: { observedSessionId: () => MAIN_ID },
    transcript: fakeTranscript(),
    runsRoot: recoveryRuns,
    outputsBaseline: null,
    transcriptFile: sessionFile,
  });
  await recovered._collectRunOutputs();
  assert.equal(recovered.transcript.appended.length, 1);
  assert.deepEqual(recovered.transcript.appended[0], { type: "run.outputs", files: [], rejected: [{ reason: "baseline_missing", count: 1 }] });
  assert.equal(readdirSync(recoveryRuns).length, 0, "无基线不写输出文件");

  // 若转录里已有 run.outputs（例如正常收口后崩溃在 cleanup_done 前），再进 _collectRunOutputs 不追加覆盖。
  const alreadyRecordedFile = join(freshDir("run-hook-already"), `${RUN_ID}.jsonl`);
  writeFileSync(alreadyRecordedFile, `${JSON.stringify({ type: "run.outputs", runId: RUN_ID, seq: 1, files: [], rejected: [] })}\n`);
  const already = makeRun({
    taskType: "image", backend, handle: { observedSessionId: () => MAIN_ID }, transcript: fakeTranscript(),
    runsRoot: freshDir("run-hook-already-runs"), outputsBaseline: null, transcriptFile: alreadyRecordedFile,
  });
  await already._collectRunOutputs();
  assert.deepEqual(already.transcript.appended, [], "已有 run.outputs 不再写第二条");

  const research = makeRun({
    taskType: "research", backend, handle: { observedSessionId: () => MAIN_ID }, transcript: fakeTranscript(),
    runsRoot: freshDir("run-hook-runs2"), outputsBaseline: emptyBaseline(), transcriptFile: sessionFile,
  });
  await research._collectRunOutputs();
  assert.deepEqual(research.transcript.appended, [], "非 image 类型不收");

  const untyped = makeRun({
    taskType: null, backend, handle: {}, transcript: fakeTranscript(), runsRoot: freshDir("run-hook-runs3"),
    outputsBaseline: emptyBaseline(), transcriptFile: sessionFile,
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
  const backend = { generatedOutputDirs: (input) => { seen.push(input.providerSessionId); return { dirs: [dir], skipDirNames: [] }; } };
  const run = makeRun({
    taskType: "image", backend, handle: { observedSessionId: () => { throw new Error("parser gone"); } },
    transcript: fakeTranscript(), runsRoot: freshDir("run-hook-runs4"), outputsBaseline: emptyBaseline(), transcriptFile: sessionFile,
  });
  await run._collectRunOutputs();
  assert.deepEqual(seen, [MAIN_ID]);
  assert.equal(run.transcript.appended.length, 1);

  const broken = makeRun({
    taskType: "image", backend: { generatedOutputDirs: () => { throw new Error("boom"); } }, handle: {},
    transcript: fakeTranscript(), runsRoot: freshDir("run-hook-runs5"), outputsBaseline: emptyBaseline(), transcriptFile: join(root, "missing.jsonl"),
  });
  await assert.doesNotReject(() => broken._collectRunOutputs());
});

test("生成类任务的执行合同：只读合同与交付合同共同的生成分支注入同一句（非生成类字节不变；RunManager.resume 同源注入）", async () => {
  // 1) 共享合同构造器直接验证：只读与交付合同共同加一句，且不含具体后端名；非生成类字节不变。
  const roPlain = composeReadOnlyExecutionContract();
  const roGen = composeReadOnlyExecutionContract({ generation: true });
  const delPlain = composeDeliveryExecutionContract({ allowedPaths: ["src"] });
  const delGen = composeDeliveryExecutionContract({ allowedPaths: ["src"], generation: true });
  const delRoleGen = composeDeliveryRoleContract({ roleContract: "ROLE", allowedPaths: ["src"], generation: true });

  assert.equal(composeReadOnlyExecutionContract({ generation: false }), roPlain);
  assert.equal(composeDeliveryExecutionContract({ allowedPaths: ["src"], generation: false }), delPlain);
  assert.doesNotMatch(roPlain, /WAO collects generated files/);
  assert.doesNotMatch(delPlain, /WAO collects generated files/);

  const genLineRo = roGen.split("\n").find((l) => l.includes("WAO collects generated files"));
  const genLineDel = delGen.split("\n").find((l) => l.includes("WAO collects generated files"));
  assert.ok(genLineRo, "只读合同包含生成类一句");
  assert.ok(genLineRo.length <= 125, `生成类一句长度 ${genLineRo.length} ≤ 125`);
  assert.equal(genLineDel, genLineRo, "交付合同与只读合同注入逐字同一句");
  assert.ok(delRoleGen.includes(genLineRo), "composeDeliveryRoleContract 透传生成类一句");
  assert.match(genLineRo, /WAO collects generated files at closeout/);
  assert.match(genLineRo, /do not open them outside the workspace just to check/);
  assert.match(genLineRo, /state what you generated/);
  assert.doesNotMatch(genLineRo, /antigravity|agy|codex|claude|kimi|zcode/i, "措辞与后端无关");

  // 2) RunManager.resume 端到端：从持久化 taskType:"image" / tags.type:"image" 注入生成类一句；非生成类不注入。
  const runDir = freshDir("gen-resume-runs");
  const workDir = freshDir("gen-resume-cwd");
  const spawnedContracts = [];
  const config = { registry: "x", runDir, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0 };
  const registryHandle = {
    getAgent: (id) => ({ id, backend: "claude-code", cwd: workDir, model: { id: "claude-opus-5-5" } }),
    listAgents: () => [],
  };
  const manager = new RunManager({
    config,
    transcriptDir: runDir,
    backendFor: () => ({
      supportsRoleContract: true,
      replayByRespawn: true,
      validateAgentPolicy() {},
      async spawn(_agent, task) {
        spawnedContracts.push(task.roleContract);
        return {
          backend: "claude-code",
          backendSessionId: "proc_2",
          async *events() { yield { kind: "done", reason: "completed" }; },
          abort: async () => {},
        };
      },
    }),
  });

  const writeSeed = (runId, { startedExtra = {}, readOnly = true }) => {
    const wt = freshDir(`gen-wt-${runId}`);
    const events = [
      { ts: "2026-12-17T00:00:00.000Z", seq: 1, runId, agentId: "coder_hq", type: "run.started", backend: "claude-code", model: { id: "claude-opus-5-5" }, cwd: workDir, worktreePath: wt, worktreeBranch: `wao/${runId}`, ...(readOnly ? { worktreeForm: "private_clone", worktreeStrategy: "ephemeral" } : {}), ...startedExtra },
      ...(readOnly ? [{ ts: "2026-12-17T00:00:00.100Z", seq: 2, runId, agentId: "coder_hq", type: "run.read_only_declared" }] : []),
      { ts: "2026-12-17T00:00:01.000Z", seq: 3, runId, agentId: "coder_hq", type: "session.created", backend: "claude-code", backendSessionId: "proc_1" },
      { ts: "2026-12-17T00:00:01.100Z", seq: 4, runId, agentId: "coder_hq", type: "prompt.sent", prompt: "draw" },
      { ts: "2026-12-17T00:00:02.000Z", seq: 5, runId, agentId: "coder_hq", type: "run.state_change", from: "pending", to: "submitted", reason: "spawned" },
    ];
    writeFileSync(join(runDir, `${runId}.jsonl`), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  };

  writeSeed("run_gen_ro", { startedExtra: { taskType: "image" }, readOnly: true });
  const r1 = await manager.resume("run_gen_ro", { runDir, registryHandle });
  await r1.waitForCompletion({});
  assert.ok(spawnedContracts.at(-1).includes(genLineRo), "只读生成任务 resume 带生成条款");

  writeSeed("run_gen_tag", { startedExtra: { tags: { type: "image" } }, readOnly: true });
  const r2 = await manager.resume("run_gen_tag", { runDir, registryHandle });
  await r2.waitForCompletion({});
  assert.ok(spawnedContracts.at(-1).includes(genLineRo), "旧标签 type=image resume 同带生成条款");

  writeSeed("run_nongen_ro", { startedExtra: { taskType: "code" }, readOnly: true });
  const r3 = await manager.resume("run_nongen_ro", { runDir, registryHandle });
  await r3.waitForCompletion({});
  assert.equal(spawnedContracts.at(-1).includes(genLineRo), false, "非生成任务 resume 不带生成条款");
});

import * as realFs from "node:fs";
function fsReal() { return realFs; }
