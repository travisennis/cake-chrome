// A deliberately small Markdown renderer for assistant messages.
//
// Model output is untrusted. This renderer never passes input through as HTML:
// text is escaped, raw HTML is shown literally, and the only tags it emits are
// the fixed set in this file. Links are limited to http, https, and mailto.
// Images are rendered as links, never fetched or embedded.

const ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const INLINE_SPECIAL = new Set(["\\", "`", "<", "[", "!", "*", "_", "~", "\n"]);
const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ESCAPES[character]);
}

export function safeUrl(value) {
  const raw = String(value ?? "").trim();
  if (!raw) {
    return "";
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return "";
  }
  if (!SAFE_PROTOCOLS.has(url.protocol)) {
    return "";
  }
  if ((url.protocol === "http:" || url.protocol === "https:") && !url.hostname) {
    return "";
  }
  return raw;
}

export function renderMarkdown(source) {
  const text = String(source ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) {
    return "";
  }
  return renderBlocks(text.split("\n"), 0);
}

function renderBlocks(lines, depth) {
  if (depth > 24) {
    return `<p>${renderInline(lines.join("\n"), 0)}</p>`;
  }

  const html = [];
  let index = 0;
  while (index < lines.length) {
    if (isBlank(lines[index])) {
      index += 1;
      continue;
    }

    const fence = parseFence(lines[index]);
    if (fence) {
      const code = [];
      let cursor = index + 1;
      while (cursor < lines.length && !isFenceClose(lines[cursor], fence)) {
        code.push(lines[cursor]);
        cursor += 1;
      }
      if (cursor < lines.length) {
        cursor += 1;
      }
      html.push(renderCodeBlock(code.join("\n"), fence.info));
      index = cursor;
      continue;
    }

    const heading = parseHeading(lines[index]);
    if (heading) {
      html.push(`<h${heading.level}>${renderInline(heading.content, 0)}</h${heading.level}>`);
      index += 1;
      continue;
    }

    if (isThematicBreak(lines[index])) {
      html.push("<hr>");
      index += 1;
      continue;
    }

    if (/^ {0,3}>/.test(lines[index])) {
      const quote = [];
      let cursor = index;
      while (cursor < lines.length) {
        const match = /^ {0,3}> ?(.*)$/.exec(lines[cursor]);
        if (!match) {
          break;
        }
        quote.push(match[1]);
        cursor += 1;
      }
      html.push(`<blockquote>${renderBlocks(quote, depth + 1)}</blockquote>`);
      index = cursor;
      continue;
    }

    const table = parseTable(lines, index);
    if (table) {
      html.push(renderTable(table));
      index = table.next;
      continue;
    }

    const listItem = parseListItem(lines[index]);
    if (listItem) {
      const list = renderList(lines, index, listItem, depth);
      html.push(list.html);
      index = list.next;
      continue;
    }

    let cursor = index + 1;
    while (cursor < lines.length && !isBlank(lines[cursor]) && !startsBlock(lines, cursor)) {
      cursor += 1;
    }
    html.push(`<p>${renderInline(lines.slice(index, cursor).join("\n"), 0)}</p>`);
    index = cursor;
  }
  return html.join("");
}

function startsBlock(lines, index) {
  return Boolean(
    parseFence(lines[index]) ||
      parseHeading(lines[index]) ||
      isThematicBreak(lines[index]) ||
      /^ {0,3}>/.test(lines[index]) ||
      parseListItem(lines[index]) ||
      parseTable(lines, index),
  );
}

function isBlank(line) {
  return !String(line || "").trim();
}

function parseFence(line) {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) {
    return null;
  }
  return {
    marker: match[1][0],
    length: match[1].length,
    info: match[2].trim(),
  };
}

function isFenceClose(line, fence) {
  const value = String(line || "").trim();
  if (!value || value[0] !== fence.marker) {
    return false;
  }
  let count = 0;
  while (count < value.length && value[count] === fence.marker) {
    count += 1;
  }
  return count >= fence.length && !value.slice(count).trim();
}

function renderCodeBlock(code, info) {
  const language = String(info || "").split(/\s+/)[0].replace(/[^A-Za-z0-9_+.-]/g, "");
  const label = language ? `<span class="md-code-lang">${escapeHtml(language)}</span>` : "";
  const className = language ? ` class="language-${language}"` : "";
  return `<div class="md-code">${label}<pre><code${className}>${escapeHtml(code)}</code></pre></div>`;
}

