// src/owner-dashboard/v2/views.js
//
// Draws the v2 view models (model.js) into the page. This is the only module with
// DOM code besides app.js.
//
// TEXT SAFETY: nodes are built with createElement + textContent / createTextNode
// and listeners are attached with addEventListener. Nothing here parses markup,
// and nothing here reaches into worker text: whatever the server sent is shown
// as plain text, verbatim.
//
// Re-drawing: each region (top bar, page body) remembers a signature of what it
// drew (view model + language + UI state). When a poll brings nothing new the
// DOM is left alone, so a text selection, a scroll position or a focused button
// survives. When it does change, the focused button is found again by its
// data-fk key and focused again.

import { PAGES, TASK_TYPES, TRACK_STAGES } from "./model.js";
import { pickedLanesOf } from "./workers.js";
import { BRANDS, WINDOW_ICONS } from "./brands.js";
import { formatAgo, formatClock, formatDuration, formatDurationClock, formatMonthDay, formatTps, formatWhen, failureWords, t, tn } from "./i18n.js";

// ===== DOM helpers =====

/**
 * Build one element. props: class, text, on ({event: handler}); null / undefined /
 * false props are skipped; everything else is set as an attribute.
 */
export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "class") node.className = value;
    else if (name === "text") node.textContent = value;
    else if (name === "on") {
      for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    } else node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * A status square: an 8px block colored by `tone` (run | warn | bad | ok | idle | unknown), with the
 * state named in words as its accessible label — meaning never rests on color alone.
 */
// The squares' classes are a constant table, so the literal-class guard sees every name the views write.
export const SYM_CLASS = Object.freeze({ run: "sym-run", warn: "sym-warn", bad: "sym-bad", ok: "sym-ok", idle: "sym-idle", unknown: "sym-unknown" });
export const symbol = (tone, label) => h("span", { class: tone === null ? "sym" : `sym ${SYM_CLASS[tone] ?? "sym-unknown"}`, role: "img", "aria-label": label ?? "" });
/**
 * The same square when the words beside it already say what it means (a marker, a flag, a card's
 * line, a section count): silent to the screen reader, which would otherwise read the same words twice.
 */
export const silentSquare = (tone) => h("span", { class: tone === null ? "sym" : `sym ${SYM_CLASS[tone] ?? "sym-unknown"}`, "aria-hidden": "true" });
export const chevron = (open) => h("span", { class: open ? "chev chev-open" : "chev", "aria-hidden": "true" });

/** Add one class name to a node (the fake DOMs of the tests have plain className strings, as do real nodes). */
function addClass(node, name) {
  const classes = new Set(String(node.className ?? "").split(/\s+/).filter(Boolean));
  classes.add(name);
  node.className = [...classes].join(" ");
}

/**
 * The 300 ms "content appeared" fade: applied once, to the children a region drew when it stopped showing
 * its first-load skeleton. A quiet poll does not call it (mount leaves the DOM alone).
 */
export function addContentIn(root) {
  for (const child of root.children ?? []) {
    if (child !== null && typeof child === "object" && child.nodeType === 1) addClass(child, "content-in");
  }
}

// ===== brand marks, window icons, lane names =====

const SVG_NS = "http://www.w3.org/2000/svg";

/** One path of an SVG mark: a stroke number draws a line of that width, otherwise the shape is filled. */
function svgPathNode(def) {
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", def.d);
  if (def.stroke !== undefined) {
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", String(def.stroke));
  } else {
    path.setAttribute("fill", "currentColor");
  }
  if (def.transform !== undefined) path.setAttribute("transform", def.transform);
  return path;
}

/** A brand's logo: an svg 1em high, one currentColor, silent to the screen reader (the name is read as text). */
export function brandMarkNode(brand) {
  const def = BRANDS[brand];
  if (def === undefined) return null;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("viewBox", def.viewBox);
  svg.setAttribute("aria-hidden", "true");
  for (const path of def.paths) svg.append(svgPathNode(path));
  return svg;
}

/** A quota-window icon (WINDOW_ICONS): role img, its words carried in <title> and aria-label. */
export function windowIconNode(kind, label) {
  const def = WINDOW_ICONS[kind];
  if (def === undefined) return null;
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ico");
  svg.setAttribute("viewBox", def.viewBox);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  const title = document.createElementNS(SVG_NS, "title");
  title.textContent = label;
  svg.append(title);
  for (const path of def.paths) svg.append(svgPathNode(path));
  return svg;
}

/** The brand key a lane runs on (the quota answer's laneBrands), or null when it has none. */
const brandOfLane = (lane, brands) => (typeof lane === "string" && brands !== null && typeof brands === "object" && typeof brands[lane] === "string" ? brands[lane] : null);

/**
 * THE lane-name node, everywhere a lane id is written on the page: the brand's logo (when the quota
 * answer names one for it) plus the id itself. Upper case and bold by CSS (.lane-name) — the text
 * node keeps the wire id's own characters, so copying, search and screen readers read it verbatim.
 */
export function laneNameNode(lane, brands = {}, extraClass = "") {
  return h("span", { class: extraClass === "" ? "lane-name" : `lane-name ${extraClass}`, title: lane ?? "" }, brandMarkNode(brandOfLane(lane, brands)), lane ?? "");
}

const signatures = new WeakMap();

/**
 * Forget a region's last signature. The caller replaced the region's children outside mount() (the
 * Activity tab has its own stable frame); the next mount() must redraw instead of trusting the old value.
 */
export function invalidateRegion(root) {
  signatures.delete(root);
}

function focusedKey(root) {
  const active = document.activeElement;
  if (active === null || active === undefined || !root.contains(active)) return null;
  return active.getAttribute("data-fk");
}

/**
 * Put the focus back on the node that had it (by its data-fk key). A redraw may take that node away (a menu item whose
 * value is gone from the list): the focus then goes to the nearest thing that is still there — a menu item to its
 * menu's trigger button, the running cards' head (gone with the last card) to the head above it — instead of being
 * dropped on the page.
 */
function restoreFocus(root, key) {
  if (key === null) return;
  const nodes = [...root.querySelectorAll("[data-fk]")];
  const found = nodes.find((node) => node.getAttribute("data-fk") === key);
  if (found !== undefined) {
    found.focus({ preventScroll: true });
    return;
  }
  const item = /^ddi:([^:]+):/.exec(key);
  const near = item !== null ? `dd:${item[1]}` : key === "fold:sec:run" ? "fold:sec:quota" : null;
  nodes.find((node) => near !== null && node.getAttribute("data-fk") === near)?.focus({ preventScroll: true });
}

/**
 * The id of the reference text (the code element carrying data-ref) the Owner has selected
 * inside `root` — what the Copy ref fallback leaves selected — else null.
 */
function selectedRefId(root) {
  const selection = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
  if (selection === null || selection === undefined || selection.rangeCount === 0 || selection.isCollapsed) return null;
  if (!root.contains(selection.anchorNode)) return null;
  for (let node = selection.anchorNode; node !== null && node !== undefined && node !== root; node = node.parentNode) {
    const id = typeof node.getAttribute === "function" ? node.getAttribute("data-ref") : null;
    if (id !== null) return id;
  }
  return null;
}

/**
 * Replace the region's content unless it already shows exactly this. Returns true
 * when it redrew. `build` may return nested arrays and empty slots (null / false):
 * they are flattened away here, so the DOM only ever receives real nodes. A redraw keeps
 * the focused button (by its data-fk key) and a selected reference text (by its data-ref id).
 */
export function mount(root, signature, build) {
  if (signatures.get(root) === signature) return false;
  const key = focusedKey(root);
  const selectedRef = selectedRefId(root);
  root.replaceChildren(...build().flat(Infinity).filter((node) => node !== null && node !== undefined && node !== false));
  signatures.set(root, signature);
  restoreFocus(root, key);
  if (selectedRef !== null) selectRefText(root, selectedRef);
  return true;
}

// ===== top bar (thin — brand, freshness, the ⋯ menu) =====

/**
 * The freshness words of the thin bar: Live while fresh, Auto-refresh while nothing is loaded.
 * Stale splits in two (batch 245): "Offline · last …" only while a request is failing — the server really
 * is unreachable; "Not updating since …" when the server answered but its data lags (the time is when the
 * data STARTED being old, not when it was made). A slow refresh is not a disconnect, so the page must not
 * send the Owner after a restart that cannot help.
 */
function freshnessLabel(freshness, lang) {
  if (freshness.kind === "polling") return t(lang, "top.live");
  if (freshness.kind === "loading") return t(lang, "top.polling");
  if (freshness.kind === "stale") {
    const lagging = freshness.cause === "lagging";
    if (freshness.sinceMs === null) return t(lang, lagging ? "top.lagNoTime" : "top.offNoTime");
    return t(lang, lagging ? "top.lag" : "top.off", { time: formatWhen(freshness.sinceMs) });
  }
  return "";
}

function langButton(code, label, lang, actions) {
  return h("button", {
    type: "button",
    class: "menu-item lang-btn",
    "aria-pressed": lang === code ? "true" : "false",
    "data-fk": `lang:${code}`,
    on: { click: () => actions.setLang(code) },
    text: label,
  });
}

/** The theme switch: its words say what the click does (switch to light while dark, and back). */
function themeButton(theme, lang, actions) {
  return h("button", {
    type: "button",
    class: "menu-item theme-btn",
    "data-fk": "theme",
    on: { click: () => actions.setTheme(theme === "dark" ? "light" : "dark") },
    text: t(lang, theme === "dark" ? "theme.toLight" : "theme.toDark"),
  });
}

/** 访问与扫码批：顶栏一键入口的 14×14 几何码形（currentColor、静默）：三个定位角 + 右下数据点。 */
const QR_GLYPH_PATH = "M1 1h4v4H1z M9 1h4v4H9z M1 9h4v4H1z M9 9h2v2H9z M12 9h1v1h-1z M9 12h1v1H9z M11 11h2v2h-2z";

function qrGlyphNode() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "qr-glyph");
  svg.setAttribute("viewBox", "0 0 14 14");
  svg.setAttribute("aria-hidden", "true");
  svg.append(svgPathNode({ d: QR_GLYPH_PATH }));
  return svg;
}

/**
 * 顶栏的一键"连接"按钮（局域网事实可用时才画）：码形 + 短词。窄屏上词走 .sr-only
 * 隐藏（styles.css 的 560px 查询），可访问名始终由 aria-label 说出，两个宽度下一致。
 */
function accessButtonNode(lang, actions) {
  return h("button", {
    type: "button",
    class: "top-access-btn",
    "aria-label": t(lang, "top.access"),
    "data-fk": "qr-top",
    on: { click: () => actions.openQrModal() },
  },
    qrGlyphNode(),
    h("span", { class: "top-access-label", text: t(lang, "top.access") }),
  );
}

function topbarNodes(vm, lang, actions, theme, menuOpen, extra) {
  const menu = menuOpen === true
    ? h(
      "div",
      { class: "menu" },
      h("span", { class: "menu-lab", text: t(lang, "lang.label") }),
      langButton("en", "EN", lang, actions),
      langButton("zh", "中", lang, actions),
      h("span", { class: "menu-lab", text: t(lang, "menu.theme") }),
      themeButton(theme, lang, actions),
    )
    : null;
  return [
    h(
      "div",
      { class: "top" },
      h("span", { class: "brand" }, h("span", { text: "Agent Union" }), h("small", { class: "brand-sub", text: t(lang, "top.brandSub") })),
      h("span", { class: `fresh fresh-${vm.freshness.kind}`, role: "status", text: freshnessLabel(vm.freshness, lang) }),
      // 一键入口就在 ⋯ 前（局域网事实可用时）；不再在 ⋯ 菜单里重复放一项，入口唯一。
      extra?.lanAvailable === true ? accessButtonNode(lang, actions) : null,
      h("button", {
        type: "button",
        class: "icon-btn menu-btn",
        "aria-label": t(lang, "top.menu"),
        "aria-expanded": menuOpen === true ? "true" : "false",
        "data-fk": "menu",
        on: { click: () => actions.toggleMenu(!(menuOpen === true)) },
        text: "⋯",
      }),
    ),
    menu,
  ];
}

/**
 * Draw the thin top bar. `theme` and `menuOpen` take part in the signature, so a switch or the
 * ⋯ toggling redraws. The language and theme switches live in the menu. `extra` (第 2 批) is
 * optional: { lanAvailable } adds the "手机扫码" menu item — omitting it keeps the exact old
 * behaviour for every existing caller.
 */
export function renderTopbar(root, vm, lang, actions, theme = "dark", menuOpen = false, extra = null) {
  return mount(root, JSON.stringify([vm, lang, theme, menuOpen === true, extra?.lanAvailable === true]), () => topbarNodes(vm, lang, actions, theme, menuOpen, extra));
}

