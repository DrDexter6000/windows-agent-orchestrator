import { spawn } from "node:child_process";
import { resolve } from "node:path";

import { inheritedEnvNames, readWindowsUserEnvState } from "../application/credentialReadiness.js";
import { readRegistryAttempt } from "../registry.js";
import { lanesDocForCall } from "./shared.js";
import { linesError } from "../safeText.js";

export const KEY_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

export const KEY_USAGE_TEXT = `用法：npm run cli -- wao key set <变量名>
只在 Windows 当前用户作用域保存 API key 或令牌；只接受交互终端和可见 ASCII，输入不回显，值不进命令行或子进程参数。
变量名必须匹配 ^[A-Za-z_][A-Za-z0-9_]{0,63}$，值最长 4096 个字符；已有值时默认不覆盖。`;

const INVALID_INPUT_MESSAGE = "输入里有方向键、Esc、空格、输入法字符等，已中止，未写入；请重新运行，直接粘贴或输入 key";
const MULTILINE_MESSAGE = "粘贴的内容有多行，未写入";
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const SYSTEM_NAMES = new Set([
  "PATH", "PATHEXT", "TEMP", "TMP", "PSMODULEPATH", "COMSPEC", "USERPROFILE",
  "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "SYSTEMROOT", "WINDIR",
]);

/** `wao key set` 只支持 Windows：Linux / macOS 缺 key 时的做法（本命令与 doctor 共用）。 */
export function shellEnvHint(name) {
  return `在 shell 的启动文件里设置环境变量 ${name}，重开终端并重启宿主后再跑 wao doctor（不要把值写进命令行或仓库）`;
}

class TerminalInputError extends Error {}

function setRawMode(stdin, enabled) {
  if (typeof stdin.setRawMode !== "function") return false;
  try {
    stdin.setRawMode(enabled);
    return true;
  } catch {
    return false;
  }
}

function markerAt(text, index, markers) {
  for (const marker of markers) {
    if (text.startsWith(marker, index)) return { kind: "full", length: marker.length };
  }
  const rest = text.slice(index);
  if (markers.some((marker) => marker.startsWith(rest))) return { kind: "prefix" };
  return { kind: "invalid" };
}