function parseHeading(line) {
  const match = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?[ \t]*$/.exec(line);
  if (!match) {
    return null;
  }
  const content = String(match[2] || "").replace(/[ \t]+#+[ \t]*$/, "").trim();
  return {level: match[1].length, content};
}

function isThematicBreak(line) {
  return /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(line);
}

function parseListItem(line) {
  const match = /^([ \t]*)([-+*]|\d{1,9}[.)])([ \t]+)(.*)$/.exec(line);
  if (!match) {
    return null;
  }
  const marker = match[2];
  const ordered = /^\d/.test(marker);
  return {
    indent: indentWidth(match[1]),
    ordered,
    start: ordered ? Number.parseInt(marker, 10) : 1,
    content: match[4],
  };
}

function renderList(lines, start, first, depth) {
  const ordered = first.ordered;
  const tag = ordered ? "ol" : "ul";
  const items = [];
  let index = start;

  while (index < lines.length) {
    const item = parseListItem(lines[index]);
    if (!item || item.indent !== first.indent || item.ordered !== ordered) {
      break;
    }

    const itemLines = [item.content];
    index += 1;
    while (index < lines.length) {
      if (isBlank(lines[index])) {
        let next = index;
        while (next < lines.length && isBlank(lines[next])) {
          next += 1;
        }
        if (next >= lines.length) {
          index = next;
          break;
        }
        const nextItem = parseListItem(lines[next]);
        if ((nextItem && nextItem.indent === first.indent) || indentWidth(lines[next]) > first.indent) {
          itemLines.push("");
          index += 1;
          continue;
        }
        break;
      }

      const nextItem = parseListItem(lines[index]);
      const indentation = indentWidth(lines[index]);
      if ((nextItem && nextItem.indent <= first.indent) || (!nextItem && indentation <= first.indent)) {
        break;
      }
      itemLines.push(stripIndent(lines[index], first.indent + 2));
      index += 1;
    }

    items.push(`<li>${renderBlocks(itemLines, depth + 1)}</li>`);
  }

  const startAttribute = ordered && first.start !== 1 ? ` start="${first.start}"` : "";
  return {
    html: `<${tag}${startAttribute}>${items.join("")}</${tag}>`,
    next: index,
  };
}

function indentWidth(line) {
  let width = 0;
  for (const character of String(line || "")) {
    if (character === " ") {
      width += 1;
    } else if (character === "\t") {
      width += 4;
    } else {
      break;
    }
  }
  return width;
}

function stripIndent(line, width) {
  let removed = 0;
  let index = 0;
  while (index < line.length && removed < width) {
    if (line[index] === " ") {
      removed += 1;
    } else if (line[index] === "\t") {
      removed += 4;
    } else {
      break;
    }
    index += 1;
  }
  return line.slice(index);
}

function parseTable(lines, index) {
  if (index + 1 >= lines.length || !lines[index].includes("|")) {
    return null;
  }
  const header = splitTableRow(lines[index]);
  const separator = splitTableRow(lines[index + 1]);
  if (header.length < 2 || separator.length !== header.length) {
    return null;
  }

  const alignments = [];
  for (const cell of separator) {
    if (!/^:?-{3,}:?$/.test(cell.trim())) {
      return null;
    }
    const value = cell.trim();
    if (value.startsWith(":") && value.endsWith(":")) {
      alignments.push("center");
    } else if (value.endsWith(":")) {
      alignments.push("right");
    } else if (value.startsWith(":")) {
      alignments.push("left");
    } else {
      alignments.push("");
    }
  }

  const rows = [];
  let cursor = index + 2;
  while (cursor < lines.length && !isBlank(lines[cursor]) && lines[cursor].includes("|")) {
    rows.push(splitTableRow(lines[cursor]));
    cursor += 1;
  }
  return {header, alignments, rows, next: cursor};
}