// ===== LAN 批（第 2 批）：口令解锁页与手机扫码弹窗 =====
//
// 两个覆盖层都由 app.js 建好宿主元素（document.body 末尾）后调这里的绘制函数：
//   - renderLockScreen(root, lang, auth, actions)：auth.locked !== true 时清空宿主；
//     锁定时画居中口令卡片。auth = { locked, submitting, error, value }，value 是已
//     输入的口令（不在签名里——重建后原样写回输入框，打字不丢）。
//   - renderQrModal(root, lang, qr, actions, qrTools)：qr.open !== true 时清空宿主；
//     打开时在原生 <dialog>（app.js 常驻 body 的宿主）里画 .qr-shell：标题与开合
//     徽章、白底黑码 SVG、多网卡切换（网卡名 · 地址）、本机/局域网地址与口令各带
//     一键复制、--local-only 的说明卡。qrTools 是 app.js 动态加载的 "./qr.js"
//     （encodeQrMatrix + qrToSvgPath）——asset 文件不能静态 import shared 层，由
//     app.js 装载后把 helpers 传进来；为 null 时弹窗只少 SVG 码（Node 假环境的
//     自然降级）。
// 两者只用 createElement / createElementNS + textContent（与全文件同一纪律）：零标记
// 解析、零内联样式、零脚本动效。

const findByFk = (root, key) => (typeof root.querySelectorAll === "function"
  ? [...root.querySelectorAll("[data-fk]")].find((node) => node.getAttribute("data-fk") === key) ?? null
  : null);

/** 口令锁定态的错误词（闭集；null/未知给空）。 */
function lockErrorWord(lang, error) {
  const key = {
    passcode: "lock.error.passcode",
    rateLimited: "lock.error.rateLimited",
    network: "lock.error.network",
    server: "lock.error.server",
    ticketExpired: "lock.error.ticketExpired",
  };
  return error !== null && error !== undefined && Object.hasOwn(key, error) ? t(lang, key[error]) : "";
}

function lockScreenNodes(lang, actions) {
  return [h("div", { class: "lock-wrap", "aria-hidden": "false" },
    h("div", { class: "lock-card" },
      h("h2", { class: "lock-title", text: t(lang, "lock.title") }),
      h("p", { class: "lock-note", text: t(lang, "lock.note") }),
      h("input", {
        class: "lock-input",
        type: "text",
        autocomplete: "one-time-code",
        spellcheck: "false",
        "aria-label": t(lang, "lock.title"),
        placeholder: t(lang, "lock.placeholder"),
        "data-fk": "lock-input",
        on: {
          input: (event) => actions.lockInput(event.target.value),
          keydown: (event) => {
            if (event.key === "Enter") actions.lockSubmit();
          },
        },
      }),
      h("button", {
        type: "button",
        class: "lock-btn",
        "data-fk": "lock-btn",
        on: { click: () => actions.lockSubmit() },
        text: t(lang, "lock.submit"),
      }),
      h("p", { class: "lock-error", "data-fk": "lock-error", role: "alert" }),
    ),
  )];
}

/** 局域网口令锁：锁定时画卡片（输入的口令跨重绘保留），没锁定时清空宿主。 */
export function renderLockScreen(root, lang, auth, actions) {
  const locked = auth !== null && typeof auth === "object" && auth.locked === true;
  const signature = JSON.stringify(["lock", lang, locked, locked ? auth.submitting === true : false, locked ? auth.error ?? null : null]);
  const redrawn = mount(root, signature, () => (locked ? lockScreenNodes(lang, actions) : []));
  if (!locked) return;
  const input = findByFk(root, "lock-input");
  const button = findByFk(root, "lock-btn");
  const error = findByFk(root, "lock-error");
  const value = typeof auth.value === "string" ? auth.value : "";
  if (input !== null && input.value !== value) input.value = value;
  if (button !== null) {
    button.textContent = auth.submitting === true ? t(lang, "lock.submitting") : t(lang, "lock.submit");
    button.disabled = auth.submitting === true;
  }
  if (error !== null) error.textContent = lockErrorWord(lang, auth.error);
  if (redrawn && input !== null && auth.submitting !== true) input.focus?.();
}

/** 扫码地址（选中网卡 + 一次性票据；票据缺失时是不带 #code 的明文地址）。 */
const qrScanUrl = (qr) => {
  const data = qr?.data;
  if (data === null || typeof data !== "object" || typeof qr.selectedIp !== "string") return null;
  const port = typeof data.port === "number" ? data.port : null;
  if (port === null) return null;
  const ticket = typeof data.ticket === "string" && data.ticket.length > 0 ? data.ticket : null;
  return `http://${qr.selectedIp}:${port}/v2/${ticket === null ? "" : `#code=${ticket}`}`;
};

// 访问与扫码批：弹窗里的两张地址都不带票据，码里才有 #code=。主机段全部来自
// /api/lan 的答案（数据，不是代码里的外部地址），模板头保持 `http://${` 的写法
// （G4 的纯文本扫描把这一段剥掉后再查外部地址）。
const httpUrl = (host, port) => (typeof port === "number" ? `http://${host}:${port}/v2/` : null);

function qrSvgNode(qrTools, qr, lang) {
  const url = qrScanUrl(qr);
  if (url === null || qrTools === null || typeof qrTools !== "object") return null;
  let matrix;
  let svg;
  try {
    matrix = qrTools.encodeQrMatrix(url);
    svg = qrTools.qrToSvgPath(matrix);
  } catch {
    return null; // 编不出来（超容量等）：文字与口令照常展示
  }
  const node = document.createElementNS(SVG_NS, "svg");
  node.setAttribute("class", "qr-svg");
  node.setAttribute("viewBox", `0 0 ${svg.viewBoxSize} ${svg.viewBoxSize}`);
  node.setAttribute("role", "img");
  node.setAttribute("aria-label", t(lang, "qr.title"));
  // 显式白底黑码：不随明暗主题走，任何屏幕上都保持绝对对比可扫。
  const back = document.createElementNS(SVG_NS, "rect");
  back.setAttribute("width", String(svg.viewBoxSize));
  back.setAttribute("height", String(svg.viewBoxSize));
  back.setAttribute("fill", "#ffffff");
  const front = document.createElementNS(SVG_NS, "path");
  front.setAttribute("d", svg.pathData);
  front.setAttribute("fill", "#000000");
  node.append(back, front);
  return node;
}

/** --local-only 的开启指引命令（命令是数据不是界面词，不进双语表）。 */
const RESTART_CMD = "wao dashboard restart";

/** 这次复制反馈属于哪个按钮（field 对得上才算；copy 为 null/缺字段时没有反馈）。 */
const qrCopyStateOf = (qr, field) => (qr?.copy !== null && qr?.copy !== undefined && typeof qr?.copy === "object" && qr.copy.field === field ? qr.copy : null);

/** 一键复制按钮：图标 + 短词（复制/复制免密链接/已复制/复制失败），aria-label 说出复制的是哪一项。 */
function qrCopyButton(field, text, lang, actions, qr, idleKey = "qr.copy") {
  const copy = qrCopyStateOf(qr, field);
  const copied = copy?.result === "ok";
  return h("button", {
    type: "button",
    class: copied ? "btn qr-copy copied" : "btn qr-copy",
    "aria-label": t(lang, `qr.copy.${field}`),
    "data-fk": `qr-copy:${field}`,
    on: { click: () => actions.qrCopy(field, text) },
  },
    h("span", { class: "copy-ico", "aria-hidden": "true" }),
    h("span", { class: "qr-copy-word", text: copied ? t(lang, "qr.copied") : copy?.result === "fail" ? t(lang, "qr.copyFail") : t(lang, idleKey) }),
  );
}

/** 复制结果的播报词（sr-only 的 status 区）：同一结果连续播报时补一个不换行空格，播报器才肯再读。 */
function qrLiveWord(qr, lang) {
  const copy = qr?.copy;
  if (copy === null || copy === undefined || typeof copy !== "object") return "";
  const base = copy.result === "ok" ? t(lang, "qr.copied") : copy.result === "fail" ? t(lang, "qr.copyFail") : "";
  if (base === "") return "";
  return base + (copy.seq % 2 === 1 ? "" : "\u00A0");
}

/** 网卡类别归一到闭集（physical=内网 / tunnel=外网 / virtual=虚拟）；展示顺序：内网 → 外网 → 虚拟。 */
const NET_KIND_ORDER = Object.freeze({ physical: 0, tunnel: 1, virtual: 2 });
const netKindOf = (kind) => (kind === "physical" || kind === "tunnel" ? kind : "virtual");

function qrShellNodes(lang, qr, actions, qrTools) {
  const data = qr.data;
  const hasFacts = data !== null && data !== undefined && typeof data === "object";
  const enabled = hasFacts && data.enabled === true;
  const port = hasFacts && typeof data.port === "number" ? data.port : null;
  const localUrl = port !== null
    ? httpUrl("127.0.0.1", port)
    : typeof qr.localUrl === "string" && qr.localUrl !== "" ? qr.localUrl : null;
  const lanUrl = enabled && typeof qr.selectedIp === "string" ? httpUrl(qr.selectedIp, port) : null;
  const lanQuickUrl = enabled ? qrScanUrl(qr) : null;
  const hasQuickTicket = lanQuickUrl !== null && lanQuickUrl.includes("#code=");
  const passcode = hasFacts && typeof data.passcode === "string" ? data.passcode : "";
  // 候选网卡：线上形状是 {address, iface, kind,...}；按 内网 → 外网 → 虚拟 排序，常用在前、虚拟在后。
  const candidates = hasFacts && Array.isArray(data.candidates)
    ? data.candidates
      .filter((entry) => entry !== null && typeof entry === "object" && typeof entry.address === "string")
      .map((entry, idx) => ({ ...entry, kind: netKindOf(entry.kind), _idx: idx }))
      .sort((a, b) => (NET_KIND_ORDER[a.kind] - NET_KIND_ORDER[b.kind]) || (a._idx - b._idx))
    : [];
  const selectedEntry = candidates.find((entry) => entry.address === qr.selectedIp) ?? candidates[0] ?? null;
  const selectedKind = enabled && selectedEntry !== null ? selectedEntry.kind : null;
  const badgeKey = !enabled
    ? "qr.badge.local"
    : selectedKind === "physical"
      ? "qr.badge.physical"
      : selectedKind === "tunnel"
        ? "qr.badge.tunnel"
        : selectedKind === "virtual"
          ? "qr.badge.virtual"
          : "qr.badge.none";
  const badgeClass = enabled && selectedKind !== null ? "qr-badge badge-lan" : "qr-badge badge-local";
  const nicLabel = (entry) => (typeof entry.iface === "string" && entry.iface !== "" ? `${entry.iface} · ${entry.address}` : entry.address);
  const netMenuOpen = qr.netMenu === true && candidates.length > 1;
  const svg = enabled && qr.busy !== true ? qrSvgNode(qrTools, qr, lang) : null;
  // 码框：白底黑码 SVG 占满；忙/无地址时同一格框里放一句话，高度绝不跳。
  const frameBody = svg !== null
    ? [svg]
    : [h("p", { class: "qr-none", text: qr.busy === true
      ? (hasFacts ? t(lang, "qr.refreshing") : t(lang, "qr.loading"))
      : qr.error === true && !hasFacts
        ? t(lang, "qr.unavailable")
        : t(lang, "qr.none") })];
  const netDropdown = candidates.length > 1 && selectedEntry !== null
    ? h("div", { class: "qr-net-row" },
      h("span", { class: "qr-lab qr-net-lab", text: t(lang, "qr.nets") }),
      h("div", { class: "qr-net-dd" },
        h("button", {
          type: "button",
          class: "qr-net-trigger",
          "aria-haspopup": "listbox",
          "aria-expanded": netMenuOpen ? "true" : "false",
          "data-fk": "qr-net-trigger",
          on: { click: () => actions.qrToggleNetMenu(!netMenuOpen) },
        },
          h("span", { class: "qr-net-tag", text: t(lang, `qr.kind.${selectedEntry.kind}`) }),
          h("span", { class: "qr-net-text", text: nicLabel(selectedEntry) }),
          h("span", { class: "qr-net-caret", "aria-hidden": "true", text: "▾" }),
        ),
        netMenuOpen
          ? h("div", { class: "qr-net-menu", role: "listbox", "aria-label": t(lang, "qr.nets") },
            candidates.map((entry) => h("button", {
              type: "button",
              role: "option",
              class: "qr-net-opt",
              "aria-selected": entry.address === qr.selectedIp ? "true" : "false",
              "data-fk": `qr-net:${entry.address}`,
              on: { click: () => actions.qrPickIp(entry.address) },
            },
              h("span", { class: "qr-net-opt-top" },
                h("span", { class: "qr-net-tag", text: t(lang, `qr.kind.${entry.kind}`) }),
                h("span", { class: "qr-net-opt-name", text: nicLabel(entry) }),
              ),
              h("span", { class: "qr-net-opt-note", text: t(lang, `qr.kindNote.${entry.kind}`) }),
            )),
          )
          : null,
      ),
    )
    : null;
  const lanCard = h("div", { class: "qr-card" },
    h("div", { class: "qr-card-head" },
      h("span", { class: "qr-lab", text: t(lang, "qr.address") }),
      lanUrl !== null ? qrCopyButton("lan", lanQuickUrl ?? lanUrl, lang, actions, qr, hasQuickTicket ? "qr.copyQuick" : "qr.copy") : null,
    ),
    h("code", { class: "qr-url", "data-fk": "qr-val:lan", "data-ref": "qr-val:lan", text: lanUrl ?? "—" }),
    hasQuickTicket ? h("p", { class: "qr-hint", text: t(lang, "qr.lanQuickHint") }) : null,
    netDropdown,
    selectedKind === "virtual" ? h("p", { class: "qr-hint qr-hint-warn", text: t(lang, "qr.kindNote.virtual") }) : null,
  );
  const passcodeCard = h("div", { class: "qr-card qr-pass-card" },
    h("div", { class: "qr-pass-meta" },
      h("div", { class: "qr-pass-row" },
        h("span", { class: "qr-lab", text: t(lang, "qr.passcode") }),
        h("code", { class: "qr-passcode", "data-fk": "qr-val:passcode", "data-ref": "qr-val:passcode", text: passcode === "" ? "—" : passcode }),
      ),
      h("p", { class: "qr-hint", text: t(lang, "qr.passHint") }),
    ),
    passcode !== "" ? qrCopyButton("passcode", passcode, lang, actions, qr) : null,
  );
  return [h("div", { class: "qr-shell" },
    h("div", { class: "qr-head" },
      h("h1", { class: "qr-title", id: "qr-title", text: t(lang, "qr.title") }),
      h("span", { class: badgeClass, "data-fk": "qr-badge", text: t(lang, badgeKey) }),
      h("button", {
        type: "button",
        class: "qr-x icon-btn",
        "aria-label": t(lang, "qr.close"),
        "data-fk": "qr-close",
        on: { click: () => actions.qrClose() },
        text: "×",
      }),
    ),
    h("div", { class: "qr-body" },
      // 左列：码（LAN 开着）或 --local-only 的说明卡；右列永远有本机地址。
      h("div", { class: "qr-visual" }, enabled
        ? [
          h("div", { class: "qr-frame" }, frameBody),
          h("p", { class: "qr-scan", text: t(lang, "qr.scan") }),
          h("button", {
            type: "button",
            class: "btn qr-refresh",
            "data-fk": "qr-refresh",
            disabled: qr.busy === true,
            on: { click: () => actions.qrRefresh() },
            text: t(lang, "qr.refresh"),
          }),
        ]
        : h("div", { class: "qr-local-card" },
          h("p", { class: "qr-local-note", text: t(lang, "qr.localOnly") }),
          h("p", { class: "qr-local-note", text: t(lang, "qr.localOnlyHint") }),
          h("div", { class: "qr-cmd-row" },
            h("code", { class: "qr-cmd", "data-fk": "qr-val:restart", "data-ref": "qr-val:restart", text: RESTART_CMD }),
            qrCopyButton("restart", RESTART_CMD, lang, actions, qr),
          ),
        )),
      h("div", { class: "qr-details" },
        h("div", { class: "qr-card" },
          h("div", { class: "qr-card-head" },
            h("span", { class: "qr-lab", text: t(lang, "qr.local") }),
            localUrl !== null ? qrCopyButton("local", localUrl, lang, actions, qr) : null,
          ),
          h("code", { class: "qr-url", "data-fk": "qr-val:local", "data-ref": "qr-val:local", text: localUrl ?? "—" }),
        ),
        enabled ? [lanCard, passcodeCard] : null,
      ),
    ),
    h("div", { class: "qr-foot" },
      h("p", { class: "qr-trust", text: t(lang, "qr.trust") }),
      // 键帽字面量（键名和 ×、⋯ 一样是记号不是界面词，不进双语表）：Esc 关闭的安静提示。
      h("span", { class: "qr-esc", "aria-hidden": "true", text: "Esc" }),
      h("span", { class: "sr-only", role: "status", text: qrLiveWord(qr, lang) }),
    ),
  )];
}

