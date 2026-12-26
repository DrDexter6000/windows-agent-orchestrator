// src/platform/lanAddress.js
//
// 看板局域网模式的多网卡选址（shared 层叶子：只依赖 node:os，支持注入读数）。
//
//   - selectLanAddresses：从 os.networkInterfaces() 的读数里挑"该拿去给人连"的
//     IPv4。只保留 family IPv4 且非 internal 的地址；硬排除链路本地
//     （169.254.0.0/16）与 Clash Fake-IP TUN（198.18.0.0/15）。排序打分：
//     网段偏好 192.168/16 > 10/8 > 172.16/12 > 其他，Tailscale 的 100.64/10
//     保留为候选但降权；物理网卡优于虚拟/隧道网卡（名字匹配，先判隧道/虚拟再判
//     物理——"vEthernet (WSL)" 同时含 "ethernet"，顺序反了就会误判成物理）；
//     WSL/Hyper-V 网关常见的 .56.1 / .137.1 尾组再降权。explicitly 给了
//     preferredHost（--lan-host）且它确实在当前网卡上时，它就是 primary。
//   - listLocalLanIpv4Set：本机当前全部非回环 IPv4（同样的硬排除），供 Host
//     白名单逐请求核对。
//   - isValidLanIpv4：点分四段、每段 0..255、不接受前导零；排除 0.0.0.0、
//     127.0.0.0/8、169.254.0.0/16、255.255.255.255 及一切 >=224（组播/保留段）。
//
// 架构契约：shared 层零上向依赖；系统差异只住这里（platformCensus）。

import { networkInterfaces } from "node:os";

/** 隧道/虚拟专网类网卡名（先于物理判定）：Tailscale、WireGuard、ZeroTier、各类 TUN/TAP、Clash/Meta/sing-box、macOS 的 awdl/llw。 */
const TUNNEL_NAME_RE = /tailscale|wireguard|zerotier|wintun|utun|(^|[^a-z])tun|(^|[^a-z])tap|clash|sing-box|\bmeta\b|awdl|(^|[^a-z])llw/i;

/** 虚拟/桥接类网卡名：vEthernet(WSL)、Hyper-V、Docker、veth/br-、VMware/VirtualBox、virbr、蓝牙、anpi。 */
const VIRTUAL_NAME_RE = /vethernet|hyper-v|wsl|docker|br-|veth|vmnet|vmware|virtualbox|vbox|virbr|bluetooth|anpi/i;

/** 物理网卡名：Wi-Fi、WLAN、以太网、en0/en1、以及 wlp、eth、enp、eno、ens 开头的名字。 */
const PHYSICAL_NAME_RE = /wi-fi|wlan|ethernet|以太网|en[0-9]|^wlp|^eth|^enp|^eno|^ens/i;

/** 点分四段（每段 0..255、不接受前导零）→ 四个十进制数；形状不对给 null。 */
function parseDottedQuad(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value);
  if (match === null) return null;
  const octets = match.slice(1).map((text) => (text.length > 1 && text.startsWith("0") ? null : Number(text)));
  if (octets.some((n) => n === null || n > 255)) return null;
  return octets;
}

/**
 * 合法的"可以拿去连"的局域网 IPv4：点分四段、0..255、无前导零；排除 0.0.0.0、
 * 127/8（回环）、169.254/16（链路本地）、198.18.0.0/15（Clash Fake-IP TUN——形状
 * 合法但不代表真网，显式 --lan-host 与自动选址在这里同一口径被拒）、>=224（组播与
 * 保留段，含 255.255.255.255）。
 */
export function isValidLanIpv4(value) {
  const octets = parseDottedQuad(value);
  if (octets === null) return false;
  const [a, b] = octets;
  if (a === 0 || a === 127) return false; // 0.0.0.0/8、"本机"；127.0.0.0/8 回环
  if (a === 169 && b === 254) return false; // 链路本地
  if (a === 198 && (b === 18 || b === 19)) return false; // Clash Fake-IP TUN（198.18.0.0/15）
  if (a >= 224) return false; // 组播 224/4 与保留 240/4（含 255.255.255.255）
  return true;
}