function createTerminalInputSession(stdin, stdout, processEvents, pasteWindowMs) {
  let buffer = "";
  let current = null;
  let closed = false;
  const restore = () => { setRawMode(stdin, false); };
  const onData = (chunk) => {
    if (closed) return;
    buffer += String(chunk);
    current?.onChunk();
  };
  const onError = () => current?.onError(new TerminalInputError("无法读取终端输入。"));
  const onAbort = () => current?.onAbort();
  const close = () => {
    if (closed) return;
    closed = true;
    buffer = "";
    current = null;
    stdin.off("data", onData);
    stdin.off("error", onError);
    stdin.off("end", onError);
    stdin.off("close", onError);
    processEvents.off("SIGINT", onAbort);
    processEvents.off("SIGBREAK", onAbort);
    processEvents.off("exit", restore);
    stdin.pause();
    restore();
  };
  if (!setRawMode(stdin, true)) {
    restore();
    throw new TerminalInputError("无法关闭终端回显，未写入。");
  }
  stdin.on("data", onData);
  stdin.once("error", onError);
  stdin.once("end", onError);
  stdin.once("close", onError);
  processEvents.once("SIGINT", onAbort);
  processEvents.once("SIGBREAK", onAbort);
  processEvents.once("exit", restore);
  stdin.setEncoding("utf8");
  stdin.resume();

  const readLine = (prompt, { confirmation = false } = {}) => new Promise((resolvePromise, rejectPromise) => {
    if (closed) {
      rejectPromise(new TerminalInputError("无法读取终端输入。"));
      return;
    }
    let line = "";
    let pending = "";
    let entered = false;
    let multiline = false;
    let settled = false;
    let newlineWritten = false;
    let drainTimer = null;
    let escapeTimer = null;
    stdout.write(prompt);
    const newline = () => {
      if (!newlineWritten) stdout.write("\n");
      newlineWritten = true;
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (drainTimer) clearTimeout(drainTimer);
      if (escapeTimer) clearTimeout(escapeTimer);
      if (current === reader) current = null;
      newline();
      if (error) rejectPromise(error);
      else resolvePromise(line);
    };
    const finishDrain = () => {
      if (pending.length > 0) multiline = true;
      if (multiline) finish(new TerminalInputError(MULTILINE_MESSAGE));
      else finish();
    };
    const onAbort = () => finish(new TerminalInputError(multiline ? MULTILINE_MESSAGE : "已中止，未写入。"));
    const onChunk = () => {
      if (settled) return;
      if (entered) {
        if (drainTimer) clearTimeout(drainTimer);
        drainTimer = setTimeout(finishDrain, pasteWindowMs);
      }
      if (multiline) {
        buffer = "";
        return;
      }
      if (escapeTimer) {
        clearTimeout(escapeTimer);
        escapeTimer = null;
      }
      const text = pending + buffer;
      pending = "";
      buffer = "";
      let index = 0;
      while (index < text.length) {
        const char = text[index];
        if (entered) {
          if (char === "\u0003") {
            onAbort();
            return;
          }
          if (char === "\r" || char === "\n") {
            index += 1;
            continue;
          }
          if (char === "\x1b") {
            const marker = markerAt(text, index, [PASTE_END]);
            if (marker.kind === "full") {
              index += marker.length;
              continue;
            }
            if (marker.kind === "prefix") {
              pending = text.slice(index);
              return;
            }
          }
          multiline = true;
          return;
        }
        if (char === "\u0003") {
          onAbort();
          return;
        }
        if (char === "\r" || char === "\n") {
          entered = true;
          newline();
          drainTimer = setTimeout(finishDrain, pasteWindowMs);
          index += 1;
          continue;
        }
        if (char === "\b" || char === "\u007f") {
          line = line.slice(0, -1);
          index += 1;
          continue;
        }
        if (char === "\x1b") {
          const marker = markerAt(text, index, [PASTE_START, PASTE_END]);
          if (marker.kind === "full") {
            index += marker.length;
            continue;
          }
          if (marker.kind === "prefix") {
            pending = text.slice(index);
            escapeTimer = setTimeout(() => finish(new TerminalInputError(INVALID_INPUT_MESSAGE)), pasteWindowMs);
            return;
          }
          finish(new TerminalInputError(INVALID_INPUT_MESSAGE));
          return;
        }
        const code = char.charCodeAt(0);
        const confirmationWhitespace = confirmation && (code === 0x20 || code === 0x09);
        if (!confirmationWhitespace && (code < 0x21 || code > 0x7e)) {
          finish(new TerminalInputError(INVALID_INPUT_MESSAGE));
          return;
        }
        line += char;
        if (line.length > 4096) {
          finish(new TerminalInputError("值超过 4096 个字符，已中止，未写入"));
          return;
        }
        index += 1;
      }
    };
    const reader = { onChunk, onError: finish, onAbort };
    current = reader;
    onChunk();
  });

  return { readLine, close };
}

function encodePowerShell(script) {
  return Buffer.from(script, "utf16le").toString("base64");
}

function writeWindowsUserEnv({ name, value, env, spawnFn }) {
  const script = "$ErrorActionPreference = 'Stop'; "
    + "$name = [Environment]::GetEnvironmentVariable('WAO_KEY_NAME', 'Process'); "
    + "$value = [Console]::In.ReadToEnd(); "
    + "[Environment]::SetEnvironmentVariable($name, $value, 'User')";
  const argv = ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script)];
  const options = {
    windowsHide: true,
    timeout: 10_000,
    env: { ...env, WAO_KEY_NAME: name },
    stdio: ["pipe", "ignore", "ignore"],
  };

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (reason = null) => {
      if (settled) return;
      settled = true;
      resolvePromise({ reason });
    };
    let child;
    try {
      child = spawnFn("powershell.exe", argv, options);
    } catch {
      finish("无法启动 PowerShell");
      return;
    }
    child.once("error", () => finish("无法启动 PowerShell"));
    child.once("close", (code) => {
      if (code === 0) finish();
      else if (child.killed) finish("PowerShell 写入超时");
      else finish(`PowerShell 退出码 ${Number.isInteger(code) ? code : "未知"}`);
    });
    child.stdin.on("error", () => {});
    try {
      child.stdin.end(value);
    } catch {
      child.kill();
      finish("无法把值交给 PowerShell");
    }
  });
}

