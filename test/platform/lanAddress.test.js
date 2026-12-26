// test/platform/lanAddress.test.js
//
// LAN 批（第 1A 批）：看板局域网选址（src/platform/lanAddress.js）。
//
//   - isValidLanIpv4：点分四段闭集（无前导零、0..255）；排除 0.0.0.0、127/8、169.254/16、
//     >=224（组播/保留段）与非字符串——这是 Host 白名单与记录校验共用的唯一形状判定；
//   - selectLanAddresses：只收 IPv4 且非 internal；硬排除链路本地与 Clash Fake-IP
//     （198.18/15）；网段偏好 192.168/16 > 10/8 > 172.16/12 > 其他 > 100.64/10（Tailscale
//     降权备选）；物理优于虚拟/隧道（vEthernet 先判虚拟——名字里也有 ethernet）；
//     .56.1/.137.1 尾组（WSL/Hyper-V 网关）再降权；preferredHost 在场时固定为 primary；
//     读数抛错/形状不对如实给空表（primary null），绝不猜；
//   - listLocalLanIpv4Set：与 selectLanAddresses 同一硬排除，不打分；Host 白名单逐请求用。
//
// 纯确定性：networkInterfaces 读数全部注入，无系统调用、无网络。

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  selectLanAddresses,
  listLocalLanIpv4Set,
  isValidLanIpv4,
} from "../../src/platform/lanAddress.js";

const v4 = (address, extra = {}) => ({ family: "IPv4", internal: false, address, ...extra });
const ifaces = (entries) => () => entries;

test("isValidLanIpv4: the dotted-quad closed set — canonical form only, loopback/link-local/multicast out", () => {
  for (const good of ["192.168.1.10", "10.0.0.5", "172.16.3.4", "172.31.255.254", "100.100.5.3", "8.8.8.8", "1.1.2.3"]) {
    assert.equal(isValidLanIpv4(good), true, good);
  }
  for (const bad of [
    "0.0.0.0", "127.0.0.1", "127.255.255.255", "169.254.1.1", "224.0.0.1", "239.1.2.3",
    "240.0.0.1", "255.255.255.255", "256.1.1.1", "1.2.3.256", "1.2.3", "1.2.3.4.5",
    "01.2.3.4", "192.168.001.005", "1.2.3.04", "192.168.1.10 ", " 192.168.1.10",
    "192.168.1.10/24", "::1", "fe80::1", "localhost", "", null, undefined, 42, {},
    "192.168.1.-1", "１９２.１６８.１.１", "0x1.2.3.4",
    // Clash Fake-IP TUN 段（198.18.0.0/15）：显式 --lan-host 与自动选址同一口径拒绝。
    "198.18.0.1", "198.18.255.255", "198.19.9.9", "198.19.0.0",
  ]) {
    assert.equal(isValidLanIpv4(bad), false, JSON.stringify(bad));
  }
});