/**
 * 访问与扫码弹窗（顶栏"连接"一键或 ⋯ 菜单打开）。`qr` 是 app.js 的弹窗状态
 * { open, busy, error, data, selectedIp, copy, localUrl }；`qrTools` 为 null 时
 * （编码器还没装上）照常画弹窗，只少 SVG 码。关闭态清空宿主。
 *
 * 宿主两种：app.js 传常驻 body 的原生 <dialog class="qr-dialog">——top layer 里跨
 * 重绘保持挂载，网卡切换、复制反馈只重画内部 .qr-shell，对话框本身不动；单元测试
 * 传普通容器，此时把 .qr-shell 包进 <dialog class="qr-dialog" open closedby="any">，
 * 测到的是同一个结构（原生 <dialog> 不手写 role/aria-modal，可访问名走
 * aria-labelledby 指到 h1#qr-title）。签名带上事实值本身（票据/口令/端口/候选含
 * 网卡名/选中地址/本机地址兜底/复制反馈）——刷新签发的新票据一定换来重绘的码。
 */
export function renderQrModal(root, lang, qr, actions, qrTools = null) {
  const open = qr !== null && typeof qr === "object" && qr.open === true;
  const hasFacts = open && qr.data !== null && typeof qr.data === "object";
  const factsKey = hasFacts
    ? `${qr.selectedIp ?? ""}|${typeof qr.data.port === "number" ? qr.data.port : ""}|${typeof qr.data.ticket === "string" ? qr.data.ticket : ""}|${typeof qr.data.passcode === "string" ? qr.data.passcode : ""}|${Array.isArray(qr.data.candidates) ? qr.data.candidates.map((entry) => `${entry?.address ?? ""}:${entry?.iface ?? ""}:${entry?.kind ?? ""}`).join(",") : ""}|${typeof qr.localUrl === "string" ? qr.localUrl : ""}`
    : "";
  const copy = qr !== null && typeof qr === "object" && qr.copy !== null && typeof qr.copy === "object" ? qr.copy : null;
  const copyKey = copy === null ? "" : `${copy.field}:${copy.result}:${copy.seq ?? 0}`;
  const signature = JSON.stringify(["qr3", lang, open, qr?.busy === true, qr?.error === true, qr?.netMenu === true, hasFacts && qr.data.enabled === true, factsKey, copyKey, qrTools !== null]);
  const isDialog = String(root?.tagName ?? root?.tag ?? "").toUpperCase() === "DIALOG";
  mount(root, signature, () => {
    if (!open) return [];
    const shell = qrShellNodes(lang, qr, actions, qrTools);
    return isDialog ? shell : [h("dialog", { class: "qr-dialog", open: "open", closedby: "any", "aria-labelledby": "qr-title" }, shell)];
  });
}

// ===== the tab bar / rail (batch 235a) =====

function tabbarNodes(page, lang, actions) {
  return [
    PAGES.map((name) => h("button", {
      type: "button",
      class: "tab",
      "aria-current": page === name ? "page" : null,
      "data-tab": name,
      "data-fk": `tab:${name}`,
      on: { click: () => actions.navigate(name) },
    }, h("em", { text: String(PAGES.indexOf(name) + 1).padStart(2, "0") }), h("span", { text: t(lang, `nav.${name}`) }))),
  ];
}

/** Draw the bottom tab bar (narrow) or the left rail (wide); the sliding block is positioned by CSS alone. */
export function renderTabbar(root, page, lang, actions) {
  return mount(root, JSON.stringify([page, lang]), () => tabbarNodes(page, lang, actions));
}

// ===== shared pieces =====

/** The page's name for screen readers, then the 12px of air under the top bar (no visible page title). */
const pageTitle = (lang, page) => [h("h1", { class: "sr-only", text: t(lang, `nav.${page}`) }), h("div", { class: "page-gap", "aria-hidden": "true" })];

// ===== the Now page =====

/**
 * The sentence a "copy for the Lead" button copies — on a waiting card and in the detail alike: one plain
 * ask, then the run reference. The words follow the language; the reference is identical in both.
 * `kind` is the attention item's kind (null: nothing waits on the run, it is a plain "look at").
 */
export function askQuote({ kind, name, ref }, lang) {
  const key = kind !== null && kind !== undefined && Object.hasOwn(QUOTE_KEYS, kind) ? QUOTE_KEYS[kind] : "need.quote.look";
  // The waiting row names a nameless item by its kind (the same fallback every card has always used).
  const who = name ?? (kind !== null && kind !== undefined ? kindLabel(kind, lang) : "");
  return `${t(lang, key, { name: who })} ${ref}`;
}

/** The sentence a waiting row stands for (the detail's Copy for the Lead copies exactly this). */
export function needQuote(item, lang) {
  return askQuote({ kind: item.kind, name: item.headline ?? kindLabel(item.kind, lang), ref: item.ref }, lang);
}

/** The words of the sentence per kind (a constant table, so the guard sees every key the views write). */
const QUOTE_KEYS = Object.freeze({
  consult_split: "need.quote.consult_split",
  verification_failed: "need.quote.verification_failed",
  verification_unavailable: "need.quote.verification_unavailable",
  verification_pending: "need.quote.verification_pending",
  delivery_ambiguous: "need.quote.delivery_ambiguous",
  awaiting_decision: "need.quote.awaiting_decision",
  worker_question: "need.quote.worker_question",
  quota_exhausted: "need.quote.quota_exhausted",
  failed: "need.quote.failed",
  silent: "need.quote.silent",
  process_only: "need.quote.process_only",
  rate_limited: "need.quote.rate_limited",
});

// ===== batch 273: one project's whole unresolved list, copied for the Lead =====

/** One title on one line: control, format (invisible) and space characters collapse to a space; null when nothing is left. */
function copyTitle(title) {
  const flat = typeof title === "string" ? title.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim() : "";
  return flat === "" ? null : flat;
}

/**
 * The text a "Copy for the Lead" button copies — the map's project rows and History's unresolved filter share
 * this ONE text: the project's whole open-failure list (the server's `openFailures`, never the page's search or
 * filters), one line per failure, every run number of a multi-round failure, then its title when there is one.
 *
 * @param {{name: string, items: Array<{runIds: string[], title: string|null}>}} quote
 */
export function openFailuresQuote({ name, items }, lang) {
  const lines = items.map(({ runIds, title }, index) => `${index + 1}. ${[runIds.join(", "), copyTitle(title)].filter(Boolean).join(" · ")}`);
  return `${tn(lang, "copy.open", items.length, { name })}\n\n${t(lang, "copy.titles")}\n${lines.join("\n")}`;
}

/**
 * The button that copies one list (`key` says which list; `copy` is the app's last copy result). A success turns the
 * icon into a check on gold; the words on screen stay. `tip`: an icon alone, its word shown on hover and focus.
 */
export function copyLeadButton(key, quote, lang, actions, copy, { tip = false } = {}) {
  if (quote.items.length === 0) return null; // the last one was just closed while this filter is still on
  const copied = copy?.key === key && copy.result === "ok";
  return h(
    "button",
    {
      type: "button",
      class: copied ? "btn copy-lead-btn copied" : "btn copy-lead-btn",
      "aria-label": copied ? t(lang, "at.copied") : t(lang, "copy.leadFor", { name: quote.name }),
      "data-fk": `copy-lead:${key}`,
      on: { click: () => actions.copyOpenFailures(key, quote) },
    },
    h("span", { class: "copy-ico", "aria-hidden": "true" }),
    h("span", tip ? { class: "copy-tip", "aria-hidden": "true", text: t(lang, "copy.tip") } : { class: "copy-word", text: t(lang, "sb.copyLead") }),
  );
}

/** The whole text of a refused copy, under its button (the app selects it) — written from the list as it is now. */
export function copyLeadFallback(key, quote, lang, copy) {
  if (copy?.key !== key || copy.result !== "fail" || quote.items.length === 0) return null;
  return h(
    "div",
    { class: "copy-fail", role: "status" },
    h("span", { text: t(lang, "copy.failed") }),
    h("code", { class: "ref copy-ref mono", "data-ref": `copy-lead:${key}`, text: openFailuresQuote(quote, lang) }),
  );
}

/**
 * A timer span: the words (with their prefix) once, the epoch in data-dial — the app's ticker keeps the text
 * current (Owner 240e: minutes only, so it re-reads once a minute). kind: run (已运行) | wait (已等) |
 * oldest (最久已等); `extra` is one more class (the card's time cell).
 */
export function dialNode(kind, sinceMs, lang, extra = "") {
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return null;
  const elapsed = Math.max(0, Date.now() - sinceMs);
  return h("span", {
    class: extra === "" ? "dur mono" : `${extra} dur mono`,
    "data-dial": String(sinceMs),
    "data-dialkind": kind,
  }, t(lang, `dial.${kind}`, { d: formatDurationClock(lang, elapsed) }));
}

/** The stage track's own word: the current stage, or how the run died (also the track's aria-label). */
function trackLabel(track, lang) {
  if (track.current !== null) return { word: t(lang, `st.now.${track.current}`), tone: track.current === "decide" ? "warn" : "" };
  if (track.dead === "failed") return { word: t(lang, "st.dead.failed"), tone: "bad" };
  if (track.dead === "stopped") return { word: t(lang, "st.dead.stopped"), tone: "" };
  // Decided / otherwise finished: name the deepest stage the facts reached.
  const reached = [...track.cells].reverse().find((cell) => cell.mark === "done");
  return { word: t(lang, `st.${reached?.id ?? "work"}`), tone: "" };
}

const MARK_CLASS = Object.freeze({ done: "sym-mark-done", current: "sym-mark-current", future: "sym-mark-future", unknown: "sym-mark-unknown", bad: "sym-mark-bad", ended: "sym-mark-ended" });