function splitTableRow(line) {
  let value = String(line || "").trim();
  if (value.startsWith("|")) {
    value = value.slice(1);
  }
  if (value.endsWith("|") && !value.endsWith("\\|")) {
    value = value.slice(0, -1);
  }

  const cells = [];
  let current = "";
  let escaped = false;
  for (const character of value) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      current += character;
      continue;
    }
    if (character === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function renderTable(table) {
  const cell = (tag, value, alignment) => {
    const className = alignment ? ` class="md-align-${alignment}"` : "";
    return `<${tag}${className}>${renderInline(value, 0)}</${tag}>`;
  };
  const head = table.header
    .map((value, index) => cell("th", value, table.alignments[index]))
    .join("");
  const body = table.rows
    .map((row) => {
      const values = table.header.map((_, index) => row[index] || "");
      return `<tr>${values.map((value, index) => cell("td", value, table.alignments[index])).join("")}</tr>`;
    })
    .join("");
  return `<div class="md-table"><table><thead><tr>${head}</tr></thead>${
    body ? `<tbody>${body}</tbody>` : ""
  }</table></div>`;
}

function renderInline(text, depth, budget) {
  const state = budget || {remaining: Math.max(256, text.length * 12)};
  if (depth > 24 || state.remaining <= 0) {
    return escapeHtml(text);
  }
  state.remaining -= 1;

  let html = "";
  let index = 0;
  while (index < text.length) {
    const character = text[index];

    if (character === "\\") {
      const next = text[index + 1];
      if (next && /[\\`*{}\[\]()#+\-.!_>~|]/.test(next)) {
        html += escapeHtml(next);
        index += 2;
      } else {
        html += "\\";
        index += 1;
      }
      continue;
    }

    if (character === "`") {
      const run = countRun(text, index, "`");
      const close = findCodeClose(text, index + run, run);
      if (close >= 0) {
        let code = text.slice(index + run, close).replace(/\n/g, " ");
        if (code.startsWith(" ") && code.endsWith(" ") && code.trim()) {
          code = code.slice(1, -1);
        }
        html += `<code>${escapeHtml(code)}</code>`;
        index = close + run;
        continue;
      }
      html += escapeHtml(text.slice(index, index + run));
      index += run;
      continue;
    }

    if (character === "<") {
      const close = text.indexOf(">", index + 1);
      if (close > index) {
        const target = text.slice(index + 1, close).trim();
        if (/^(?:https?:|mailto:)/i.test(target) && safeUrl(target)) {
          const label = /^mailto:/i.test(target) ? target.slice(7) : target;
          html += renderLink(label, target, "", false, depth, state);
          index = close + 1;
          continue;
        }
      }
      html += "&lt;";
      index += 1;
      continue;
    }

    if (character === "[" || (character === "!" && text[index + 1] === "[")) {
      const link = parseLink(text, index);
      if (link) {
        html += renderLink(link.label, link.url, link.title, link.image, depth, state);
        index = link.end;
        continue;
      }
      html += escapeHtml(character);
      index += 1;
      continue;
    }

    if (character === "*" || character === "_" || character === "~") {
      const emphasis = parseEmphasis(text, index, depth, state);
      if (emphasis) {
        html += emphasis.html;
        index = emphasis.end;
        continue;
      }
      html += escapeHtml(character);
      index += 1;
      continue;
    }

    if (character === "!") {
      html += "!";
      index += 1;
      continue;
    }

    if (character === "\n") {
      html += "<br>";
      index += 1;
      continue;
    }

    const start = index;
    while (index < text.length && !INLINE_SPECIAL.has(text[index])) {
      index += 1;
    }
    html += escapeHtml(text.slice(start, index));
  }
  return html;
}

function parseEmphasis(text, start, depth, budget) {
  const character = text[start];
  if (character === "~" && text[start + 1] !== "~") {
    return null;
  }

  let run = 1;
  if (text[start + 1] === character) {
    run = text[start + 2] === character ? 3 : 2;
  }
  if (character === "_" && isWordCharacter(text[start - 1])) {
    return null;
  }

  if (run === 3) {
    const delimiter = character.repeat(3);
    const close = findDelimiter(text, delimiter, start + 3);
    if (close > start + 3) {
      return {
        html: `<strong><em>${renderInline(text.slice(start + 3, close), depth + 1, budget)}</em></strong>`,
        end: close + 3,
      };
    }
  }

  if (run >= 2) {
    const delimiter = character.repeat(2);
    const close = findDelimiter(text, delimiter, start + 2);
    if (
      close > start + 2 &&
      (character !== "_" || !isWordCharacter(text[close + 2]))
    ) {
      const tag = character === "~" ? "del" : "strong";
      return {
        html: `<${tag}>${renderInline(text.slice(start + 2, close), depth + 1, budget)}</${tag}>`,
        end: close + 2,
      };
    }
  }

  if (character === "~") {
    return null;
  }

  const close = findSingleDelimiter(text, character, start + 1);
  if (close > start + 1 && (character !== "_" || !isWordCharacter(text[close + 1]))) {
    return {
      html: `<em>${renderInline(text.slice(start + 1, close), depth + 1, budget)}</em>`,
      end: close + 1,
    };
  }
  return null;
}

function parseLink(text, start) {
  const image = text[start] === "!";
  const open = image ? start + 1 : start;
  if (text[open] !== "[") {
    return null;
  }
  const close = findClosingBracket(text, open);
  if (close < 0 || text[close + 1] !== "(") {
    return null;
  }

  let depth = 0;
  let quote = "";
  for (let index = close + 2; index < text.length; index += 1) {
    const character = text[index];
    if (isEscaped(text, index)) {
      continue;
    }
    if (quote) {
      if (character === quote) {
        quote = "";
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "(") {
      depth += 1;
      continue;
    }
    if (character === ")") {
      if (depth === 0) {
        const destination = splitDestination(text.slice(close + 2, index));
        if (!destination.url) {
          return null;
        }
        return {
          label: text.slice(open + 1, close),
          url: destination.url,
          title: destination.title,
          image,
          end: index + 1,
        };
      }
      depth -= 1;
    }
  }
  return null;
}

function findClosingBracket(text, open) {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (isEscaped(text, index)) {
      continue;
    }
    if (text[index] === "[") {
      depth += 1;
    } else if (text[index] === "]") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

function splitDestination(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return {url: "", title: ""};
  }
  if (raw.startsWith("<")) {
    const close = raw.indexOf(">");
    if (close > 0) {
      return {
        url: unescapeDestination(raw.slice(1, close).trim()),
        title: unwrapTitle(raw.slice(close + 1).trim()),
      };
    }
  }
  const match = /^(\S+)(?:\s+(?:"([^"]*)"|'([^']*)'|\(([^)]*)\)))?\s*$/.exec(raw);
  if (!match) {
    return {url: unescapeDestination(raw), title: ""};
  }
  return {
    url: unescapeDestination(match[1]),
    title: match[2] ?? match[3] ?? match[4] ?? "",
  };
}

function unescapeDestination(value) {
  return String(value || "").replace(/\\([\\()])/g, "$1");
}

function unwrapTitle(value) {
  const raw = String(value || "").trim();
  if (!raw) {
    return "";
  }
  if (
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'")) ||
    (raw.startsWith("(") && raw.endsWith(")"))
  ) {
    return raw.slice(1, -1);
  }
  return raw;
}

function renderLink(label, url, title, image, depth, budget) {
  const href = safeUrl(url);
  const text = label ? renderInline(label, depth + 1, budget) : escapeHtml(url);
  if (!href) {
    return image ? `<span class="md-image">${escapeHtml(label || url)}</span>` : text;
  }
  const className = image ? ' class="md-image-link"' : "";
  const titleAttribute = title ? ` title="${escapeHtml(title)}"` : "";
  return `<a${className} href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${titleAttribute}>${text}</a>`;
}

function countRun(text, start, character) {
  let count = 0;
  while (text[start + count] === character) {
    count += 1;
  }
  return count;
}

function findCodeClose(text, start, run) {
  let index = text.indexOf("`", start);
  while (index >= 0) {
    const count = countRun(text, index, "`");
    if (count === run) {
      return index;
    }
    index = text.indexOf("`", index + count);
  }
  return -1;
}

function findDelimiter(text, delimiter, start) {
  let index = text.indexOf(delimiter, start);
  while (index >= 0) {
    if (!isEscaped(text, index)) {
      return index;
    }
    index = text.indexOf(delimiter, index + delimiter.length);
  }
  return -1;
}

function findSingleDelimiter(text, character, start) {
  let index = text.indexOf(character, start);
  while (index >= 0) {
    if (
      !isEscaped(text, index) &&
      text[index - 1] !== character &&
      text[index + 1] !== character
    ) {
      return index;
    }
    index = text.indexOf(character, index + 1);
  }
  return -1;
}

function isEscaped(text, index) {
  let slashes = 0;
  for (let cursor = index - 1; cursor >= 0 && text[cursor] === "\\"; cursor -= 1) {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function isWordCharacter(value) {
  return Boolean(value && /[A-Za-z0-9]/.test(value));
}