test("selectLanAddresses: only IPv4 non-internal addresses; IPv6 and internal entries never appear", () => {
  const read = ifaces({
    "Ethernet": [v4("192.168.1.2"), { family: "IPv6", internal: false, address: "fe80::1" }, { family: 4, internal: false, address: "192.168.1.3" }],
    "Loopback Pseudo-Interface": [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
  });
  const { primary, candidates } = selectLanAddresses({ networkInterfacesFn: read });
  assert.deepEqual(candidates.map((c) => c.address).sort(), ["192.168.1.2", "192.168.1.3"], "family: 4 (numeric) counts as IPv4 too");
  assert.equal(primary, "192.168.1.2");
});

test("selectLanAddresses: hard exclusions — link-local and the Clash Fake-IP TUN range are gone", () => {
  const read = ifaces({
    "Ethernet": [v4("192.168.1.2")],
    "本地连接* 1": [v4("169.254.33.77")],
    "clash": [v4("198.18.0.1")],
    "Meta": [v4("198.19.100.1")],
  });
  const { primary, candidates } = selectLanAddresses({ networkInterfacesFn: read });
  assert.deepEqual(candidates.map((c) => c.address), ["192.168.1.2"], "169.254/16 与 198.18/15 全部排除");
  assert.equal(primary, "192.168.1.2");
});

test("selectLanAddresses: subnet preference 192.168/16 > 10/8 > 172.16/12 > other > 100.64/10", () => {
  const read = ifaces({
    "A": [v4("100.101.1.2")], // Tailscale：降权备选
    "B": [v4("9.9.9.9")],     // 其他公网段
    "C": [v4("172.20.1.2")],
    "D": [v4("10.1.2.3")],
    "E": [v4("192.168.50.7")],
    "F": [v4("100.64.0.1")],  // CGNAT 上沿
  });
  const { primary, candidates } = selectLanAddresses({ networkInterfacesFn: read });
  assert.deepEqual(candidates.map((c) => c.address), [
    "192.168.50.7", "10.1.2.3", "172.20.1.2", "9.9.9.9", "100.101.1.2", "100.64.0.1",
  ]);
  assert.equal(primary, "192.168.50.7");
});

test("selectLanAddresses: physical beats virtual/tunnel on the same subnet rank; names classify", () => {
  const read = ifaces({
    "vEthernet (WSL)": [v4("192.168.1.1")], // 名字里也有 ethernet：必须先判虚拟
    "Tailscale": [v4("100.101.1.2")],
    "Wi-Fi": [v4("192.168.1.2")],
    "以太网": [v4("192.168.1.3")],
    "Bluetooth 个人区域网": [v4("192.168.1.4")],
    "en0": [v4("192.168.1.5")],
  });
  const { candidates } = selectLanAddresses({ networkInterfacesFn: read });
  const kindOf = Object.fromEntries(candidates.map((c) => [c.address, c.kind]));
  assert.equal(kindOf["192.168.1.1"], "virtual", "vEthernet (WSL) 是虚拟网卡");
  assert.equal(kindOf["192.168.1.4"], "virtual", "Bluetooth 是虚拟网卡");
  assert.equal(kindOf["192.168.1.2"], "physical");
  assert.equal(kindOf["192.168.1.3"], "physical");
  assert.equal(kindOf["192.168.1.5"], "physical");
  assert.equal(kindOf["100.101.1.2"], "tunnel");
  assert.equal(candidates[0].address, "192.168.1.2", "the first physical Wi-Fi address leads");
});

test("selectLanAddresses: WSL/Hyper-V style gateway tails (.56.1 / .137.1) are down-weighted", () => {
  const read = ifaces({
    "Ethernet 2": [v4("192.168.137.1")], // 同网段、网关尾组：降权
    "Wi-Fi": [v4("192.168.1.9")],
  });
  const { primary, candidates } = selectLanAddresses({ networkInterfacesFn: read });
  assert.deepEqual(candidates.map((c) => c.address), ["192.168.1.9", "192.168.137.1"]);
  assert.equal(primary, "192.168.1.9");
});

test("selectLanAddresses: preferredHost pins the primary only when it is really on an interface", () => {
  const read = ifaces({ "Wi-Fi": [v4("192.168.1.2")], "Ethernet": [v4("10.0.0.5")] });
  assert.equal(selectLanAddresses({ networkInterfacesFn: read, preferredHost: "10.0.0.5" }).primary, "10.0.0.5");
  assert.equal(selectLanAddresses({ networkInterfacesFn: read, preferredHost: "10.0.0.6" }).primary, "192.168.1.2", "an address that is not on any interface is ignored");
  assert.equal(selectLanAddresses({ networkInterfacesFn: read, preferredHost: "127.0.0.1" }).primary, "192.168.1.2", "loopback is never a LAN primary");
  assert.equal(selectLanAddresses({ networkInterfacesFn: read, preferredHost: undefined }).primary, "192.168.1.2");
});

test("selectLanAddresses: broken/odd injected reads answer honestly empty (primary null), never a guess", () => {
  for (const read of [
    () => { throw new Error("syscall failed"); },
    () => null,
    () => 42,
    () => ({ "Wi-Fi": null, "Ethernet": "nope", "A": [{ family: "IPv4", internal: false }] }),
    ifaces({}),
  ]) {
    const out = selectLanAddresses({ networkInterfacesFn: read });
    assert.deepEqual(out, { primary: null, candidates: [] }, String(read));
  }
  // 不注入读数 = 读真实网卡表：至少不抛（机器上有没有局域网地址都合法）。
  const live = selectLanAddresses();
  assert.equal(Array.isArray(live.candidates), true);
  for (const candidate of live.candidates) {
    assert.equal(isValidLanIpv4(candidate.address), true, "every live candidate is a valid LAN IPv4");
  }
});

test("selectLanAddresses: deterministic ordering for equal scores (iface name, then address)", () => {
  const read = ifaces({
    "bbb": [v4("9.9.9.2")],
    "aaa": [v4("9.9.9.3")],
    "aaa": undefined,
  });
  // 同名键后写覆盖前写（对象字面量语义）；两个不同名同分数的键按名字排序。
  const read2 = ifaces({ "bbb": [v4("9.9.9.2")], "aaa": [v4("9.9.9.3")] });
  const { candidates, primary } = selectLanAddresses({ networkInterfacesFn: read2 });
  assert.deepEqual(candidates.map((c) => `${c.iface}/${c.address}`), ["aaa/9.9.9.3", "bbb/9.9.9.2"]);
  assert.equal(primary, "9.9.9.3");
  assert.equal(selectLanAddresses({ networkInterfacesFn: read }).primary, "9.9.9.2");
});

test("listLocalLanIpv4Set: the same hard exclusions, no scoring — the Host whitelist's per-request set", () => {
  const read = ifaces({
    "Wi-Fi": [v4("192.168.50.23")],
    "Tailscale": [v4("100.101.1.2")],
    "本地连接* 1": [v4("169.254.33.77")],
    "clash": [v4("198.18.0.1")],
    "lo": [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
  });
  const set = listLocalLanIpv4Set(read);
  assert.equal(set instanceof Set, true);
  assert.deepEqual([...set].sort(), ["100.101.1.2", "192.168.50.23"]);
  assert.deepEqual([...listLocalLanIpv4Set(() => { throw new Error("no syscalls today"); })], [], "a broken read is an empty set, never a throw");
  // 不注入读数 = 读真实网卡表：只要求是 Set 且不抛（真实机器上有没有局域网地址都合法）。
  const live = listLocalLanIpv4Set();
  assert.equal(live instanceof Set, true);
  for (const address of live) assert.equal(isValidLanIpv4(address), true, "every live address is a valid LAN IPv4");
});

test("selectLanAddresses: a PHYSICAL nic always beats virtual/tunnel regardless of subnet preference (kind is the primary key)", () => {
  // 公司 10.x 物理 Wi-Fi 必须赢过 192.168 的虚拟网卡（旧权重会倒挂）。
  const corporate = ifaces({
    "vEthernet (WSL)": [v4("192.168.56.1")],
    "Wi-Fi": [v4("10.21.7.44")],
    "Tailscale": [v4("100.101.5.3")],
  });
  const { primary, candidates } = selectLanAddresses({ networkInterfacesFn: corporate });
  assert.equal(primary, "10.21.7.44", "the physical 10.x Wi-Fi is the primary");
  assert.deepEqual(candidates.map((c) => `${c.address}/${c.kind}`), [
    "10.21.7.44/physical", "192.168.56.1/virtual", "100.101.5.3/tunnel",
  ], "physical < virtual < tunnel in the ordering");
  // 同类别内网段偏好仍然有效。
  const bothPhysical = ifaces({ "Wi-Fi": [v4("10.0.0.5")], "Ethernet 2": [v4("192.168.1.2")] });
  assert.equal(selectLanAddresses({ networkInterfacesFn: bothPhysical }).primary, "192.168.1.2");
  // 虚拟网卡里的 192.168.56.1 网关尾组在同类别内仍再降权。
  const twoVirtual = ifaces({ "vEthernet (WSL)": [v4("192.168.56.1")], "Docker": [v4("192.168.9.1")] });
  assert.equal(selectLanAddresses({ networkInterfacesFn: twoVirtual }).primary, "192.168.9.1");
});