/** The words of a track cell (its aria-label names the stage and its mark). */
const TRACK_MARK_WORD = { done: "sb.mark.done", current: "sb.mark.current", future: "sb.mark.future", unknown: "sb.mark.unknown", bad: "sb.mark.bad", ended: "sb.mark.ended" };

/**
 * The five-cell stage track (spec §5): 12px squares joined by 2px lines (gold up to the stage reached), the past solid accent, the
 * current an accent outline with the soft frame, a problem solid bad, a stop solid faint, the
 * unobserved dashed. `big` shows every stage name larger (the detail); the card's own track names the
 * stages too, and its state word stands on the card's title row, not here.
 */
export function stageTrack(track, lang, big = false) {
  const stateWord = trackLabel(track, lang).word;
  const reached = track.cells.findLastIndex((cell) => ["done", "current", "bad", "ended"].includes(cell.mark));
  const cells = [];
  track.cells.forEach((cell, index) => {
    if (index > 0) cells.push(h("span", { class: `link${index <= reached ? " link-done" : ""}`, "aria-hidden": "true" }));
    const word = t(lang, `st.${cell.id}`);
    cells.push(h(
      "span",
      { class: `st st-${cell.mark}`, "data-st": cell.id },
      h("span", { class: `sym ${MARK_CLASS[cell.mark] ?? MARK_CLASS.unknown}`, role: "img", "aria-label": `${word} · ${t(lang, TRACK_MARK_WORD[cell.mark])}` }),
      h("span", { class: "st-name", text: word }),
    ));
  });
  return h("div", { class: `stages${big ? " big" : " mini"}`, "aria-label": t(lang, "track.label", { state: stateWord }) }, cells);
}

/** A review's reviewers: outlined buttons, the AI's name in caps + the verdict in plain words, each its own tone. */
const SEAT_WORD = { PASS: "seat.pass", PASS_WITH_NOTES: "seat.notes", FIX_FIRST: "seat.fix" };
const SEAT_TONE = { PASS: "seat-pass", PASS_WITH_NOTES: "seat-notes", FIX_FIRST: "seat-fix" };

/** A reviewer's verdict in plain words (PASS → 通过, …). An ended seat with no verdict did not finish — it is not "waiting" any more (an AI that failed, stopped, or ran out of answers). */
const SEAT_ENDED = new Set(["completed", "failed", "aborted", "timed_out"]);

/** The run states in which a seat's run ended badly (failed or stopped) — never a normal completion. */
const SEAT_BROKEN = new Set(["failed", "aborted", "timed_out", "stopped"]);

/** Did the seat's run end? (a runState the server sent, or the card's own ended fact). */
const seatEnded = ({ runState = null, ended = null } = {}) => ended === true || SEAT_ENDED.has(String(runState ?? ""));

/**
 * What a reviewer's RUN says about the reviewer — the one fact every seat word starts from (batch 240):
 *   "waiting"     not ended yet: no answer yet
 *   "unfinished"  ended badly, or ended with no answer at all: did not finish
 *   "answered"    ended with an answer (its verdict, if it gave one, is the caller's q1)
 * A review that declared no Q1 has no verdicts at all; an empty q1 is never a failure. The seat's run
 * facts are the only thing this classification reads.
 */
export function seatStandingOf(seat = {}) {
  if (!seatEnded(seat)) return "waiting";
  const state = String(seat.runState ?? seat.outcome ?? "");
  if (SEAT_BROKEN.has(state) || seat.replied === false) return "unfinished";
  return "answered";
}

/**
 * A reviewer's word (PASS → 通过, …): a verdict is its own word; otherwise the seat's RUN decides — a running
 * seat without an answer is "no answer yet", an ended seat that failed or gave no answer "did not finish", and
 * an ended seat that answered but has no verdict is "answered" (or "answered, no verdict" when the review
 * declared Q1). The card's chips, the detail's switch bar and its reviewer list read this one function.
 */
export function seatWordOf(q1, lang, seat = {}) {
  if (q1 !== null && q1 !== undefined && Object.hasOwn(SEAT_WORD, q1)) return t(lang, SEAT_WORD[q1]);
  const standing = seatStandingOf(seat);
  if (standing === "unfinished") return t(lang, "seat.unfinished");
  if (standing === "waiting") return t(lang, "seat.wait");
  return t(lang, seat.q1Declared === true ? "seat.answeredNoVerdict" : "seat.answered");
}

/** The reviewer chip's look: the verdict's own colour, the dashed waiting look, the failure colour for a seat that did not finish, or the neutral answered look. */
export function seatToneOf(q1, seat = {}) {
  if (q1 !== null && q1 !== undefined && Object.hasOwn(SEAT_WORD, q1)) return SEAT_TONE[q1];
  const standing = seatStandingOf(seat);
  if (standing === "unfinished") return "seat-unfinished";
  if (standing === "waiting") return "seat-wait";
  return "seat-answered";
}

/**
 * Every reviewer is a button of its own: a click opens THAT reviewer's run (the card around them still opens
 * the first one). A chip without a run to open is plain text. A chip says the state of the SEAT's run: an ended
 * seat with no answer did not finish (bad), a running one has not answered yet (dashed).
 */
export function seatsNode(chips, lang, actions, brands = {}) {
  return h("div", { class: "seats" }, chips.map((chip) => {
    const tone = `seat ${seatToneOf(chip.q1, chip)}`;
    const name = typeof chip.lane === "string" && chip.lane !== "" ? laneNameNode(chip.lane, brands) : h("span", { class: "lab lane-name", text: chip.runId ?? "" });
    const body = [name, h("span", { text: seatWordOf(chip.q1, lang, chip) })];
    if (typeof chip.runId !== "string") return h("span", { class: tone }, body);
    return h("button", { type: "button", class: tone, "data-fk": `seat:${chip.runId}`, on: { click: () => actions.openRun(chip.runId) } }, body);
  }));
}

/** One numbered section header: 01 本机车道, the count (or "shown / whole") beside the name. */
function secNode(no, name, count) {
  return h(
    "h2",
    { class: "sec" },
    h("em", { text: no }),
    h("b", { text: name }),
    count === null ? null : h("span", { class: "sec-n mono", text: String(count) }),
  );
}

/**
 * The task types that carry a type hat on a going card (Owner 240b, widened 240f): every known type — code,
 * research, test, image, plan review, delivery review. Only "untyped" shows no hat.
 */
const HAT_TYPES = new Set(TASK_TYPES.filter((type) => type !== "untyped"));

/** The status word at the right of a card's title row, in the tone the run's own status has. */
const STT_CLASS = Object.freeze({ run: "stt tone-accent", warn: "stt tone-warn", bad: "stt tone-bad", "": "stt" });
const sttNode = (word, tone) => h("span", { class: STT_CLASS[tone] ?? "stt", text: word });
const sttToneOf = (tone) => (tone === "run" || tone === "warn" || tone === "bad" ? tone : "");

/**
 * A running card's status word. Batch 240f (sol's must-fix 1–3): the words come from the ONE fact derivation
 * (entry.facts.status) — the representative member's own state, or the shown review's head count. Nothing here
 * derives a member of its own.
 */
function entryStatus(entry, lang) {
  const face = faceOf(entry);
  const tone = sttToneOf(face.tone);
  const facts = entry.facts ?? null;
  if (facts !== null) {
    const status = facts.status;
    if (status.kind === "reviewing") return { word: t(lang, "wk.status.reviewing"), tone };
    if (status.kind === "seats") {
      const review = facts.review;
      return { word: t(lang, "ov.seats", { in: review === null ? 0 : review.seatsIn, total: review === null ? 0 : review.seatsTotal }), tone };
    }
    if (status.kind === "stage") return { word: t(lang, `st.now.${status.stage}`), tone };
    if (status.kind === "quiet") return { word: t(lang, "say.quiet", { d: formatDurationClock(lang, status.quietMs) }), tone };
    if (status.kind === "mark") return { word: t(lang, status.mark), tone };
    return { word: faceWord(face, lang), tone };
  }
  // Fallback for an entry drawn without the facts (never produced by the view models; kept so a bare entry still draws).
  if (entry.kind === "group") return { word: t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal }), tone };
  const card = entry.card;
  if (entry.live !== null && entry.live !== undefined && entry.live.consult !== null) return { word: t(lang, "wk.status.reviewing"), tone };
  if (card.outcome !== null && entry.review !== null && entry.review !== undefined) return { word: t(lang, "ov.seats", { in: entry.review.seatsIn, total: entry.review.seatsTotal }), tone };
  const quiet = card.mark === "health.silent" || card.mark === "kind.silent";
  if (quiet && card.quietMs !== null) return { word: t(lang, "say.quiet", { d: formatDurationClock(lang, card.quietMs) }), tone };
  if (card.mark === "health.process_only" || card.mark === "kind.process_only") return { word: t(lang, card.mark), tone };
  const current = entry.track?.current ?? null;
  return { word: current === null ? faceWord(face, lang) : t(lang, `st.now.${current}`), tone };
}

/** The last line of an opened card: project name (unlabelled, left), live TPS when present (middle), and start time (right). */
function runFootNode(card, lang, speedCard = null) {
  const project = card.projectName ?? "—";
  const tps = formatTps(speedCard?.tokensPerSec ?? card.tokensPerSec);
  return h("dl", { class: "card-foot" },
    h("div", { class: "foot-proj" }, h("dt", { class: "sr-only", text: t(lang, "wk.filter.project") }), h("dd", { title: project, text: project })),
    tps !== null
      ? h("div", { class: "foot-tps" }, h("dt", { text: "TPS" }), h("dd", { text: tps }))
      // Running, no speed yet (Claude lanes report it only when a turn ends): a muted dash, the reason on hover.
      : card.tpsPending !== true ? null
        : h("div", { class: "foot-tps tps-pending", title: t(lang, "tps.pending") }, h("dt", { text: "TPS" }), h("dd", { text: "—" })),
    card.startedMs === null || card.startedMs === undefined
      ? null
      : h("div", { class: "foot-start" }, h("dt", { text: t(lang, "card.started") }), h("dd", { title: formatWhen(card.startedMs), text: formatWhen(card.startedMs) })));
}

/** "Round 2": the small label of a task that has been through more than one round (null: just one). */
const roundTag = (rounds, lang) => (rounds > 1 ? h("span", { class: "round-tag", text: t(lang, "wk.round", { n: rounds }) }) : null);

/** The reviewers a task shows as buttons under its two rows: a review's seats, or the review hanging on a work run. */
const seatCardsOf = (entry) => (entry.kind === "group" ? entry.cards : entry.review === null || entry.review === undefined ? [] : entry.review.cards);

/**
 * A run card of the Now page, two rows: row 0 the gold band (the lane name, the timer), row 1 the square,
 * the task name and the status word; folded by default.
 * Folded, the whole card is one button that opens the rest: the track, the reviewers (each a button), the
 * project and the start time. Open, the band (with the arrow) folds it again and the title row opens the run.
 * The card is ONE thing, a task: the newest round stands for it ("round N" when there are several) and the
 * reviewers of its delivery review sit under it.
 */
const cardFoldKey = (entry) => `card:${entry.key ?? entry.card?.runId ?? entry.cards[0].runId}`; // the task's: a new round keeps the card open

function runCardNode(entry, lang, ui, actions) {
  const brands = ui.brands ?? {};
  const card = entry.kind === "card" ? entry.card : null;
  const facts = entry.facts ?? null;
  // A bare entry (no facts): the card itself is the representative, so the hat still says what it is.
  const representative = facts === null ? card : facts.representative;
  const runId = card !== null ? card.runId : entry.cards[0].runId;
  const foldKey = cardFoldKey(entry);
  const open = ui.folds?.[foldKey] === true;
  const title = card !== null ? card.title : entry.title;
  const face = faceOf(entry);
  // 240f (narrow review): the gold band and the hat read the ONE fact derivation — no page-local member
  // picking. The hat names the KIND the representative is doing: a work round its task type, a review seat its
  // own review type (delivery review / plan review). Every known type is covered; only "untyped" stays bare.
  const laneCell = laneCellOf(entry, facts, lang, brands);
  const hatType = representative !== null && HAT_TYPES.has(representative.type) ? representative.type : null;
  const hat = hatType === null ? null : h("span", { class: "lane-hat", text: t(lang, `type.${hatType}`) });
  const status = entryStatus(entry, lang);
  const band = h("div", { class: "r0" },
    h("div", { class: "r0-lane" },
      laneCell,
      hat),
    dialNode("run", entry.sinceMs, lang, "tm"));
  const row = h("div", { class: "r1" }, symbol(face.tone, faceWord(face, lang)), h("span", { class: "card-title", title, text: title }), roundTag(entry.rounds, lang), sttNode(status.word, status.tone));
  const seats = seatCardsOf(entry);
  const speedSource = card !== null && card.outcome === null ? card : facts?.live ?? card ?? entry.cards[0];
  return h(
    "article",
    { class: `card${entry.runIds?.includes(ui.run) || ui.run === runId ? " card-open" : ""}` },
    h("button", {
      type: "button",
      class: "card-fold",
      "aria-expanded": open ? "true" : "false",
      "data-fk": `acc:${foldKey}`,
      on: { click: () => actions.toggleCardFold(foldKey) },
    }, band, open ? h("span", { class: "sr-only", text: title }) : row, chevron(open)),
    !open ? null : h("button", { type: "button", class: "card-main", "data-fk": foldKey, on: { click: () => actions.openRun(runId) } }, row),
    !open || entry.track === null || entry.track === undefined ? null : stageTrack(entry.track, lang),
    !open || seats.length === 0 ? null : seatsNode(seats.map((seat) => ({ runId: seat.runId, lane: seat.lane, q1: seat.q1, runState: seat.outcome, ended: seat.outcome !== null })), lang, actions, brands),
    !open ? null : runFootNode(card ?? entry.cards[0], lang, speedSource), // the run the card opens (live member's TPS while executing)
  );
}