/** 网段序（越小越优）：192.168/16 > 10/8 > 172.16/12 > 其他 > 100.64/10（Tailscale 降权备选）。 */
function subnetRank(octets) {
  const [a, b] = octets;
  if (a === 192 && b === 168) return 0;
  if (a === 10) return 1;
  if (a === 172 && b >= 16 && b <= 31) return 2;
  if (a === 100 && b >= 64 && b <= 127) return 5;
  return 3;
}

/** 名字分类（先隧道、再虚拟、后物理——"vEthernet"含"ethernet"，顺序不能反）。 */
function kindOf(ifaceName) {
  const name = String(ifaceName ?? "");
  if (TUNNEL_NAME_RE.test(name)) return "tunnel";
  if (VIRTUAL_NAME_RE.test(name)) return "virtual";
  if (PHYSICAL_NAME_RE.test(name)) return "physical";
  return "virtual"; // 认不出的名字保守按虚拟降权
}

const KIND_RANK = Object.freeze({ physical: 0, virtual: 1, tunnel: 2 });
/** WSL/Hyper-V NAT 网关常见的 .56.1 / .137.1 尾组：再降权。 */
const GATEWAY_TAIL_PENALTY = 3;

/**
 * 打分（越小越优）：**网卡类别是主序（physical 恒在 virtual/tunnel 之前）**，网段
 * 偏好是同类别内的次序，网关尾组在同类别同网段内再降权。权重 100/10 拉开数量级——
 * 公司 10.x 物理 Wi-Fi（0*100 + 1*10）必须赢过 192.168 虚拟网卡（1*100 + 0*10 + 3）。
 */
function scoreOf(octets, ifaceName, kind) {
  const tail = `${octets[2]}.${octets[3]}`;
  return KIND_RANK[kind] * 100 + subnetRank(octets) * 10
    + (tail === "56.1" || tail === "137.1" ? GATEWAY_TAIL_PENALTY : 0);
}

/** 两处共用的一条采集路径：读数 → 过滤（IPv4、非 internal、形状合法）→ 候选条目。 */
function collectLanEntries(read) {
  let raw = null;
  try {
    raw = read();
  } catch {
    raw = null;
  }
  const entries = [];
  if (raw === null || typeof raw !== "object") return entries;
  for (const [iface, list] of Object.entries(raw)) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (entry === null || typeof entry !== "object") continue;
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (entry.internal === true) continue;
      if (!isValidLanIpv4(entry.address)) continue;
      const kind = kindOf(iface);
      entries.push({ address: entry.address, iface, kind, octets: parseDottedQuad(entry.address) });
    }
  }
  return entries;
}

/**
 * 从网卡读数里挑出全部可连的局域网 IPv4（硬排除 + 分类打分后升序）。
 * 读数注入（networkInterfacesFn）供单测；生产读 os.networkInterfaces()。
 * 读数不可用（抛错/形状不对）时如实给空表，绝不猜一个地址。
 *
 * @param {{networkInterfacesFn?: Function, preferredHost?: string}} [opts]
 * @returns {{primary: string|null, candidates: Array<{address: string, iface: string, kind: "physical"|"virtual"|"tunnel"}>}}
 */
export function selectLanAddresses({ networkInterfacesFn, preferredHost } = {}) {
  const read = typeof networkInterfacesFn === "function" ? networkInterfacesFn : networkInterfaces;
  const scored = collectLanEntries(read)
    .map((entry) => ({ ...entry, score: scoreOf(entry.octets, entry.iface, entry.kind) }));
  scored.sort((a, b) => a.score - b.score
    || (a.iface < b.iface ? -1 : a.iface > b.iface ? 1 : 0)
    || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  const candidates = scored.map(({ address, iface, kind }) => ({ address, iface, kind }));
  const preferred = typeof preferredHost === "string"
    && candidates.some((candidate) => candidate.address === preferredHost)
    ? preferredHost
    : candidates.length > 0 ? candidates[0].address : null;
  return { primary: preferred, candidates };
}

/** 本机当前全部非回环 IPv4（与 selectLanAddresses 同一采集路径与硬排除）；Host 白名单逐请求用它核对。 */
export function listLocalLanIpv4Set(networkInterfacesFn) {
  const read = typeof networkInterfacesFn === "function" ? networkInterfacesFn : networkInterfaces;
  return new Set(collectLanEntries(read).map((entry) => entry.address));
}
