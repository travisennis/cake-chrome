import assert from "node:assert/strict";
import test from "node:test";

import {
  PAGE_TEXT_BYTES,
  SELECTION_BYTES,
  extractPage,
  truncateUtf8,
  wirePage,
} from "../extension/attachments.js";

test("truncates UTF-8 without splitting a code point", () => {
  assert.deepEqual(truncateUtf8("hello", 3), {
    text: "hel",
    bytes: 5,
    truncated: true,
  });
  assert.deepEqual(truncateUtf8("aé", 2), {
    text: "a",
    bytes: 3,
    truncated: true,
  });
  assert.deepEqual(truncateUtf8("a😀", 4), {
    text: "a",
    bytes: 5,
    truncated: true,
  });
  assert.deepEqual(truncateUtf8("a😀", 5), {
    text: "a😀",
    bytes: 5,
    truncated: false,
  });
});

test("keeps an exact UTF-8 limit and reports empty input", () => {
  const exact = "é".repeat(5);
  assert.deepEqual(truncateUtf8(exact, 10), {
    text: exact,
    bytes: 10,
    truncated: false,
  });
  assert.deepEqual(truncateUtf8("", 10), {
    text: "",
    bytes: 0,
    truncated: false,
  });
  assert.deepEqual(truncateUtf8("x", 0), {
    text: "",
    bytes: 1,
    truncated: true,
  });
});

test("extractPage bounds text and selection before returning to the panel", () => {
  const original = {
    document: globalThis.document,
    location: globalThis.location,
    window: globalThis.window,
  };
  globalThis.document = {
    body: {innerText: "a".repeat(10)},
    documentElement: {innerText: "fallback"},
    title: "Example",
  };
  globalThis.location = {href: "https://example.com/article"};
  globalThis.window = {getSelection: () => ({toString: () => "selected"})};
  try {
    const page = extractPage(4, 3);
    assert.equal(page.url, "https://example.com/article");
    assert.equal(page.title, "Example");
    assert.equal(page.text, "aaaa");
    assert.equal(page.textLength, 10);
    assert.equal(page.textBytes, 10);
    assert.equal(page.textTruncated, true);
    assert.equal(page.selection, "sel");
    assert.equal(page.selectionLength, 8);
    assert.equal(page.selectionBytes, 8);
    assert.equal(page.selectionTruncated, true);
  } finally {
    globalThis.document = original.document;
    globalThis.location = original.location;
    globalThis.window = original.window;
  }
});

test("extractPage uses the documented defaults", () => {
  assert.equal(PAGE_TEXT_BYTES, 60000);
  assert.equal(SELECTION_BYTES, 20000);
  const original = {
    document: globalThis.document,
    location: globalThis.location,
    window: globalThis.window,
  };
  globalThis.document = {
    body: {innerText: "short page"},
    documentElement: {innerText: ""},
    title: "",
  };
  globalThis.location = {href: "https://example.com/"};
  globalThis.window = {getSelection: () => ({toString: () => ""})};
  try {
    const page = extractPage();
    assert.equal(page.text, "short page");
    assert.equal(page.textBytes, 10);
    assert.equal(page.textTruncated, false);
    assert.equal(page.selection, "");
    assert.equal(page.selectionTruncated, false);
  } finally {
    globalThis.document = original.document;
    globalThis.location = original.location;
    globalThis.window = original.window;
  }
});

test("wirePage keeps only the fields sent to the host", () => {
  assert.deepEqual(
    wirePage({
      url: "https://example.com/",
      title: "Example",
      text: "Body",
      selection: "selected",
      tabId: 7,
      textTruncated: true,
    }),
    {
      url: "https://example.com/",
      title: "Example",
      text: "Body",
      selection: "selected",
    },
  );
  assert.deepEqual(
    wirePage({url: "https://example.com/", title: "Example", text: "Body", selection: ""}),
    {url: "https://example.com/", title: "Example", text: "Body"},
  );
});