/**
 * The gold band's cell. A REVIEW-ONLY task (a group: no work round of its own) with two or more reviewers names
 * the review itself — "2 reviewers" — since the hat next to it already says which kind of review this is; with one
 * reviewer it names that seat's lane (240f). Every other task names the representative's lane.
 */
function laneCellOf(entry, facts, lang, brands) {
  if (entry.kind === "group") {
    const review = facts === null ? null : facts.review;
    const total = review === null ? entry.seatsTotal : review.seatsTotal;
    const lane = facts !== null ? facts.lane : entry.cards[0]?.lane ?? null;
    if (total >= 2 || lane === null || lane === "") {
      const words = tn(lang, "card.reviewers", Number.isInteger(total) ? total : 0);
      return h("span", { class: "lane", title: words, text: words });
    }
    return laneNameNode(lane, brands, "lane");
  }
  const lane = facts !== null ? facts.lane : entry.card?.lane ?? null;
  return laneNameNode(lane ?? "", brands, "lane");
}

/** A starting run: the same card at dispatch (its track's first cell is the current one). */
const startingEntry = (card, facts = null) => ({
  kind: "card",
  key: card.taskKey,
  card,
  rounds: 1,
  review: null,
  face: { tone: card.tone, mark: card.mark },
  facts,
  sinceMs: facts === null ? card.startedMs : facts.sinceMs,
  track: facts === null ? card.track ?? null : facts.track,
});

/** The reviewers' words of a task that has a review: how many answered, then who failed / waits. */
function reviewWords(review, lang) {
  const parts = [t(lang, "ov.seats", { in: review.seatsIn, total: review.seatsTotal })];
  if (review.seatFailedCount > 0) parts.push(tn(lang, "wk.seatFailed", review.seatFailedCount));
  if (review.seatDecideCount > 0) parts.push(tn(lang, "wk.seatNeeds", review.seatDecideCount));
  return parts.join(" · ");
}

/**
 * The status word at a row's right, in the status' own tone class (run accent, waiting warn, failure bad,
 * done and everything neutral grey): the prototype's rl-st on / warn / bad.
 */
const RL_ST_CLASS = Object.freeze({ run: " on", warn: " warn", bad: " bad" });
const rlStNode = (word, tone) => h("span", { class: `rl-st${RL_ST_CLASS[tone] ?? ""}`, text: word });

/** Interleave the details of one line with " · " (strings and nodes alike; empty parts drop out). */
function detailParts(parts) {
  const out = [];
  for (const part of parts.flat()) {
    if (part === null || part === undefined || part === false || part === "") continue;
    if (out.length > 0) out.push(" · ");
    out.push(part);
  }
  return out;
}

/**
 * One compact row — the SAME two-line component for "Just finished", "Waiting for the Lead", "Being handled"
 * and every History row: line 1 the title with its round tag and the status word at the right; line 2 the lane
 * (logo + id), the details (time · reviewers · delivery facts) at the right. Status and details arrive as
 * separate words from the model — nothing is split out of a sentence here. The row itself is the button that
 * opens the run; the square's colour and word come from its face. `open` (null: not a selectable list) marks
 * the row of the run whose detail is open.
 */
function compactRowNode({ face, title, rounds, label, status, details = [], fk, lang, brands = {}, open = null, onClick }) {
  const line1 = [
    h("span", { class: "row-title", title, text: title }),
    roundTag(rounds, lang),
    rlStNode(status.word, status.tone),
  ];
  const laneCell = label === null || label === undefined ? null : labelNodeOf(label, lang, brands);
  const line2 = [];
  if (laneCell !== null) line2.push(laneCell);
  const extra = detailParts(details);
  if (extra.length > 0) line2.push(h("span", { class: "rl-dt" }, extra));
  const children = [
    symbol(face.tone, faceWord(face, lang)),
    h("span", { class: "rl" }, line1),
    h("span", { class: "rl rl2" }, line2),
  ];
  const classes = open === true ? "row row-2 row-open" : "row row-2";
  // A task with no run to open (a lane's quota item whose runs are not listed) is a row, not a button.
  if (typeof onClick !== "function") return h("div", { class: classes }, children);
  return h("button", {
    type: "button",
    class: classes,
    "aria-pressed": open === null ? null : open ? "true" : "false",
    "data-fk": fk,
    on: { click: onClick },
  }, children);
}

/**
 * A row label, as taskFactsOf derives it (240f, Owner's regression): the review's own words for a review-only task
 * with two or more reviewers ("Review · N reviewers"), the representative's lane otherwise. Views only pick the
 * words — no page-local member pick.
 */
function labelNodeOf(label, lang, brands = {}) {
  if (label === null || label === undefined || label.kind === "none") return null;
  if (label.kind === "review") return h("span", { text: tn(lang, "card.review", label.seatsTotal) });
  if (label.lane === null || label.lane === undefined || label.lane === "") return null;
  return laneNameNode(label.lane, brands);
}

/** The same label as words (the map's task line carries it in its title); a lane keeps the wire id. */
function labelWordsOf(label, lang) {
  if (label === null || label === undefined || label.kind === "none") return null;
  if (label.kind === "review") return tn(lang, "card.review", label.seatsTotal);
  return label.lane === null || label.lane === undefined || label.lane === "" ? null : label.lane;
}

/**
 * The status and the details of a TASK's row. A review-only task: the group's own word, then its seats. Any other:
 * the first of the run's status words (the square and the panel say the same one), then the rest of them, what it
 * did lately while it goes, its review, and how long ago it plainly ended.
 */
function rowWordsOf(entry, lang) {
  if (entry.kind === "group") {
    const details = [t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal })];
    if (entry.seatFailedCount > 0) details.push(tn(lang, "wk.seatFailed", entry.seatFailedCount));
    if (entry.seatDecideCount > 0) details.push(tn(lang, "wk.seatNeeds", entry.seatDecideCount));
    return { word: faceWord(entry.face, lang), tone: sttToneOf(entry.face.tone), details };
  }
  const { card, review } = entry;
  const going = card.outcome === null;
  const [mark, ...facts] = card.voice.map((key) => t(lang, key));
  const details = [...facts, going ? latelyOf(card, lang) : null];
  if (review !== null && review !== undefined && !(going && review.finished)) details.push(reviewWords(review, lang));
  if (!going && card.ago && card.endedAgoMs !== null) details.push(formatAgo(lang, card.endedAgoMs));
  return { word: mark, tone: sttToneOf(card.tone), details };
}

/**
 * A finished task as the compact row, in the list's own order (created newest first, batch 240) — and, with the
 * same component, every History row: line 1 the title and its round, the status at the right; line 2 the lane,
 * the time and the details at the right.
 */
export function taskRowNode(entry, lang, actions, open = null, brands = {}) {
  const card = entry.kind === "card" ? entry.card : null;
  const runId = card !== null ? card.runId : entry.cards[0].runId;
  const title = card !== null ? card.title : entry.title;
  const facts = entry.facts ?? null;
  // 240f (Owner's regression): a REVIEW-ONLY task's row label comes from the one derivation — two or more
  // reviewers name the review, a single reviewer names its seat's lane (240e). A task with work rounds keeps the
  // 240e row: the newest work round's lane (History and "Just finished" show the run, not a running reviewer).
  const label = facts !== null && facts.card === null
    ? facts.rowLabel
    : (() => {
      const lane = card !== null ? card.lane : entry.cards[0].lane;
      return lane === null || lane === undefined || lane === "" ? { kind: "none" } : { kind: "lane", lane };
    })();
  const { word, tone, details } = rowWordsOf(entry, lang);
  return compactRowNode({ face: faceOf(entry), title, rounds: entry.rounds, label, status: { word, tone }, details, fk: `row:${runId}`, lang, brands, open, onClick: () => actions.openRun(runId) });
}

// ----- the waiting list ("等主控处理"): the finished rows' component, one row per task -----

/** The status word of a waiting item (the prototype's sttOf for decide / split / failed). */
const WAIT_STT = Object.freeze({
  consult_split: "stt.split", awaiting_decision: "stt.delivered", verification_failed: "stt.delivered",
  verification_unavailable: "stt.delivered", verification_pending: "stt.verifying", delivery_ambiguous: "stt.delivered",
  worker_question: "wk.question.asked",
  failed: "stt.failed",
});

/**
 * The row's status word. Batch 240f (sol's must-fix 3): a split review's word is the SHOWN session's own fact —
 * the old session's split item must not label the new session's head count. Every other item keeps its own word.
 */
function waitStatus(item, lang, facts) {
  const tone = sttToneOf(item.face.tone);
  if (item.kind === "consult_split" && facts !== null && facts.review !== null) {
    return { word: t(lang, facts.review.verdictsDiffer ? "stt.split" : "stt.delivered"), tone };
  }
  if (Object.hasOwn(WAIT_STT, item.kind)) return { word: t(lang, WAIT_STT[item.kind]), tone };
  return { word: kindLabel(item.kind, lang), tone };
}

/**
 * The reviewers of a waiting task in words: "N/M answered", then the seats that did not finish.
 * Batch 240f: the whole shown SESSION counts (its server head count and every listed seat), never one page's
 * own pick of rows.
 */
function answeredWordsOf(entry, lang) {
  const review = entry === null || entry === undefined ? null : entry.facts?.review ?? null;
  const members = review !== null ? review.members : seatCardsOf(entry ?? {});
  if (members.length === 0) return null;
  const seatsIn = review !== null ? review.seatsIn : entry.kind === "group" ? entry.seatsIn : entry.review?.seatsIn ?? 0;
  const seatsTotal = review !== null ? review.seatsTotal : entry.kind === "group" ? entry.seatsTotal : entry.review?.seatsTotal ?? members.length;
  const unfinished = members.filter((seat) => seatStandingOf({ runState: seat.outcome, replied: seat.replied }) === "unfinished").length;
  const parts = [t(lang, "ov.seats", { in: seatsIn, total: seatsTotal })];
  if (unfinished > 0) parts.push(tn(lang, "wk.seatUnfinished", unfinished));
  return parts.join(" · ");
}

/**
 * A waiting TASK as a compact row: the same two-line component as "Just finished". Its square and the status
 * word at line 1's right are the speaking item's own (the server decide item — orange — or the unhandled
 * failure — red); the title and rounds are the task's; line 2 names the representative's lane (240f) and,
 * at its right, the shown session's reviewers and the wait.
 */
function waitingRowNode(item, lang, actions, brands = {}) {
  const parts = waitRowParts(item, lang);
  const facts = parts.entry?.facts ?? null;
  const status = waitStatus(item, lang, facts);
  const details = [];
  const reviewers = answeredWordsOf(parts.entry, lang);
  if (reviewers !== null) details.push(reviewers);
  const dial = item.sinceMs === null ? null : dialNode("wait", item.sinceMs, lang);
  if (dial !== null) details.push(dial);
  return compactRowNode({ face: item.face, title: parts.title, rounds: parts.rounds, label: parts.label, status: { word: status.word, tone: status.tone }, details, fk: `need:${item.id}`, lang, brands, onClick: parts.runId === null ? null : () => actions.openRun(parts.runId) });
}

/**
 * What a waiting-family row names: the run it opens, the task's title, its rounds, and the row label — all from
 * the task; the label is the ONE derivation's descriptor (240f, Owner's regression), never computed here.
 */
function waitRowParts(item, lang) {
  const entry = item.entry ?? null;
  const runId = entry !== null ? entry.openId : item.workers[0]?.runId ?? null;
  const title = entry === null ? item.headline ?? kindLabel(item.kind, lang) : entry.kind === "group" ? entry.title : entry.card.title;
  const rounds = entry?.rounds ?? 1;
  const facts = entry?.facts ?? null;
  let label;
  if (entry !== null && facts !== null) {
    label = facts.rowLabel;
  } else if (entry === null) {
    const lane = item.workers[0]?.lane ?? item.laneKey ?? null;
    label = lane === null || lane === undefined || lane === "" ? { kind: "none" } : { kind: "lane", lane };
  } else if (entry.kind === "group") {
    // A bare group entry (no facts): the review's own words, as before.
    label = { kind: "review", seatsTotal: entry.seatsTotal };
  } else {
    const lane = entry.card.lane ?? null;
    label = lane === null || lane === undefined || lane === "" ? { kind: "none" } : { kind: "lane", lane };
  }
  return { entry, runId, title, rounds, label };
}

/**
 * Being handled (batch 238): the same two-line component, the neutral square, and the status word that says WHY
 * the Lead counts as already on it — "Being handled: newer round" / "Being handled: in <branch>" — at line 1's
 * right. No wait time: nobody is waiting. The words come from the server's handling fact only.
 */
