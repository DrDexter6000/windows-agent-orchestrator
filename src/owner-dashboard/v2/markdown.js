// src/owner-dashboard/v2/markdown.js
//
// The smallest Markdown the dashboard needs, built as DOM nodes — never as markup text. Pure: no
// document, no window; the caller hands in its node builder (views.js's h), so the same code builds
// real nodes in the page and fake ones in a test.
//
// Known: # ## ### headings, paragraphs, - / * lists, 1. lists, > quotes, ``` code blocks, | tables
// (with their rule line), **bold** (which may wrap `inline code`), `inline code`, and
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

const FENCE = /^```/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*\d+\.\s+/;
const QUOTE = /^>\s?/;
const TABLE_ROW = /^\s*\|/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Columns drawn per table row; a longer row keeps its rest as plain text in the last cell. */
export const MAX_CELLS = 32;
/** Nodes built per render; past it the rest of the text is shown as plain text. */
export const MAX_NODES = 5000;

/** The address's scheme, tried at one place only (sticky: it never searches ahead). */
const SCHEME = /https?:\/\//y;

const STAR = 42;
const OPEN = 91;
const CLOSE = 93;
const TICK = 96;

/** Every index of `char` in `text`, ascending (one pass). */
function positionsOf(text, test) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) if (test(text.charCodeAt(i))) out.push(i);
  return out;
}

const isStop = (code) => code === 41 /* ) */ || code === 32 || (code >= 9 && code <= 13) || code === 160 || code === 0xfeff || code === 0x2028 || code === 0x2029 || (code >= 0x2000 && code <= 0x200a) || code === 0x1680 || code === 0x202f || code === 0x205f || code === 0x3000;

/**
 * Inline nodes of one text with no code span in it: bold and links; the rest is text. One pass: the "]" and the
 * ")"-or-space positions are listed once and walked with a pointer each, so a "[" costs O(1) however far away its
 * "]" (or the end of its address) is.
 */
function formatPlain(text, ctx, withLinks) {
  const out = [];
  const n = text.length;
  const closes = withLinks ? positionsOf(text, (code) => code === CLOSE) : [];
  const stops = withLinks ? positionsOf(text, isStop) : [];
  let closeAt = 0;
  let stopAt = 0;
  let plainFrom = 0;
  let i = 0;
  const flush = (end) => {
    if (end > plainFrom) out.push(text.slice(plainFrom, end));
  };
  while (i < n && ctx.left > 0) {
    const code = text.charCodeAt(i);
    if (code === STAR && text.charCodeAt(i + 1) === STAR) {
      // **bold**: at least one character that is not a star, then two stars.
      let k = i + 2;
      while (k < n && text.charCodeAt(k) !== STAR) k += 1;
      if (k > i + 2 && text.charCodeAt(k + 1) === STAR && k < n) {
        flush(i);
        out.push(ctx.make("b", null, text.slice(i + 2, k)));
        i = k + 2;
        plainFrom = i;
        continue;
      }
    } else if (code === OPEN && withLinks) {
      while (closeAt < closes.length && closes[closeAt] <= i) closeAt += 1;
      const close = closes[closeAt];
      // [label](address): a label of at least one character with no "]" in it, then "(" and an http(s) address
      // of at least one character with no ")" or space in it, then ")".
      if (close !== undefined && close > i + 1 && text.charCodeAt(close + 1) === 40) {
        const from = close + 2;
        SCHEME.lastIndex = from;
        const scheme = SCHEME.exec(text)?.[0].length ?? 0;
        if (scheme > 0) {
          while (stopAt < stops.length && stops[stopAt] < from + scheme) stopAt += 1;
          const stop = stopAt < stops.length ? stops[stopAt] : n;
          if (stop > from + scheme && text.charCodeAt(stop) === 41) {
            flush(i);
            out.push(ctx.make("a", { href: text.slice(from, stop), target: "_blank", rel: "noopener noreferrer" }, formatPlain(text.slice(i + 1, close), ctx, false)));
            i = stop + 1;
            plainFrom = i;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  flush(n);
  return out;
}

/** Where the bold opened at `i` closes (the index of the closing "**"), or null: the first "**" after
 * it, skipping the code spans that belong to the bold; a single star closes nothing and an empty bold
 * is no bold (both as before). */
function boldCloseSkippingCode(text, i) {
  const n = text.length;
  let k = i + 2;
  while (k < n) {
    const code = text.charCodeAt(k);
    if (code === STAR) return k > i + 2 && text.charCodeAt(k + 1) === STAR ? k : null;
    if (code === TICK) {
      const end = text.indexOf("`", k + 1);
      if (end === -1) {
        k += 1;
        continue;
      }
      k = end + 1;
      continue;
    }
    k += 1;
  }
  return null;
}

