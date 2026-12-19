// src/owner-dashboard/v2/markdown.js
//
// The smallest Markdown the dashboard needs, built as DOM nodes — never as markup text. Pure: no
// document, no window; the caller hands in its node builder (views.js's h), so the same code builds
// real nodes in the page and fake ones in a test.
//
// Known: # ## ### headings, paragraphs, - / * lists, 1. lists, > quotes, ``` code blocks, | tables
// (with their rule line), a --- line, **bold** (which may wrap `inline code`), `inline code`, and
// [text](http(s)://…) links. Everything else is shown as the words it is: markup characters are
// text, four hashes are text, a lone pipe line is text, a link to anything but http(s) is text.
// Nothing inside backticks is formatted.
//
// Lines of one paragraph (or quote) keep their line breaks — the CSS draws them (pre-line): a worker's
// plain lines are not run together.
//
// The text is a worker's: it can be anything, up to the brief's 64K. So the work is linear in the text's length
// (the link scan walks the text once — a "[" whose "]" is far away is not searched again from every "["), and
// bounded in what it builds: at most MAX_CELLS columns in a table row (the rest of the row is shown as plain
// text in the last cell) and at most MAX_NODES nodes in all — when the budget is spent the rest of the text
// is shown as plain text, nothing is lost.

/** A fence line: backticks and at most a language word after them; text with its own backticks is no fence. */
const FENCE = /^(`{3,})[^`]*$/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*\d+\.\s+/;
const QUOTE = /^>\s?/;
const RULE = /^\s*-{3,}\s*$/;
const TABLE_ROW = /^\s*\|/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Columns drawn per table row; a longer row keeps its rest as plain text in the last cell. */
export const MAX_CELLS = 32;
/** Nodes built per render; past it the rest of the text is shown as plain text. */
export const MAX_NODES = 5000;

/** The address's scheme, tried at one place only (sticky: it never searches ahead). */
const SCHEME = /https?:\/\//y;