function handlingRowNode(item, lang, actions, brands = {}) {
  const parts = waitRowParts(item, lang);
  const handling = item.handling ?? null;
  const word = handling !== null && handling.kind === "merged_elsewhere"
    ? t(lang, "wk.handling.mergedElsewhere", { name: handling.evidence ?? "" })
    : t(lang, "wk.handling.newerRun");
  const face = { tone: "idle", mark: "wk.handling" };
  return compactRowNode({ face, title: parts.title, rounds: parts.rounds, label: parts.label, status: { word, tone: "" }, details: [], fk: `handling:${item.id}`, lang, brands, onClick: parts.runId === null ? null : () => actions.openRun(parts.runId) });
}

/** A section's fold: "N more · Show" under the fifth row, "Show less" while open (null at five or fewer). */
function moreNode(section, hidden, open, lang, actions) {
  if (hidden <= 0) return null;
  return h(
    "button",
    { type: "button", class: "row-more", "aria-expanded": open ? "true" : "false", "data-fk": `more:${section}`, on: { click: () => actions.toggleMore(section) } },
    h("span", { text: open ? t(lang, "row.less") : tn(lang, "row.more", hidden) }),
    h("span", { class: "row-more-go", "aria-hidden": "true", text: open ? "‹" : "›" }),
  );
}

/**
 * Under "Just finished"'s fifth row: "N more · History ›" — the rest of the section is History's, and History opens
 * with its filters cleared (batch 240: the section never expands in place).
 */
function historyMoreNode(hidden, lang, actions) {
  return h(
    "button",
    { type: "button", class: "row-more row-more-hist", "data-fk": "more:hist", on: { click: () => actions.navigate("hist", true) } },
    h("span", { text: tn(lang, "row.moreHist", hidden) }),
  );
}

// ===== section 01: the subscription quota cells =====

const HOUR_MS = 3_600_000;

/** A calendar-month window: 28–31 days, the span a natural month arrives as. */
const isMonthWindow = (mins) => mins !== null && mins >= 40320 && mins <= 44640;

/** The money word: ¥ / $ for the two named currencies, the code itself for every other. */
const moneyWord = ({ currency, total }) => (currency === "CNY" ? "¥" : currency === "USD" ? "$" : `${currency} `) + total.toFixed(2);

/** How much of a window's TIME is left, in percent; null when it has no reset moment to count to. */
function qTimeLeft(win, refMs) {
  if (win.regen || win.resetMs === null || win.mins === null) return null;
  return Math.max(0, Math.min(100, ((win.resetMs - refMs) / (win.mins * 60_000)) * 100));
}

/**
 * The bar: its fill is the quota left, its tick the time left until the reset — a fill that ends short of the
 * tick is being used up faster than it comes back. Positions are style-property writes (CSSOM), the page's one
 * allowed way: the CSP refuses style attributes.
 */
function qBarNode(left, timeLeft) {
  const bar = h("div", { class: "q-bar", "aria-hidden": "true" }, h("u"), timeLeft === null ? null : h("i", { class: "q-tick" }));
  bar.children[0].style.width = `${left}%`;
  if (timeLeft !== null) bar.children[1].style.left = `${timeLeft}%`;
  return bar;
}

/** The words of one window's reset: regenerating hourly, never started, soon (a clock away), a weekday away —
 *  or, past 7 days (where "Wednesday" reads like THIS Wednesday), the date. */
function qResetWords(win, lang, refMs) {
  if (win.regen === true) return t(lang, "q.regen");
  if (win.resetMs === null) return t(lang, "q.notStarted");
  const rest = win.resetMs - refMs;
  if (rest <= 24 * HOUR_MS) return t(lang, "q.reset.in", { t: formatDurationClock(lang, Math.max(0, rest)) });
  if (rest <= 7 * 24 * HOUR_MS) return t(lang, "q.reset.at", { t: `${t(lang, `wd.${new Date(win.resetMs).getDay()}`)} ${formatClock(win.resetMs)}` });
  return t(lang, "q.reset.date", { d: formatMonthDay(lang, win.resetMs), t: formatClock(win.resetMs) });
}

/** How far the use is from an even pace, as time: the gap between quota left and time left × the window's
 *  length. Whole hours (at least 1), past 24h days with one decimal. */
function qSpanOf(win, timeLeft) {
  const hours = (Math.abs(timeLeft - win.left) / 100) * (win.mins / 60);
  return hours > 24
    ? { unit: "days", n: Math.round(hours / 2.4) / 10 }
    : { unit: "hours", n: Math.max(1, Math.round(hours)) };
}

/** Used faster than an even pace: the "ahead" figure; hovering says it in words. */
function qLagNode(win, timeLeft, lang) {
  if (win.mins === null) return null; // 判定窗口长度服务端必有；防御：算不出就不写数字
  const { unit, n } = qSpanOf(win, timeLeft);
  return h("span", { class: "lag", text: t(lang, `q.lag.${unit}`, { n }), title: t(lang, "q.lag.title", { n: t(lang, `q.span.${unit}`, { n }) }) });
}

/** The "surplus" word; hovering says how much is to spare, or that a refilling quota is nearly full. */
function qSurplusNode(win, timeLeft, lang) {
  let title = null;
  if (win.regen) title = t(lang, "q.surplus.regen");
  else if (timeLeft > 0 && win.left > timeLeft) { // null or past its reset (the reading is stale): no figure
    const { unit, n } = qSpanOf(win, timeLeft);
    title = t(lang, "q.surplus.title", { n: t(lang, `q.span.${unit}`, { n }) });
  }
  return h("span", { class: "surplus", text: t(lang, "q.surplus"), ...(title === null ? {} : { title }) });
}

/** One window row: the icon (300 min the clock, a week or a month the calendar, any other length its duration
 *  in words, an unknown one nothing), the reset words, the percent, the bar. The warning colour lives on the
 *  BAR, never on the border: a subscription window running behind the refill gets an orange gap between its
 *  fill and the time tick (plus the "ahead" figure); a rolling-refill window in the tight state turns all
 *  orange (no tick, no figure); a window used to 100% turns its percent orange. A surplus window carries the
 *  small quiet-green "surplus" word at the bar's right instead of any ahead figure. Everything else stays neutral. */
function qWindowNode(win, lang, refMs, quotaState = null) {
  const lead = win.mins === 300 ? windowIconNode("hours5", t(lang, "q.legend.hours5"))
    : win.mins === 10080 ? windowIconNode("week", t(lang, "q.legend.week"))
      : isMonthWindow(win.mins) ? windowIconNode("month", t(lang, "q.legend.month"))
        : win.mins === null ? null : formatDuration(lang, win.mins * 60_000);
  const timeLeft = qTimeLeft(win, refMs);
  // 只认服务端的标记：behind（用得太快的紧张，画缺口与"超前"数字；缺口画不出来就只把
  // 百分比变橙）、
  // low / used（只把百分比变橙）、rolling-tight（整条变橙）、surplus（额度条右侧
  // 写"富余"）。页面不反推阈值、也不自己挑判定窗口。
  const isSurplus = win.surplus === true;
  const behind = !isSurplus && win.behind === true && timeLeft !== null && timeLeft > win.left;
  const rollingTight = win.regen === true && quotaState === "tight";
  const classes = ["q-w"];
  if (behind) classes.push("behind");
  if (rollingTight) classes.push("rolling-tight");
  if (win.used === true) classes.push("used");
  if (win.low === true || (win.behind === true && !behind)) classes.push("low");
  let bar;
  if (behind) {
    // The orange gap between the fill (quota left) and the tick (time left); the tick stays on top of it.
    bar = h("div", { class: "q-bar", "aria-hidden": "true" }, h("u"), h("u", { class: "gap" }), h("i", { class: "q-tick" }));
    bar.children[0].style.width = `${win.left}%`;
    bar.children[1].style.left = `${win.left}%`;
    bar.children[1].style.width = `${timeLeft - win.left}%`;
    bar.children[2].style.left = `${timeLeft}%`;
  } else {
    bar = qBarNode(win.left, timeLeft);
  }
  const barRow = behind
    ? h("div", { class: "barrow" }, bar, qLagNode(win, timeLeft, lang))
    : isSurplus
      ? h("div", { class: "barrow" }, bar, qSurplusNode(win, timeLeft, lang))
      : bar;
  return h(
    "div",
    { class: classes.join(" ") },
    h("span", {}, lead, qResetWords(win, lang, refMs)),
    h("strong", { text: `${win.left}%` }),
    barRow,
  );
}

/** The served quota state that lights the cell: tight or exhausted (the server owns the rule — the page's
 *  old 20%-left and ¥5-DeepSeek lines are gone). */
const stateWantsLook = (cell) => cell.quotaState === "tight" || cell.quotaState === "exhausted";

/** Something in the cell wants a look: unreadable, marked, or the served state says tight/exhausted. The folded head counts these. */
const wantsLook = (cell) => !cell.ok || cell.marks.length > 0 || stateWantsLook(cell);

/** What a cell shows only while section 01 is open: its windows, its balances, its marks. */
function quotaBodyNode(cell, lang, refMs) {
  const body = [];
  if (!cell.ok) body.push(h("p", { class: "q-none", text: t(lang, "q.read.failed") }));
  else {
    for (const win of cell.windows) body.push(qWindowNode(win, lang, refMs, cell.quotaState ?? null));
    // 只认服务端给每行余额的 stopped 标记（低于停用线）：词变"停用"、金额变橙。
    for (const balance of cell.balances) {
      const stopped = balance.stopped === true;
      body.push(h("div", { class: `q-money${stopped ? " stop" : ""}` },
        h("span", { text: stopped ? t(lang, "q.money.stop") : t(lang, "q.money") }),
        h("strong", { text: moneyWord(balance) })));
    }
  }
  // A throttle / quota mark of one of the cell's lanes: one line in the warning colour, inside its cell.
  for (const mark of cell.marks) {
    body.push(h("p", { class: "q-none tone-warn", title: mark.lane, text: t(lang, mark.kind === "quota_exhausted" ? "lane.quota" : "lane.throttled", { time: formatWhen(mark.observedAtMs) }) }));
  }
  return h("div", { class: "q-b" }, body);
}

/** One subscription cell: a button (aria-pressed) the Owner picks to see only its tasks. The border never
 *  speaks about quota: gold edge means work running, picked is gold edge plus tint — the quota signal lives
 *  on the bars inside (see qWindowNode / the balance stop row). */
function quotaCellNode(cell, lang, refMs, picked, open, actions) {
  // The lanes line, on every cell alike; running lanes carry the accent.
  const lanesLine = h(
    "div",
    { class: "q-l" },
    cell.lanes.flatMap((lane, index) => [
      index > 0 ? " · " : "",
      h("span", { class: (cell.runningByLane?.[lane] ?? 0) > 0 ? "lane-name lane-run" : "lane-name", text: lane }),
    ]),
  );
  const runWord = cell.running > 0 ? h("span", { class: "q-run on", text: tn(lang, "q.run", cell.running) }) : h("span", { class: "q-run", text: t(lang, "ov.idle") });
  return h(
    "button",
    {
      type: "button",
      class: cell.running > 0 ? "q q-busy" : "q",
      "aria-pressed": picked ? "true" : "false",
      "data-fk": `q:${cell.key}`,
      on: { click: () => actions.toggleQuotaPick(cell.key) },
    },
    h("div", { class: "q-h" }, h("b", {}, brandMarkNode(cell.brand), h("span", { text: cell.title })), runWord),
    lanesLine,
    open ? quotaBodyNode(cell, lang, refMs) : null,
  );
}

/** The whole section 01: the grid of cells — folded, only who is there and who is at work — then, open, the legend,
 *  the read age and the refresh button. */
function quotaNodes(quota, lang, ui, open, actions, refMs) {
  const parts = [h("div", { class: "q-grid" }, quota.cells.map((cell) => quotaCellNode(cell, lang, refMs, ui.pick === cell.key, open, actions)))];
  if (!open) return parts;
  const age = quota.refreshing === true
    ? t(lang, "q.refreshing")
    : quota.readAtMs === null ? t(lang, "q.read.never") : t(lang, "q.read.ago", { ago: formatAgo(lang, Math.max(0, refMs - quota.readAtMs)) });
  // The month joins the legend only while a card on the page actually shows a month window.
  const showsMonth = quota.cells.some((cell) => cell.windows.some((win) => isMonthWindow(win.mins)));
  parts.push(h(
    "div",
    { class: "q-foot" },
    // Each window row's icon already says its name to a screen reader.
    h("span", { class: "q-key", "aria-hidden": "true" },
      windowIconNode("hours5", t(lang, "q.legend.hours5")),
      h("span", { text: t(lang, "q.legend.hours5") }),
      windowIconNode("week", t(lang, "q.legend.week")),
      h("span", { text: t(lang, "q.legend.week") }),
      showsMonth ? windowIconNode("month", t(lang, "q.legend.month")) : null,
      showsMonth ? h("span", { text: t(lang, "q.legend.month") }) : null,
      h("i", { class: "q-tick" }),
      h("span", { text: t(lang, "q.legend.time") })),
    h("span", { class: "q-age", text: age }),
    h("button", {
      type: "button",
      class: "q-btn",
      "aria-disabled": quota.refreshing === true ? "true" : null, // not `disabled`: that would drop the keyboard focus
      "data-fk": "q:refresh",
      on: { click: () => actions.refreshQuota() },
      text: quota.refreshing === true ? t(lang, "q.refreshing") : t(lang, "q.refresh"),
    }),
  ));
  return parts;
}

