// src/owner-dashboard/v2/markdown.js
//
// The smallest Markdown the dashboard needs, built as DOM nodes — never as markup text. Pure: no
// document, no window; the caller hands in its node builder (views.js's h), so the same code builds
// real nodes in the page and fake ones in a test.
//
// Known: # ## ### headings, paragraphs, - / * lists, 1. lists, > quotes, ``` code blocks, | tables
// (with their rule line), **bold**, `inline code`, and [text](http(s)://…) links. Everything else is
// shown as the words it is: markup characters are text, four hashes are text, a lone pipe line is
// text, a link to anything but http(s) is text. Nothing inside backticks is formatted.
//
// Lines of one paragraph (or quote) keep their line breaks — the CSS draws them (pre-line): a worker's
// plain lines are not run together.

const FENCE = /^```/;
const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*]\s+/;
const NUMBERED = /^\s*\d+\.\s+/;
const QUOTE = /^>\s?/;
const TABLE_ROW = /^\s*\|/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
// Bold, then a link whose address starts with the http or https scheme and nothing else.
const INLINE = /\*\*([^*]+)\*\*|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
const BOLD_ONLY = /\*\*([^*]+)\*\*/g;

/** Inline nodes of one text with no code span in it: bold and links; the rest is text. */
function formatPlain(text, h, withLinks) {
  const out = [];
  const pattern = withLinks ? INLINE : BOLD_ONLY;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) out.push(text.slice(last, match.index));
    if (match[1] !== undefined) out.push(h("b", null, match[1]));
    else out.push(h("a", { href: match[3], target: "_blank", rel: "noopener noreferrer" }, formatPlain(match[2], h, false)));
    last = match.index + match[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** Inline nodes of one line: inline code is cut out first, so nothing inside backticks is formatted. */
function inline(text, h) {
  return text.split(/(`[^`]+`)/).flatMap((part) => (/^`[^`]+`$/.test(part) ? [h("code", null, part.slice(1, -1))] : formatPlain(part, h, true)));
}

const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
const isTableStart = (lines, i) => TABLE_ROW.test(lines[i]) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]);
/** Does this line open a block of its own (so a paragraph stops before it)? */
const opensBlock = (lines, i) => FENCE.test(lines[i]) || HEADING.test(lines[i]) || BULLET.test(lines[i]) || NUMBERED.test(lines[i]) || QUOTE.test(lines[i]) || isTableStart(lines, i);

function table(lines, start, h) {
  const head = cellsOf(lines[start]);
  let i = start + 2;
  const body = [];
  while (i < lines.length && TABLE_ROW.test(lines[i])) body.push(cellsOf(lines[i++]));
  const node = h(
    "div",
    { class: "md-scroll" },
    h(
      "table",
      null,
      h("thead", null, h("tr", null, head.map((cell) => h("th", null, inline(cell, h))))),
      h("tbody", null, body.map((row) => h("tr", null, row.map((cell) => h("td", null, inline(cell, h)))))),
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
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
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
      blocks.push(h("pre", null, h("code", null, body.join("\n"))));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      blocks.push(h(`h${heading[1].length}`, null, inline(heading[2], h)));
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const built = table(lines, i, h);
      blocks.push(built.node);
      i = built.next;
      continue;
    }
    if (BULLET.test(line) || NUMBERED.test(line)) {
      const ordered = NUMBERED.test(line) && !BULLET.test(line);
      const marker = ordered ? NUMBERED : BULLET;
      const items = [];
      while (i < lines.length && marker.test(lines[i])) items.push(h("li", null, inline(lines[i++].replace(marker, ""), h)));
      blocks.push(h(ordered ? "ol" : "ul", null, items));
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = [];
      while (i < lines.length && QUOTE.test(lines[i])) quoted.push(lines[i++].replace(QUOTE, ""));
      blocks.push(h("blockquote", null, inline(quoted.join("\n"), h)));
      continue;
    }
    // A paragraph takes its first line whatever it looks like (so nothing can stall), then every
    // following line up to a blank one or the start of another block.
    const para = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !opensBlock(lines, i)) para.push(lines[i++]);
    blocks.push(h("p", null, inline(para.join("\n"), h)));
  }
  return h("div", { class: "md" }, blocks);
}
