import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_PAGES,
  MAX_SELECTION_TOTAL,
  MAX_TEXT_TOTAL,
  PAGE_TEXT_BYTES,
  SELECTION_BYTES,
  applyPageEdits,
  capturedPage,
  dedupeTabs,
  extractPage,
  filterTabs,
  pageBudget,
  selectEligibleTabs,
  tabEligibility,
  tabSections,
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
    assert.equal(page.textBytes, 4);
    assert.equal(page.textTruncated, true);
    assert.equal(page.selection, "sel");
    assert.equal(page.selectionLength, 8);
    assert.equal(page.selectionBytes, 3);
    assert.equal(page.selectionTruncated, true);
  } finally {
    globalThis.document = original.document;
    globalThis.location = original.location;
    globalThis.window = original.window;
  }
});

test("extractPage works when Chrome serializes the function", () => {
  const original = {
    document: globalThis.document,
    location: globalThis.location,
    window: globalThis.window,
  };
  globalThis.document = {
    body: {innerText: "abcdef"},
    documentElement: {innerText: ""},
    title: "Serialized",
  };
  globalThis.location = {href: "https://example.com/serialized"};
  globalThis.window = {getSelection: () => ({toString: () => "select"})};
  try {
    const isolated = new Function(`return (${extractPage.toString()});`)();
    const page = isolated(3, 2);
    assert.equal(page.text, "abc");
    assert.equal(page.textTruncated, true);
    assert.equal(page.selection, "se");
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

test("applyPageEdits makes cleared fields authoritative", () => {
  const original = {
    url: "https://example.com/secret",
    title: "Secret title",
    text: "body with secret",
    selection: "selected secret",
    textLength: 16,
    textBytes: 16,
    textTruncated: false,
    selectionLength: 15,
    selectionBytes: 15,
    selectionTruncated: false,
  };
  const edited = applyPageEdits(original, {
    url: "",
    title: "",
    text: "Redacted body",
    selection: "",
  });
  assert.equal(edited.url, "");
  assert.equal(edited.title, "");
  assert.equal(edited.text, "Redacted body");
  assert.equal(edited.selection, "");
  assert.equal(edited.textLength, 13);
  assert.equal(edited.textBytes, 13);
  assert.equal(edited.textTruncated, false);
  assert.equal(edited.selectionLength, 0);
  assert.equal(edited.selectionBytes, 0);
  assert.equal(edited.selectionTruncated, false);
  const native = JSON.stringify(wirePage(edited));
  assert.deepEqual(JSON.parse(native), {url: "", title: "", text: "Redacted body"});
  for (const leaked of ["example.com", "Secret title", "body with secret", "selected secret"]) {
    assert.equal(native.includes(leaked), false, `native payload retained ${leaked}`);
  }
});

test("applyPageEdits preserves captured metadata for unchanged fields", () => {
  const original = {
    url: "https://example.com/",
    title: "Example",
    text: "éé",
    selection: "sel",
    textLength: 10,
    textBytes: 4,
    textTruncated: true,
    selectionLength: 8,
    selectionBytes: 3,
    selectionTruncated: true,
  };
  const edited = applyPageEdits(original, {
    url: original.url,
    title: original.title,
    text: original.text,
    selection: original.selection,
  });
  assert.equal(edited.textLength, 10);
  assert.equal(edited.textBytes, 4);
  assert.equal(edited.textTruncated, true);
  assert.equal(edited.selectionLength, 8);
  assert.equal(edited.selectionBytes, 3);
  assert.equal(edited.selectionTruncated, true);
});

test("applyPageEdits bounds edited fields and recomputes their metadata", () => {
  const edited = applyPageEdits(
    {},
    {
      url: "é".repeat(3),
      title: "abc",
      text: "é".repeat(3),
      selection: "😀x",
    },
    {maxUrlBytes: 4, maxTitleBytes: 2, maxTextBytes: 4, maxSelectionBytes: 4},
  );
  assert.equal(edited.url, "éé");
  assert.equal(edited.title, "ab");
  assert.equal(edited.text, "éé");
  assert.equal(edited.textLength, 3);
  assert.equal(edited.textBytes, 4);
  assert.equal(edited.textTruncated, true);
  assert.equal(edited.selection, "😀");
  assert.equal(edited.selectionLength, 3);
  assert.equal(edited.selectionBytes, 4);
  assert.equal(edited.selectionTruncated, true);
});

test("applyPageEdits supports a selection-only page and an all-empty edit", () => {
  const original = {text: "secret text", selection: "secret selection"};
  const selectionOnly = applyPageEdits(original, {
    url: "",
    title: "",
    text: "",
    selection: "kept selection",
  });
  assert.equal(selectionOnly.text, "");
  assert.deepEqual(wirePage(selectionOnly), {
    url: "",
    title: "",
    text: "",
    selection: "kept selection",
  });
  const empty = applyPageEdits(original, {url: "", title: "", text: "", selection: ""});
  assert.deepEqual(wirePage(empty), {url: "", title: "", text: ""});
});

test("tab eligibility rejects restricted and discarded tabs", () => {
  const eligible = tabEligibility({id: 1, url: "https://example.com/article", windowId: 1});
  assert.deepEqual(eligible, {eligible: true, reason: ""});
  for (const [url, reason] of [
    ["file:///tmp/page.html", "File tabs are out of scope"],
    ["chrome://settings", "Browser page"],
    ["chrome-extension://abc/options.html", "Extension page"],
    ["view-source:https://example.com", "Restricted page"],
    ["https://chromewebstore.google.com/detail/x", "Chrome Web Store"],
    ["https://chrome.google.com/webstore/detail/x", "Chrome Web Store"],
  ]) {
    assert.deepEqual(tabEligibility({id: 1, url, windowId: 1}), {eligible: false, reason});
  }
  assert.deepEqual(
    tabEligibility({id: 1, url: "https://example.com", windowId: 1, discarded: true}),
    {eligible: false, reason: "Discarded tab"},
  );
  assert.deepEqual(tabEligibility({id: 1, windowId: 1}), {
    eligible: false,
    reason: "No URL access",
  });
  assert.deepEqual(tabEligibility(null), {eligible: false, reason: "No tab id"});
});

test("dedupeTabs keeps the first exact URL", () => {
  const tabs = [
    {id: 1, url: "https://example.com/a", windowId: 1, index: 0},
    {id: 2, url: "https://example.com/a", windowId: 1, index: 1},
    {id: 3, url: "https://example.com/b", windowId: 1, index: 2},
  ];
  assert.deepEqual(
    dedupeTabs(tabs).map((tab) => tab.id),
    [1, 3],
  );
});

test("filterTabs applies window scope and title or URL search", () => {
  const tabs = [
    {id: 1, title: "Alpha", url: "https://example.com/a", windowId: 10, index: 0},
    {id: 2, title: "Beta", url: "https://other.test/b", windowId: 20, index: 0},
    {id: 3, title: "Gamma", url: "https://example.com/gamma", windowId: 10, index: 1},
  ];
  assert.deepEqual(filterTabs(tabs, {scope: "window", windowId: 10}).map((tab) => tab.id), [1, 3]);
  assert.deepEqual(filterTabs(tabs, {search: "beta"}).map((tab) => tab.id), [2]);
  assert.deepEqual(filterTabs(tabs, {search: "other.test"}).map((tab) => tab.id), [2]);
  assert.deepEqual(filterTabs(tabs, {scope: "all"}).map((tab) => tab.id), [1, 2, 3]);
});

test("tabSections groups windows and tab groups in Chrome order", () => {
  const tabs = [
    {id: 5, windowId: 2, index: 1, groupId: -1, title: "Second window"},
    {id: 2, windowId: 1, index: 1, groupId: 9, title: "Group tab"},
    {id: 1, windowId: 1, index: 0, groupId: -1, title: "Ungrouped"},
    {id: 3, windowId: 1, index: 2, groupId: 9, title: "Group tab two"},
  ];
  const sections = tabSections(
    tabs,
    [{windowId: 1, id: 9, title: "Research", color: "blue"}],
    [2, 1],
  );
  assert.deepEqual(sections.map((section) => section.windowId), [2, 1]);
  assert.deepEqual(
    sections[1].groups.map((group) => ({
      groupId: group.groupId,
      title: group.title,
      ids: group.tabs.map((tab) => tab.id),
    })),
    [
      {groupId: -1, title: "Ungrouped", ids: [1]},
      {groupId: 9, title: "Research", ids: [2, 3]},
    ],
  );
});

test("selectEligibleTabs stops at the page limit and skips ineligible tabs", () => {
  assert.equal(MAX_PAGES, 10);
  const tabs = [
    {id: 1, url: "https://example.com/1", windowId: 1},
    {id: 2, url: "chrome://settings", windowId: 1},
    {id: 3, url: "https://example.com/3", windowId: 1},
    {id: 4, url: "https://example.com/4", windowId: 1},
  ];
  const result = selectEligibleTabs(new Set([1]), tabs, 2);
  assert.deepEqual([...result.selected], [1, 3]);
  assert.deepEqual(result.added.map((tab) => tab.id), [3]);
  assert.deepEqual(result.rejected.map((tab) => tab.id), [4]);
});

test("capturedPage keeps source metadata for the preview only", () => {
  const page = capturedPage(
    {id: 7, windowId: 3, groupId: 4, url: "https://example.com/", title: "Tab"},
    {
      url: "https://example.com/final",
      title: "Final",
      text: "Body",
      selection: "Selected",
      textLength: 100,
      textBytes: 60000,
      textTruncated: true,
      selectionLength: 8,
      selectionBytes: 8,
      selectionTruncated: false,
    },
    1234,
  );
  assert.equal(page.id, "3:7");
  assert.equal(page.url, "https://example.com/final");
  assert.equal(page.title, "Final");
  assert.equal(page.textTruncated, true);
  assert.equal(page.capturedAt, 1234);
  assert.deepEqual(wirePage(page), {
    url: "https://example.com/final",
    title: "Final",
    text: "Body",
    selection: "Selected",
  });
});

test("pageBudget uses transmitted bytes and aggregate limits", () => {
  assert.equal(MAX_TEXT_TOTAL, 150000);
  assert.equal(MAX_SELECTION_TOTAL, 40000);
  const pages = [
    {text: "é".repeat(30000), selection: "s".repeat(20000)},
    {text: "b".repeat(50001), selection: "t".repeat(20001)},
    {text: "c".repeat(40000)},
  ];
  const budget = pageBudget(pages);
  assert.equal(budget.pages, 3);
  assert.equal(budget.textBytes, 150001);
  assert.equal(budget.selectionBytes, 40001);
  assert.equal(budget.overText, true);
  assert.equal(budget.overSelection, true);
  assert.equal(budget.over, true);
  assert.equal(pageBudget(pages.slice(0, 1)).over, false);
  assert.equal(
    pageBudget([
      {text: "é".repeat(30000), selection: "s".repeat(20000)},
      {text: "b".repeat(50000), selection: "t".repeat(20000)},
      {text: "c".repeat(40000)},
    ]).over,
    false,
  );
});