/** A section head that folds: the whole line is the toggle, with the arrow at the right; the count rides on it. While
 *  folded, a warning hint takes the place of the "Show more" word so the head stays one short line (Owner 12-18);
 *  open, the hint is never drawn and the word is "Show less". The state is the page's own fold record (ui.folds). */
function secFoldNode(foldKey, open, no, name, count, hint, lang, onToggle) {
  const shownHint = open ? null : hint;
  return h("h2", { class: "q-fold" }, h(
    "button",
    {
      type: "button",
      "aria-expanded": open ? "true" : "false",
      "data-fk": `fold:${foldKey}`,
      on: { click: onToggle },
    },
    h("span", { class: "sec" }, h("em", { text: no }), h("b", { text: name }), count === null ? null : h("span", { class: "sec-n mono", text: String(count) }), shownHint, shownHint ? null : h("span", { class: "sec-x", text: t(lang, open ? "row.less" : "sec.open") }), chevron(open)),
  ));
}

/** The waiting tasks older than 7 days: one fold at the END of the section (they are leftovers, not news). */
function legacyFold(items, lang, ui, actions, brands) {
  if (items.length === 0) return null;
  const open = ui.legacyOpen?.wait === true;
  return h(
    "div",
    { class: "legacy" },
    h("button", { type: "button", class: "disclosure", "aria-expanded": open ? "true" : "false", "data-fk": "legacy:wait", on: { click: () => actions.toggleLegacy("wait") } }, chevron(open), h("span", { text: t(lang, "at.legacy", { n: items.length }) })),
    open ? h("div", { class: "rows legacy-rows" }, items.map((item) => waitingRowNode(item, lang, actions, brands))) : null,
  );
}

/** How many tasks each of the Now page's task sections draws before its fold (Owner 237b). */
const SECTION_MAX = 5;

/** Whether one of these lanes is still at work on the task — a reviewer who has answered is not, so the filter agrees with the cells' counts. */
const worksOn = (entry, lanes) => [...(entry.members ?? []), ...(entry.cards ?? []), entry.card].some((member) => member && member.outcome === null && lanes.has(member.lane));

function nowNodes(vm, lang, ui, actions) {
  const brands = ui.brands !== null && typeof ui.brands === "object" ? ui.brands : {};
  const parts = [pageTitle(lang, "now")];
  if (vm.staleMsg !== null && vm.staleMsg !== undefined) parts.push(h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }));
  // 01 本机车道 (Local lanes): the subscription cells, then the lanes with no quota source behind them.
  const quotaOpen = ui.folds?.["sec:quota"] === true;
  const looks = quotaOpen ? 0 : vm.quota.cells.filter(wantsLook).length;
  parts.push(secFoldNode("sec:quota", quotaOpen, "01", t(lang, "now.lanes"), null, looks === 0 ? null : h("span", { class: "q-hint", text: tn(lang, "q.look", looks) }), lang, () => actions.toggleCardFold("sec:quota")));
  parts.push(...quotaNodes(vm.quota, lang, ui, quotaOpen, actions, vm.refMs));
  // 02 工作中: the unfinished runs (a review's reviewers one card); a picked subscription narrows the cards
  // to its own lanes and turns the count into "shown / whole". Its head opens or folds every card shown.
  const picked = pickedLanesOf(vm.quota, ui.pick);
  const shownEntries = picked === null ? vm.active.entries : vm.active.entries.filter((entry) => worksOn(entry, picked));
  const shownStarting = picked === null ? vm.starting.cards : vm.starting.cards.filter((card) => picked.has(card.lane));
  const running = [...shownEntries, ...shownStarting.map((card) => startingEntry(card, vm.starting.facts?.[vm.starting.cards.indexOf(card)]))];
  const totalCount = vm.active.entries.length + vm.starting.count;
  const count = picked === null ? totalCount : `${running.length} / ${totalCount}`;
  if (running.length > 0) {
    const keys = running.map(cardFoldKey);
    const allOpen = keys.every((key) => ui.folds?.[key] === true);
    parts.push(secFoldNode("sec:run", allOpen, "02", t(lang, "wk.running"), count, null, lang, () => actions.setFolds(keys, !allOpen)));
    parts.push(h("div", { class: "cards" }, running.map((entry) => runCardNode(entry, lang, ui, actions))));
  } else {
    const postWork = totalCount === 0 && Number.isInteger(vm.postWork) && vm.postWork > 0 ? vm.postWork : 0;
    parts.push(secNode("02", t(lang, "wk.running"), count));
    parts.push(h("p", {
      class: "lanes-none",
      text: postWork > 0 ? tn(lang, "now.nonePostWork", postWork) : t(lang, "now.none"),
    }));
  }
  // 03 等主控处理: folded by default; the oldest wait rides the folded head. Being handled lives inside the
  // same fold, under its own small head; the count is the WAITING tasks alone.
  if (vm.wait.total > 0 || vm.handling.total > 0) {
    const open = ui.folds?.["sec:wait"] === true;
    parts.push(secFoldNode("sec:wait", open, "03", t(lang, "now.wait"), vm.wait.total, open ? null : dialNode("oldest", vm.wait.sinceMs, lang, "q-hint"), lang, () => actions.toggleCardFold("sec:wait")));
    if (open) {
      const waitOpen = ui.moreOpen?.wait === true;
      const shown = waitOpen ? vm.wait.items : vm.wait.items.slice(0, SECTION_MAX);
      if (shown.length > 0) parts.push(h("div", { class: "rows" }, shown.map((item) => waitingRowNode(item, lang, actions, brands))));
      parts.push(moreNode("wait", vm.wait.items.length - SECTION_MAX, waitOpen, lang, actions));
      parts.push(legacyFold(vm.wait.legacy, lang, ui, actions, brands));
      if (vm.handling.total > 0) {
        parts.push(h("p", { class: "q-sub", text: `${t(lang, "wk.handling")} ${vm.handling.total}` }));
        const handlingOpen = ui.moreOpen?.handling === true;
        const handlingShown = handlingOpen ? vm.handling.items : vm.handling.items.slice(0, SECTION_MAX);
        parts.push(h("div", { class: "rows" }, handlingShown.map((item) => handlingRowNode(item, lang, actions, brands))));
        parts.push(moreNode("handling", vm.handling.items.length - SECTION_MAX, handlingOpen, lang, actions));
      }
    }
  }
  // 04 刚结束: folded by default, its count on the head; the first five inside, the rest is History's.
  if (vm.recent.entries.length > 0) {
    const open = ui.folds?.["sec:done"] === true;
    parts.push(secFoldNode("sec:done", open, "04", t(lang, "wk.finished"), vm.recent.entries.length, null, lang, () => actions.toggleCardFold("sec:done")));
    if (open) {
      parts.push(h("div", { class: "rows" }, vm.recent.entries.slice(0, SECTION_MAX).map((entry) => taskRowNode(entry, lang, actions, null, brands))));
      const hidden = vm.recent.entries.length - SECTION_MAX;
      if (hidden > 0) parts.push(historyMoreNode(hidden, lang, actions));
    }
  }
  return parts;
}

// ===== the Map page (batch 235b): projects → runs, after the Owner's prototype =====

/** A status' words (i18n keys, model.runStatusOf.voice) in one language, joined with " · ". */
const voiceWords = (voice, lang) => voice.map((key) => t(lang, key)).join(" · ");

/**
 * The square's word for the screen reader: a run's status mark, or — for a merged review — the word
 * plural over its seats ("2 seats failed"). Both come from model.js (runStatusOf / groupStatusOf).
 */
export const faceWord = (face, lang) => (face.n === undefined ? t(lang, face.mark) : tn(lang, face.mark, face.n));

/** The square (tone + word) of a list entry (a task): its worst part's — the newest round's, a review's failed reviewer's. */
export const faceOf = (entry) => entry.face;

/** What a going run did lately: when it was last active, or — a quiet one — for how long it has not been. */
function latelyOf(card, lang) {
  if (card.tone === "run") return card.progressAgoMs === null ? t(lang, "say.none") : t(lang, "say.active", { ago: formatAgo(lang, card.progressAgoMs) });
  if ((card.mark === "health.silent" || card.mark === "kind.silent") && card.quietMs !== null) return t(lang, "say.quiet", { d: formatDurationClock(lang, card.quietMs) });
  return null;
}

// ----- the platform map (batch 237, after the Owner's prototype) -----

/** The look of a task's square and track, by its mode (a constant table: the views never build a class from data). */
const STATION_IDS = TRACK_STAGES;
const PANO_MODE_CLASS = Object.freeze({ run: "st-run", wait: "st-wait", fresh: "st-fresh", quiet: "st-quiet", bad: "st-bad", handling: "st-fresh" });
/** The legend's words per look. */
const PANO_MODE_WORD = Object.freeze({ run: "pz.lg.run", wait: "pz.lg.wait", fresh: "pz.lg.fresh", quiet: "pz.lg.quiet", bad: "pz.lg.bad", handling: "wk.handling" });

/** The station names with their counts, and the line that runs back from the Lead's turn to dispatch, its title in the middle. */
function stationHead(stations, lang) {
  return h(
    "div",
    { class: "pz-head" },
    // The line and its arrow are the drawing: silent to a screen reader. The title written in the middle of the
    // line is words, a sibling of the drawing, and is read (242b).
    h("div", { class: "pz-loop", "aria-hidden": "true" }, h("i", { class: "ah" })),
    h("span", { class: "pz-cap", text: t(lang, "pz.cap") }),
    h("div", { class: "pz-st" }, stations.map((station, index) => h(
      "div",
      { class: index === stations.length - 1 ? "pz-sg lead" : "pz-sg" },
      h("b", { text: t(lang, `st.${station.id}`) }),
      h("em", { class: station.n === 0 ? "zero" : null, text: String(station.n) }),
    ))),
  );
}

/** The time words at the right of a task's line ("running 12:04", "waiting 2:10:05", "38m no activity", "failed · why"). */
function panoWhen(task, lang) {
  const when = task.when;
  // 242b round 8: the status can be cut on the narrow drawing (the full words stay in its title, read on hover).
  const plain = (text, title = text) => h("span", { class: "pz-when", title, text });
  if (when.kind === "run") return dialNode("run", when.sinceMs, lang, "pz-when") ?? plain(t(lang, "pz.fresh"));
  if (when.kind === "wait") return dialNode("wait", when.sinceMs, lang, "pz-when") ?? plain(t(lang, "st.now.decide"));
  if (when.kind === "quiet") return plain(t(lang, "say.quiet", { d: formatDurationClock(lang, when.quietMs) }));
  if (when.kind === "word") return plain(t(lang, when.mark));
  if (when.kind === "failed") {
    // 243: the reason in the interface's own words (ONE lookup, shared with the detail panel); a value outside the
    // closed set says only that something went wrong and keeps its raw value in the title.
    const words = failureWords(lang, when.why);
    return words === null
      ? plain(t(lang, "stt.failed"))
      : plain(`${t(lang, "stt.failed")} · ${words.text}`, words.title ?? undefined);
  }
  if (when.kind === "delivered") return plain(when.agoMs === null ? t(lang, "stt.delivered") : t(lang, "pz.delivered", { ago: formatAgo(lang, when.agoMs) }));
  if (when.kind === "review") return plain(t(lang, "pz.reviewing", { in: when.in, total: when.total }));
  if (when.kind === "stage") return plain(t(lang, `st.now.${when.stage}`));
  // 238: why the Lead's station is neutral — a newer round, or the branch the commit went into.
  if (when.kind === "handling") {
    return plain(when.handling.kind === "merged_elsewhere"
      ? t(lang, "wk.handling.mergedElsewhere", { name: when.handling.evidence ?? "" })
      : t(lang, "wk.handling.newerRun"));
  }
  return plain(t(lang, "pz.fresh"));
}