/** An inline code span: anything but a backtick between two of them. */
const CODE = /`[^`]+`/g;

const STAR = 42;
const OPEN = 91;
const CLOSE = 93;
const TICK = 96;

const isStop = (code) => code === 41 /* ) */ || code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 0xfeff || code === 0x2028 || code === 0x2029 || (code >= 0x2000 && code <= 0x200a) || code === 0x1680 || code === 0x202f || code === 0x205f || code === 0x3000;

/**
 * Inline nodes of one text: code spans, bold (which may hold code spans) and links; the rest is text. One pass:
 * the code spans, the "]" and the ends an address can have are listed once and walked with a pointer each, so a
 * "[" costs O(1) however far away its "]" (or the end of its address) is. Nothing inside a code span opens,
 * closes or ends anything.
 */
function inline(text, ctx, withLinks = true, withBold = true) {
  const out = [];
  const n = text.length;
  const codeEnd = new Map();
  for (const span of text.matchAll(CODE)) codeEnd.set(span.index, span.index + span[0].length);
  const closes = [];
  const stops = [];
  for (let at = 0; withLinks && at < n; at += 1) {
    const code = text.charCodeAt(at);
    if (code === CLOSE) closes.push(at);
    else if (isStop(code)) stops.push(at);
    else if (code === TICK && codeEnd.has(at)) {
      stops.push(at);
      at = codeEnd.get(at) - 1;
    }
  }
  let closeAt = 0;
  let stopAt = 0;
  let plainFrom = 0;
  let i = 0;
  // Everything before `i` is drawn: the text since the last node, then `node`; reading goes on at `next`.
  const take = (node, next) => {
    if (i > plainFrom) out.push(text.slice(plainFrom, i));
    out.push(node);
    i = next;
    plainFrom = next;
  };
  while (i < n && ctx.left > 0) {
    const code = text.charCodeAt(i);
    if (code === TICK && codeEnd.has(i)) {
      const end = codeEnd.get(i);
      take(ctx.make("code", null, text.slice(i + 1, end - 1)), end);
      continue;
    }
    if (code === STAR && withBold && text.charCodeAt(i + 1) === STAR) {
      // **bold**: at least one character, no star outside its code spans, then two stars.
      let k = i + 2;
      while (k < n && text.charCodeAt(k) !== STAR) k = codeEnd.get(k) ?? k + 1;
      if (k > i + 2 && k < n && text.charCodeAt(k + 1) === STAR) {
        take(ctx.make("b", null, inline(text.slice(i + 2, k), ctx, false, false)), k + 2);
        continue;
      }
    } else if (code === OPEN && withLinks) {
      while (closeAt < closes.length && closes[closeAt] <= i) closeAt += 1;
      const close = closes[closeAt];
      // [label](address): a label of at least one character with no "]" in it, then "(" and an http(s) address
      // of at least one character with no ")", space or code span in it, then ")".
      if (close !== undefined && close > i + 1 && text.charCodeAt(close + 1) === 40) {
        const from = close + 2;
        SCHEME.lastIndex = from;
        const scheme = SCHEME.exec(text)?.[0].length ?? 0;
        if (scheme > 0) {
          while (stopAt < stops.length && stops[stopAt] < from + scheme) stopAt += 1;
          const stop = stopAt < stops.length ? stops[stopAt] : n;
          if (stop > from + scheme && text.charCodeAt(stop) === 41) {
            take(ctx.make("a", { href: text.slice(from, stop), target: "_blank", rel: "noopener noreferrer" }, inline(text.slice(i + 1, close), ctx, false)), stop + 1);
            continue;
          }
        }
      }
    }
    i += 1;
  }
  if (n > plainFrom) out.push(text.slice(plainFrom));
  return out;
}

const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
const isTableStart = (lines, i) => TABLE_ROW.test(lines[i]) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]);
/** Does this line open a block of its own (so a paragraph stops before it)? */
const opensBlock = (lines, i) => FENCE.test(lines[i]) || RULE.test(lines[i]) || HEADING.test(lines[i]) || BULLET.test(lines[i]) || NUMBERED.test(lines[i]) || QUOTE.test(lines[i]) || isTableStart(lines, i);

/** The cells of a row, at most MAX_CELLS: the rest of a longer row is ONE last cell of plain text. */
function cappedCells(line) {
  const cells = cellsOf(line);
  if (cells.length <= MAX_CELLS) return cells.map((text) => ({ text, plain: false }));
  return [...cells.slice(0, MAX_CELLS - 1).map((text) => ({ text, plain: false })), { text: cells.slice(MAX_CELLS - 1).join(" | "), plain: true }];
}

/** A cell of more than this many characters keeps a readable width (Chinese breaks after any character). */
const LONG_CELL = 16;
const cellNode = (tag, cell, ctx) => ctx.make(tag, cell.text.length > LONG_CELL ? { class: "md-long" } : null, cell.plain ? [cell.text] : inline(cell.text, ctx));

function table(lines, start, ctx) {
  const head = cappedCells(lines[start]);
  let i = start + 2;
  const rows = [];
  // A row is drawn only while the budget lasts: the rest stays in the text and is shown as it is.
  while (i < lines.length && TABLE_ROW.test(lines[i]) && ctx.left > 0) rows.push(ctx.make("tr", null, cappedCells(lines[i++]).map((cell) => cellNode("td", cell, ctx))));
  const node = ctx.make(
    "div",
    { class: "md-scroll" },
    ctx.make(
      "table",
      null,
      ctx.make("thead", null, ctx.make("tr", null, head.map((cell) => cellNode("th", cell, ctx)))),
      ctx.make("tbody", null, rows),
    ),
  );
  return { node, next: i };
}

/**
 * The block nodes of a Markdown text, one `div.md` around them. `h(tag, props, ...children)` builds a
 * node; a string child is a text node (the only way words reach the page).
 */
export function renderMarkdown(src, h) {
  const lines = String(src ?? "").split("\n").map((line) => line.replace(/\r$/, ""));
  const ctx = {
    left: MAX_NODES,
    // Every node costs one; so does every piece of text handed to it.
    make(tag, props, ...children) {
      this.left -= 1 + children.flat(Infinity).filter((child) => typeof child === "string").length;
      return h(tag, props, ...children);
    },
  };
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    // The budget is spent: the rest of the text is shown as the plain text it is.
    if (ctx.left <= 0) {
      blocks.push(h("p", null, lines.slice(i).join("\n")));
      break;
    }
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence !== null) {
      const body = [];
      const closes = (text) => text.startsWith(fence[1]) && /^`+\s*$/.test(text);
      i += 1;
      while (i < lines.length && !closes(lines[i])) body.push(lines[i++]);
      i += 1;
      blocks.push(ctx.make("pre", null, ctx.make("code", null, body.join("\n"))));
      continue;
    }
    if (RULE.test(line)) {
      blocks.push(ctx.make("hr", null));
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push(ctx.make(`h${heading[1].length}`, null, inline(heading[2], ctx)));
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const built = table(lines, i, ctx);
      blocks.push(built.node);
      i = built.next;
      continue;
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = NUMBERED.test(line) && !BULLET.test(line);
      const marker = ordered ? NUMBERED : BULLET;
      const items = [];
      while (i < lines.length && marker.test(lines[i]) && ctx.left > 0) items.push(ctx.make("li", null, inline(lines[i++].replace(marker, ""), ctx)));
      blocks.push(ctx.make(ordered ? "ol" : "ul", null, items));
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE.test(lines[i])) quoted.push(lines[i++].replace(QUOTE, ""));
      blocks.push(ctx.make("blockquote", null, inline(quoted.join("\n"), ctx)));
      continue;
    }
    // A paragraph takes its first line whatever it looks like (so nothing can stall), then every
    // following line up to a blank one or the start of another block.
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !opensBlock(lines, i)) para.push(lines[i++]);
    blocks.push(ctx.make("p", null, inline(para.join("\n"), ctx)));
  }
  return h("div", { class: "md" }, blocks);
}