/** The children of one bold: its code spans are code, the rest is the text it is (a link inside a
 * bold stays text, as before). */
function boldChildren(text, ctx) {
  const out = [];
  let plainFrom = 0;
  let i = 0;
  while (i < text.length && ctx.left > 0) {
    if (text.charCodeAt(i) === TICK) {
      const end = text.indexOf("`", i + 1);
      if (end >= i + 2) {
        if (i > plainFrom) out.push(text.slice(plainFrom, i));
        out.push(ctx.make("code", null, text.slice(i + 1, end)));
        i = end + 1;
        plainFrom = i;
        continue;
      }
    }
    i += 1;
  }
  if (text.length > plainFrom) out.push(text.slice(plainFrom));
  return out;
}

/** The plain pass: inline code is cut out first (nothing inside backticks is formatted), then bold
 * and links in what is left around the code. */
function plainWithCode(text, ctx) {
  return text.split(/(`[^`]+`)/).flatMap((part) => (/^`[^`]+`$/.test(part) ? [ctx.make("code", null, part.slice(1, -1))] : formatPlain(part, ctx, true)));
}

/** Inline nodes of one line: a bold may wrap inline code, so bold is looked for first — whichever of
 * "**", a code span or a link-shaped "[" starts first wins, and the rest is handed to the plain pass
 * whole (nothing inside backticks is formatted). One pass: each "[" walks a shared "]" pointer, and
 * the ")" search for a far "]" is done once and remembered. */
function inline(text, ctx) {
  const out = [];
  const n = text.length;
  const closes = positionsOf(text, (code) => code === CLOSE);
  let closeAt = 0;
  let parenOf = -1;
  let parenAt = -1;
  let plainFrom = 0;
  let i = 0;
  const flush = (end) => {
    if (end > plainFrom) out.push(...plainWithCode(text.slice(plainFrom, end), ctx));
  };
  while (i < n && ctx.left > 0) {
    const code = text.charCodeAt(i);
    if (code === STAR && text.charCodeAt(i + 1) === STAR) {
      const close = boldCloseSkippingCode(text, i);
      if (close !== null) {
        flush(i);
        out.push(ctx.make("b", null, boldChildren(text.slice(i + 2, close), ctx)));
        i = close + 2;
        plainFrom = i;
        continue;
      }
    } else if (code === TICK) {
      // A code span stays whole for the plain pass: jump past it, so a "**" inside it is never
      // taken as bold.
      const end = text.indexOf("`", i + 1);
      if (end >= i + 2) {
        i = end + 1;
        continue;
      }
    } else if (code === OPEN) {
      // A bracket that looks like a link is left whole for the plain pass too, so a bold in a label
      // stays inside the link.
      while (closeAt < closes.length && closes[closeAt] <= i) closeAt += 1;
      const j = closes[closeAt];
      if (j !== undefined && text.charCodeAt(j + 1) === 40) {
        if (parenOf !== j) {
          parenOf = j;
          parenAt = text.indexOf(")", j + 1);
        }
        if (parenAt !== -1) {
          i = parenAt + 1;
          continue;
        }
      }
    }
    i += 1;
  }
  flush(n);
  return out;
}

const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
const isTableStart = (lines, i) => TABLE_ROW.test(lines[i]) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]);
/** Does this line open a block of its own (so a paragraph stops before it)? */
const opensBlock = (lines, i) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || BULLET.test(lines[i]) || NUMBERED.test(lines[i]) || QUOTE.test(lines[i]) || isTableStart(lines, i);

/** The cells of a row, at most MAX_CELLS: the rest of a longer row is ONE last cell of plain text. */
function cappedCells(line) {
  const cells = cellsOf(line);
  if (cells.length <= MAX_CELLS) return cells.map((text) => ({ text, plain: false }));
  return [...cells.slice(0, MAX_CELLS - 1).map((text) => ({ text, plain: false })), { text: cells.slice(MAX_CELLS - 1).join(" | "), plain: true }];
}

const cellNode = (tag, cell, ctx) => ctx.make(tag, null, cell.plain ? [cell.text] : inline(cell.text, ctx));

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
    if (FENCE.test(line)) {
      const body = [];
      i += 1;
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
      i += 1;
      blocks.push(ctx.make("pre", null, ctx.make("code", null, body.join("\n"))));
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