/** One task: the words on one line, its track under them with the square standing at its station. */
function panoTaskNode(task, lang, ui, actions) {
  const stops = [];
  const to = task.failedAt > 0 ? task.failedAt : task.askedAt > 0 ? task.askedAt : task.station;
  for (let i = 1; i <= 5; i += 1) {
    const state = i < to || i === task.askedAt ? " done" : task.failedAt > 0 && i === task.failedAt ? " fail" : i === task.station ? " cur" : "";
    stops.push(h("i", { class: `pz-stop${state}`, "data-i": String(i), "aria-hidden": "true" }));
  }
  const tags = [
    task.rounds > 1 ? t(lang, "wk.round", { n: task.rounds }) : null,
    task.reviewers === null ? null : tn(lang, "pz.reviewers", task.reviewers.total),
    task.reviewers !== null && task.reviewers.split ? t(lang, "stt.split") : null,
    task.askedAt > 0 ? t(lang, "wk.question.asked") : null,
  ].filter((tag) => tag !== null);
  const station = t(lang, `st.${STATION_IDS[task.station - 1]}`);
  const selected = ui.run !== null && ui.run !== undefined && task.runIds.includes(ui.run);
  // 240f: the task line's label is the same derivation the Now page's rows read — a multi-seat review names the
  // review itself, a single reviewer names its seat's lane.
  const taskLabel = labelWordsOf(task.label ?? null, lang);
  return h(
    "button",
    {
      type: "button",
      class: `pz-task ${PANO_MODE_CLASS[task.mode]}${selected ? " sel" : ""}`,
      "data-s": String(task.station),
      "data-to": String(to),
      "data-f": task.failedAt > 0 ? String(task.failedAt) : null,
      "data-fk": `pz:${task.runId}`,
      title: [task.title, station, taskLabel].filter((part) => part !== null && part !== "").join(" | "),
      "aria-label": [task.title, station, t(lang, PANO_MODE_WORD[task.mode])].join(" · "),
      on: { click: () => actions.openRun(task.runId) },
    },
    h(
      "span",
      { class: "pz-node" },
      h("i", { class: "sq", "aria-hidden": "true" }),
      h("span", { class: "ttl", text: task.title }),
      // Several reviewers have no one lane: their own tag ("3 reviewers") says who is on it.
      task.label?.kind === "lane" ? laneNameNode(task.label.lane, ui.brands ?? {}, "pz-lane") : null,
      h("span", { class: "pz-tags" }, tags.map((tag) => h("i", { text: tag }))),
      panoWhen(task, lang),
    ),
    h(
      "span",
      { class: "pz-track", "aria-hidden": "true" },
      h("i", { class: "pz-ln" }),
      h("i", { class: "pz-ln done" }),
      task.failedAt > 0 ? h("i", { class: "pz-ln broke" }) : null,
      stops,
      h("i", { class: "pz-mark" }),
    ),
  );
}

/**
 * One project: its gold band — number, name, how many are moving and how many went wrong, the fold arrow — and
 * nothing else (Owner, batch 274: its unresolved failures belong to the one line under the cards). A zero half is
 * not shown (batch 299: a project whose every task failed must not read as "in motion"). Behind the band: a
 * density line when folded, the tracks when open. Folded unless the Owner opened it (batch 240).
 */
function panoProjectNode(project, index, lang, ui, actions) {
  const open = ui.pzOpen?.[project.key] === true;
  const wrong = project.tasks.filter((task) => task.mode === "bad").length;
  const moving = project.tasks.length - wrong;
  const counts = [
    moving > 0 ? tn(lang, "pz.moving", moving) : null,
    wrong > 0 ? tn(lang, "pz.wrong", wrong) : null,
  ].filter((part) => part !== null).join(" · ");
  return h(
    "section",
    { class: open ? "pz-proj open" : "pz-proj" },
    h(
      "button",
      { type: "button", class: "pz-ph", "aria-expanded": open ? "true" : "false", "data-fk": `pzp:${project.key}`, on: { click: () => actions.togglePano(project.key, open) } },
      h("span", { class: "no", text: String(index + 1).padStart(2, "0") }),
      h("b", { text: project.name }),
      h("span", { class: "cnt", text: counts }),
      chevron(open),
    ),
    h("div", { class: "pz-dens", "aria-hidden": "true" }, STATION_IDS.map((_, at) => h("span", {}, project.tasks.filter((task) => task.station === at + 1).map((task) => h("i", { class: PANO_MODE_CLASS[task.mode] }))))),
    open ? h("div", { class: "pz-rows" }, project.tasks.map((task) => panoTaskNode(task, lang, ui, actions))) : null,
  );
}

/**
 * One project's unresolved failures: a row (name + "N unresolved", the link to History's unresolved filter) with,
 * beside it, the button that copies the project's whole list.
 */
function panoRestProjectNode(project, lang, actions, copy) {
  const quote = { name: project.name, items: project.failures };
  return h(
    "div",
    { class: "pz-rest-item" },
    h(
      "div",
      { class: "pz-rest-proj" },
      h(
        "button",
        { type: "button", class: "pz-rest-open", "data-fk": `pzu:${project.key}`, on: { click: () => actions.openUnresolved(project.key) } },
        h("b", { text: project.name }),
        h("span", { class: "unres", text: tn(lang, "pz.unresolved", project.unresolved) }),
      ),
      copyLeadButton(project.key, quote, lang, actions, copy, { tip: true }),
    ),
    copyLeadFallback(project.key, quote, lang, copy),
  );
}

/**
 * Every project's unresolved failures, under the cards: ONE project is its own row; several fold under a single
 * line ("{m} unresolved in {n} projects") whose arrow opens them (the Owner's choice, ui.pzRestOpen, kept across
 * pages like pzOpen).
 */
function panoRestNode(projects, lang, ui, actions) {
  if (projects.length === 0) return null;
  const copy = ui.copy ?? null;
  if (projects.length === 1) return panoRestProjectNode(projects[0], lang, actions, copy);
  const open = ui.pzRestOpen === true;
  const unresolved = projects.reduce((sum, project) => sum + project.unresolved, 0);
  return h(
    "section",
    { class: "pz-rests" },
    h(
      "button",
      { type: "button", class: "pz-rests-h", "aria-expanded": open ? "true" : "false", "data-fk": "pz-rests", on: { click: () => actions.togglePanoRest(open) } },
      h("span", { class: "pz-rests-txt", text: t(lang, "pz.rests", { n: projects.length, m: unresolved }) }),
      chevron(open),
    ),
    open ? h("div", { class: "pz-rests-rows" }, projects.map((project) => panoRestProjectNode(project, lang, actions, copy))) : null,
  );
}

function legendNode(lang) {
  return h(
    "div",
    { class: "pz-legend" },
    ["run", "wait", "fresh", "quiet", "bad"].map((mode) => h("span", {}, h("i", { class: `${PANO_MODE_CLASS[mode]}${mode === "run" || mode === "quiet" ? " h" : ""}`, "aria-hidden": "true" }), t(lang, PANO_MODE_WORD[mode]))),
    h("span", {}, h("i", { class: "n", "aria-hidden": "true" }), t(lang, "pz.lg.future")),
  );
}

function mapNodes(vm, lang, ui, actions) {
  return [
    pageTitle(lang, "map"),
    h(
      "div",
      { class: "pano" },
      vm.staleMsg !== null && vm.staleMsg !== undefined ? h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }) : null,
      vm.truncated ? h("p", { class: "note", text: t(lang, "ov.truncated") }) : null,
      // The past-24-hours card left for the top of History (242b round 4): this page is the present only.
      stationHead(vm.stations, lang),
      vm.projects.map((project, index) => panoProjectNode(project, index, lang, ui, actions)),
      vm.projects.length === 0 ? h("p", { class: "empty", text: t(lang, vm.projectCount === 0 ? "ov.empty" : "pz.none") }) : null,
      panoRestNode(vm.rests, lang, ui, actions),
      legendNode(lang),
    ),
  ];
}

const KIND_KEYS = new Set([
  "consult_split", "verification_failed", "verification_unavailable", "verification_pending", "delivery_ambiguous", "awaiting_decision",
  "worker_question", "quota_exhausted", "failed", "silent", "process_only", "rate_limited",
]);

const kindLabel = (kind, lang) => t(lang, KIND_KEYS.has(kind) ? `kind.${kind}` : "kind.other");

// ===== page body =====

function messageNodes(vm, lang) {
  return [
    // The first load shows same-shaped placeholder blocks (150 ms in, a 160 px band sweeping every 900 ms)
    // under the status text; the data itself replaces them and fades in over 300 ms (addContentIn).
    vm.kind === "loading" ? skeletonNodes() : null,
    h("p", { class: "message", role: "status", text: t(lang, `state.${vm.kind}`) }),
  ];
}

/** Same-shaped grey blocks for the first load; the sweeping band is CSS only. */
export function skeletonNodes() {
  return h(
    "div",
    { class: "sk-set", "aria-hidden": "true" },
    h("div", { class: "sk sk-title" }),
    h("div", { class: "sk sk-line" }),
    h("div", { class: "sk sk-line sk-short" }),
    h("div", { class: "sk sk-block" }),
    h("div", { class: "sk sk-line" }),
    h("div", { class: "sk sk-line sk-short" }),
  );
}

export function renderMain(root, vm, lang, ui, actions) {
  if (vm.page === "now") {
    return mount(root, JSON.stringify([vm, lang, ui]), () => nowNodes(vm, lang, ui, actions));
  }
  return mount(root, JSON.stringify([vm, lang, ui]), () => {
    if (vm.page === "map") return mapNodes(vm, lang, ui, actions);
    return messageNodes(vm, lang);
  });
}

/**
 * Mark `root` as holding something other than a drawn page (the Workers page builds its own children), so
 * the next renderMain of a page it had drawn before cannot mistake the stale DOM for its own.
 */
export function claim(root, marker) {
  signatures.set(root, marker);
}

/** Put the focus on a worker card (the browser scrolls it into view); false when it is not drawn. */
export function focusCard(root, runId) {
  for (const node of root.querySelectorAll("[data-fk]")) {
    const key = node.getAttribute("data-fk");
    if (key === `card:${runId}` || key === `row:${runId}`) {
      node.focus();
      return true;
    }
  }
  return false;
}

/** Select the copied-reference text of an item (the fallback when the clipboard refuses). */
export function selectRefText(root, itemId) {
  for (const node of root.querySelectorAll("[data-ref]")) {
    if (node.getAttribute("data-ref") !== itemId) continue;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }
  return false;
}

// ===== the floating scroll thumb =====

const THUMB_HIDE_MS = 1000;
/** Within this many pixels of a scroll box's right edge the thumb wakes up (wider, draggable). */
const THUMB_EDGE_PX = 14;

/** Every thumb made, so one call can place them all again when the page changed under them. */
const thumbs = new Set();

/** Place every thumb once more (the page switched, a list was swapped, the detail opened or closed): a thumb follows its box. */
export function placeThumbs() {
  for (const place of thumbs) place();
}

/**
 * A thin floating scroll thumb for one scroll box — the native scrollbar is hidden everywhere and takes no
 * room. The thumb sits on the page body at the box's right edge: shown (data-show) while the box scrolls and
 * faded 1 s after the last scroll; within 14px of the right edge it widens (data-hot: the CSS scales it from its
 * right edge, so it grows toward the page and nothing reflows) and can be dragged (data-drag). State is data-* attributes, the fade and the width are CSS transitions, the place is written
 * straight from the scroll event, and a drag sets scrollTop directly: no scripted motion.
 *
 * The thumb is not "the empty page": a click that ends a drag lands on it and must not close the open run
 * (data-keep). A drag the system takes away (pointercancel, the capture lost) ends like a release, and a
 * pointer that leaves the box hides the thumb again after the same second.
 */
export function thinThumb(box) {
  const thumb = h("div", { class: "sthumb", "aria-hidden": "true", "data-keep": true });
  document.body.append(thumb);
  let hideTimer = null;
  let drag = null;
  let length = 0;
  const flag = (name, on) => {
    if (on) thumb.setAttribute(name, "");
    else thumb.removeAttribute(name);
  };
  const place = () => {
    const rect = box.getBoundingClientRect();
    const total = box.scrollHeight;
    const visible = box.clientHeight;
    if (total <= visible + 2 || rect.width === 0) {
      thumb.style.display = "none";
      return false;
    }
    thumb.style.display = "";
    length = Math.max(28, (visible * visible) / total);
    thumb.style.height = `${length}px`;
    thumb.style.top = `${rect.top + (visible - length) * (box.scrollTop / (total - visible))}px`;
    thumb.style.left = `${rect.right - 5}px`;
    return true;
  };
  // One second after the last sign of life the thumb fades — unless it is held (dragged, or the pointer is on it).
  const fadeLater = () => {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (drag === null && !thumb.hasAttribute("data-hot")) flag("data-show", false);
    }, THUMB_HIDE_MS);
  };
  const flash = () => {
    if (!place()) return;
    flag("data-show", true);
    fadeLater();
  };
  box.addEventListener("scroll", flash, { passive: true });
  box.addEventListener("mousemove", (event) => {
    const near = box.getBoundingClientRect().right - event.clientX < THUMB_EDGE_PX;
    flag("data-hot", near);
    if (near) flash();
  });
  const calm = () => {
    if (drag !== null) return;
    flag("data-hot", false);
    fadeLater();
  };
  box.addEventListener("mouseleave", calm);
  thumb.addEventListener("mouseleave", calm);
  thumb.addEventListener("pointerdown", (event) => {
    drag = { y: event.clientY, top: box.scrollTop };
    flag("data-drag", true);
    if (typeof thumb.setPointerCapture === "function") thumb.setPointerCapture(event.pointerId);
  });
  thumb.addEventListener("pointermove", (event) => {
    if (drag === null) return;
    const ratio = (box.scrollHeight - box.clientHeight) / (box.clientHeight - length);
    box.scrollTop = drag.top + (event.clientY - drag.y) * ratio;
  });
  const release = () => {
    if (drag === null) return;
    drag = null;
    flag("data-drag", false);
    flag("data-hot", false);
    flash();
  };
  thumb.addEventListener("pointerup", release);
  thumb.addEventListener("pointercancel", release);
  thumb.addEventListener("lostpointercapture", release);
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("resize", place);
  thumbs.add(place);
  place();
  return thumb;
}