async function readUserState(name, reader) {
  try {
    const state = await reader(name);
    return state && typeof state === "object" ? state : { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}

async function registryUsesName(name, config, deps) {
  try {
    const lanesDoc = lanesDocForCall({}, config, config.loadLanesConfigFn);
    const readAttempt = deps.readRegistryAttemptFn ?? readRegistryAttempt;
    const attempt = await readAttempt(resolve(config.registry ?? "config/agents.json"), lanesDoc);
    if (attempt.error || !attempt.registry) return undefined;
    const expected = name.toUpperCase();
    for (const [, agent] of attempt.registry.effectiveEntries()) {
      const names = [
        agent?.credentialEnv,
        agent?.tokenEnv,
        ...Object.keys(agent?.env ?? {}),
        ...inheritedEnvNames(agent),
      ];
      if (names.some((candidate) => typeof candidate === "string" && candidate.toUpperCase() === expected)) return true;
    }
    return false;
  } catch {
    return undefined;
  }
}

function hasProcessValue(env, name) {
  const expected = name.toUpperCase();
  return Object.keys(env).some((key) => key.toUpperCase() === expected && typeof env[key] === "string" && env[key].length > 0);
}

export async function waoKeyCommand(args, config = {}, deps = {}) {
  const [sub, ...tail] = args;
  const help = sub === "--help" || sub === "-h"
    || (sub === "set" && tail.length === 1 && (tail[0] === "--help" || tail[0] === "-h"));
  const stdout = deps.stdout ?? process.stdout;
  if (help) {
    stdout.write(`${KEY_USAGE_TEXT}\n`);
    return;
  }
  if (sub !== "set") {
    throw linesError([`Unknown wao key subcommand: ${sub ?? "(none)"}. Try: wao key set`]);
  }
  if (tail.length !== 1) throw linesError(KEY_USAGE_TEXT.split("\n"));

  const name = tail[0];
  if (!KEY_NAME_PATTERN.test(name)) {
    throw new Error("变量名必须匹配 ^[A-Za-z_][A-Za-z0-9_]{0,63}$（字母或下划线开头，只用字母、数字、下划线，最长 64 位）。");
  }
  if (SYSTEM_NAMES.has(name.toUpperCase())) throw new Error(`${name} 是系统变量名，拒绝修改。`);
  const platform = deps.platform ?? process.platform;
  if (platform !== "win32") {
    throw new Error(`只支持 Windows。请${shellEnvHint(name)}。`);
  }
  const stdin = deps.stdin ?? process.stdin;
  if (stdin.isTTY !== true) {
    throw new Error("请在 PowerShell 或 Windows Terminal 里运行；Git Bash（mintty）里 stdin 不是终端，也会被拒。");
  }

  const processEvents = deps.processEvents ?? process;
  const env = deps.env ?? process.env;
  const userEnvStateReader = deps.userEnvStateReader ?? config.userEnvStateReader ?? readWindowsUserEnvState;
  const existing = await readUserState(name, userEnvStateReader);
  if (existing.status !== "value" && existing.status !== "absent") {
    throw new Error("读不到现有值，为免误覆盖，未写入");
  }

  let value;
  let session;
  try {
    session = createTerminalInputSession(stdin, stdout, processEvents, deps.pasteWindowMs ?? 300);
    if (existing.status === "value") {
      const answer = await session.readLine(`${name} 已有值，覆盖吗？(y/N) `, { confirmation: true });
      if (!["y", "yes"].includes(answer.trim().toLowerCase())) {
        stdout.write(`未覆盖 ${name}。\n`);
        return;
      }
    } else if (hasProcessValue(env, name)) {
      stdout.write("当前终端另有同名临时值，不会改它\n");
    }
    value = await session.readLine(`输入 ${name} 的值（不回显，回车结束）：`);
    if (value.length === 0) throw new Error(`${name} 的值不能为空。`);
  } finally {
    session?.close();
  }

  const onWriteInterrupt = () => {};
  processEvents.on("SIGINT", onWriteInterrupt);
  processEvents.on("SIGBREAK", onWriteInterrupt);
  let outcome;
  let stored;
  try {
    outcome = await writeWindowsUserEnv({
      name,
      value,
      env,
      spawnFn: deps.spawnFn ?? spawn,
    });
    stored = await readUserState(name, userEnvStateReader);
  } finally {
    processEvents.off("SIGINT", onWriteInterrupt);
    processEvents.off("SIGBREAK", onWriteInterrupt);
  }
  if (stored.status !== "value" && stored.status !== "absent") {
    throw new Error("已尝试写入，但读不回来，无法确认；请重跑 wao doctor 核对");
  }
  const matches = stored.status === "value" && stored.value === value;
  if (!matches) {
    if (outcome.reason) throw new Error(`写入 ${name} 失败：${outcome.reason}`);
    throw new Error(`写入 ${name} 后核对不一致`);
  }
  stdout.write(outcome.reason
    ? `已写入 ${name}（PowerShell 回报失败，但核对一致）\n`
    : `已写入并核对一致 ${name}（Windows 用户级环境变量）\n`);
  stdout.write("已打开的终端要重开才看得到；WAO 派发不用重开\n");

  const used = await registryUsesName(name, config, deps);
  if (used === false) {
    stdout.write(`注册表里没有车道声明 ${name}（若用在别处可忽略；请检查拼写）\n`);
  }
}
