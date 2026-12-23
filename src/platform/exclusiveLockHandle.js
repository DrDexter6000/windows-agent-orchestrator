// src/platform/exclusiveLockHandle.js
//
// 按名字独占的系统句柄，src/exclusiveLock.js 的底层。同一个名字同时只有一个持有者（同进程、
// 跨进程、不同工作目录都一样）；持有进程退出或被杀，系统自动释放；释放后立刻可以再取。
//
// 不靠"删路径来接管"：两个进程同时接管同一把死锁时，后到的会删掉先到者刚建的新锁，两边都进了
// 临界区。下面三种做法的独占与释放都由系统保证，没有残锁，也没有陈旧判定。
//
//   - Windows：命名管道。同一个管道名上只有一个监听者能成功，第二个拿到 EADDRINUSE。
//   - Linux：抽象命名空间 socket（路径以 NUL 开头，不落盘；只在同一网络命名空间内互斥），同样靠
//     EADDRINUSE。抽象地址的名字长度由传给 bind 的地址长度决定，尾部的 NUL 也算名字（unix(7)）；
//     libuv 传实际长度还是整个 sun_path 可能随版本不同（未逐版本核实），所以用非 NUL 字符把名字
//     补满 sun_path 的 108 字节，两种长度得到同一个地址。
//   - macOS：没有抽象 socket。open(2) 带 O_EXLOCK|O_NONBLOCK，被占得 EAGAIN，关闭句柄或进程死亡
//     由系统放锁。锁文件放固定目录 /tmp/wao-locks-<uid>/（不用 os.tmpdir()：它随 TMPDIR 变，两个
//     进程会各锁各的），从不删除。
//   - 其它系统：报不支持。
//
// 监听的两种：有连接进来立即 destroy，不往里写任何东西；unref 让它不拖住进程退出（打开的文件
// 描述符本来就不拖）。句柄不被子进程继承：libuv 打开文件固定加 O_CLOEXEC（src/unix/fs.c 的
// uv__fs_open），socket 同样是 close-on-exec；Windows 管道句柄默认不可继承。
// test/application/exclusiveLock.test.js 的跨进程用例在所跑的系统上钉这一点（macOS 尚未真跑过）。

import net from "node:net";
import * as nodeFs from "node:fs";

const SUN_PATH_BYTES = 108; // Linux sockaddr_un.sun_path
const O_NONBLOCK = 0x4; // macOS <sys/fcntl.h>；Node 的 fs.constants 里没有 O_EXLOCK
const O_EXLOCK = 0x20;

function listenOn(path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer((socket) => socket.destroy());
    const onError = (error) => {
      server.removeListener("listening", onListening);
      rejectPromise(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      server.on("error", () => {});
      server.unref();
      resolvePromise(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

function tryLockFile(name, fs, uid) {
  const dir = `/tmp/wao-locks-${uid}`;
  try {
    fs.mkdirSync(dir, 0o700);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  const info = fs.lstatSync(dir); // lstat：符号链接不算目录
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o777) !== 0o700) {
    throw new Error(`exclusiveLock: refusing lock directory ${dir}: it must be a real directory owned by uid ${uid} with mode 0700`);
  }
  const path = `${dir}/${name}`;
  let fd;
  try {
    fd = fs.openSync(path, nodeFs.constants.O_CREAT | nodeFs.constants.O_RDWR | O_NONBLOCK | O_EXLOCK, 0o600);
  } catch (error) {
    if (error?.code === "EAGAIN" || error?.code === "EWOULDBLOCK") return null;
    throw error;
  }
  let current = false;
  try {
    // 系统按闲置时间清 /tmp：拿到就刷新时间，免得持有中的旧锁文件被清掉（这不是拿年龄判锁）。
    const now = new Date();
    fs.futimesSync(fd, now, now);
    // 打开与现在之间文件可能已被清掉或换掉；那样锁住的是别人看不见的旧文件，这次不算取到。
    const locked = fs.fstatSync(fd, { bigint: true });
    const named = fs.statSync(path, { bigint: true, throwIfNoEntry: false });
    current = named?.dev === locked.dev && named?.ino === locked.ino;
  } finally {
    if (!current) fs.closeSync(fd);
  }
  return current ? { release: async () => fs.closeSync(fd) } : null;
}

/**
 * 试着取一次名为 name 的独占句柄：取到返回 `{ release }`（只调一次），已被别人持有返回 null，
 * 其它情况抛错。第二个参数只供测试注入。
 */
export async function tryExclusiveLock(name, { platform = process.platform, listen = listenOn, fs = nodeFs, uid = process.getuid?.() } = {}) {
  if (platform === "darwin") return tryLockFile(name, fs, uid);
  let path;
  if (platform === "win32") path = `\\\\.\\pipe\\${name}`;
  else if (platform === "linux") path = `\0${name}`.padEnd(SUN_PATH_BYTES, ".");
  else throw new Error(`exclusiveLock: unsupported platform ${platform}`);
  let server;
  try {
    server = await listen(path);
  } catch (error) {
    if (error?.code === "EADDRINUSE") return null;
    throw error;
  }
  return { release: () => new Promise((resolvePromise) => server.close(() => resolvePromise())) };
}
