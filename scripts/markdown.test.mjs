import assert from "node:assert/strict";
import test from "node:test";

import {escapeHtml, renderMarkdown, safeUrl} from "../extension/markdown.js";

test("escapes raw HTML and script text", () => {
  const html = renderMarkdown('<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>');
  assert.equal(
    html,
    "<p>&lt;img src=x onerror=&quot;alert(1)&quot;&gt;</p>" +
      "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
  );
  assert.equal(html.includes("<img"), false);
  assert.equal(html.includes("<script"), false);
});

test("renders headings, emphasis, code, and links", () => {
  const html = renderMarkdown(
    "# Title\n\nA **bold** and *italic* with `code` and [link](https://example.com).",
  );
  assert.match(html, /<h1>Title<\/h1>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<em>italic<\/em>/);
  assert.match(html, /<code>code<\/code>/);
  assert.match(
    html,
    /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">link<\/a>/,
  );
});

test("renders fenced code without interpreting its contents", () => {
  const html = renderMarkdown('```js\nconst x = "<x>";\n```');
  assert.equal(
    html,
    '<div class="md-code"><span class="md-code-lang">js</span>' +
      '<pre><code class="language-js">const x = &quot;&lt;x&gt;&quot;;</code></pre></div>',
  );
});

test("rejects unsafe link schemes", () => {
  const html = renderMarkdown("[click](javascript:alert(1)) [data](data:text/html,x)");
  assert.equal(html.includes("href="), false);
  assert.match(html, /click/);
  assert.match(html, /data/);
  assert.equal(safeUrl("javascript:alert(1)"), "");
  assert.equal(safeUrl("data:text/html,x"), "");
  assert.equal(safeUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(safeUrl("mailto:user@example.com"), "mailto:user@example.com");
});

test("escapes HTML in link labels and titles", () => {
  const html = renderMarkdown('[x<img>](https://example.com?a=1&b=2 "a & b")');
  assert.match(html, /x&lt;img&gt;/);
  assert.equal(html.includes("<img"), false);
  assert.equal(html.includes('href="https://example.com?a=1&amp;b=2"'), true);
  assert.equal(html.includes('title="a &amp; b"'), true);
});

test("renders lists, nested lists, and ordered starts", () => {
  const html = renderMarkdown("- one\n  - two\n\n3. three\n4. four");
  assert.match(html, /<ul><li><p>one<\/p><ul><li><p>two<\/p><\/li><\/ul><\/li><\/ul>/);
  assert.match(html, /<ol start="3"><li><p>three<\/p><\/li><li><p>four<\/p><\/li><\/ol>/);
});

test("renders blockquotes, rules, and tables", () => {
  const html = renderMarkdown(
    "> quote\n\n---\n\n| Left | Center | Right |\n| :--- | :---: | ---: |\n| a | b | c |",
  );
  assert.match(html, /<blockquote><p>quote<\/p><\/blockquote>/);
  assert.match(html, /<hr>/);
  assert.match(html, /<table>/);
  assert.match(html, /class="md-align-left"/);
  assert.match(html, /class="md-align-center"/);
  assert.match(html, /class="md-align-right"/);
});

test("renders line breaks and escaped Markdown characters", () => {
  const html = renderMarkdown("first\nsecond\n\n\\*literal\\*");
  assert.equal(html, "<p>first<br>second</p><p>*literal*</p>");
});

test("leaves malformed links and brackets literal", () => {
  assert.equal(renderMarkdown("[unclosed"), "<p>[unclosed</p>");
  assert.equal(renderMarkdown("[label]("), "<p>[label](</p>");
  assert.equal(renderMarkdown("![alt]("), "<p>![alt](</p>");
});

test("does not emit tags outside its fixed set", () => {
  const html = renderMarkdown(
    '<svg onload="alert(1)">x</svg> **bold** [x](https://e.test) `code`\n\n```html\n<b>x</b>\n```',
  );
  const tags = [...html.matchAll(/<\/?([A-Za-z][A-Za-z0-9-]*)/g)].map((match) => match[1]);
  for (const tag of tags) {
    assert.equal(
      ["a", "blockquote", "br", "code", "del", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "li", "ol", "p", "pre", "span", "strong", "table", "tbody", "td", "th", "thead", "tr", "ul"].includes(tag),
      true,
      `unexpected tag: ${tag}`,
    );
  }
});

test("escapes attribute values", () => {
  assert.equal(escapeHtml('"&<>'), "&quot;&amp;&lt;&gt;");
});
