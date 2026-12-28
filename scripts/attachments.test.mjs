import assert from "node:assert/strict";
import test from "node:test";

import {
  ATTACHMENT_DRAFT_VERSION,
  MAX_PAGES,
  MAX_SELECTION_TOTAL,
  MAX_TEXT_TOTAL,
  PAGE_TEXT_BYTES,
  PAGE_TITLE_BYTES,
  PAGE_URL_BYTES,
  PROJECT_LINKS_CAPABILITY,
  SELECTION_BYTES,
  applyLinkEdits,
  applyPageEdits,
  attachmentDraft,
  capturedLinkPage,
  capturedPage,
  dedupeTabs,
  extractPage,
  filterTabs,
  mergeCapturedPages,
  pageBudget,
  pageContent,
  pageHasContent,
  pageHasLink,
  restoreAttachmentDraft,
  selectEligibleTabs,
  trimPagesToBudget,
  tabEligibility,
  tabSections,
  truncateUtf8,
  wireLinkPage,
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

test("project link helpers keep only the URL and title", () => {
  assert.equal(PROJECT_LINKS_CAPABILITY, "project-links");
  const page = capturedLinkPage(
    {
      id: 7,
      windowId: 3,
      groupId: 4,
      title: "Example",
      url: "https://example.com/article",
      pageText: "Not read",
    },
    1234,
  );
  assert.equal(page.url, "https://example.com/article");
  assert.equal(page.sourceUrl, "https://example.com/article");
  assert.equal(page.title, "Example");
  assert.equal(page.text, "");
  assert.equal(page.selection, "");
  assert.equal(page.tabId, 7);
  assert.equal(page.windowId, 3);
  assert.equal(page.groupId, 4);
  assert.equal(page.capturedAt, 1234);
  assert.equal(pageHasLink(page), true);
  assert.equal(pageHasLink({url: "   "}), false);
  assert.deepEqual(wireLinkPage(page), {
    url: "https://example.com/article",
    title: "Example",
    text: "",
  });

  const edited = applyLinkEdits(page, {
    url: "https://example.com/edited",
    title: "Edited",
    text: "must not survive",
    selection: "must not survive",
  });
  assert.equal(edited.url, "https://example.com/edited");
  assert.equal(edited.title, "Edited");
  assert.equal(edited.text, "");
  assert.equal(edited.selection, "");
  assert.equal(edited.tabId, 7);
  assert.equal(edited.sourceUrl, "https://example.com/article");
  assert.deepEqual(wireLinkPage(edited), {
    url: "https://example.com/edited",
    title: "Edited",
    text: "",
  });
  const bounded = applyLinkEdits(page, {
    url: "é".repeat(PAGE_URL_BYTES),
    title: "t".repeat(PAGE_TITLE_BYTES + 5),
  });
  assert.equal(bounded.url.length, PAGE_URL_BYTES / 2);
  assert.equal(bounded.title.length, PAGE_TITLE_BYTES);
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

test("applyPageEdits stores the selected content mode", () => {
  const edited = applyPageEdits(
    {text: "body", selection: "selected", contentMode: "both", trimmed: {textChars: 2}},
    {text: "body", selection: "selected", contentMode: "selection"},
  );
  assert.equal(edited.contentMode, "selection");
  assert.equal(edited.trimmed, null);
  assert.deepEqual(wirePage(edited), {url: "", title: "", text: "", selection: "selected"});
});

test("content modes control the transmitted page fields", () => {
  const page = {
    url: "https://example.com/",
    title: "Example",
    text: "Page body",
    selection: "Selected text",
    contentMode: "both",
  };
  assert.deepEqual(pageContent(page), {text: "Page body", selection: "Selected text"});
  assert.deepEqual(wirePage(page, "full"), {
    url: "https://example.com/",
    title: "Example",
    text: "Page body",
  });
  assert.deepEqual(wirePage(page, "selection"), {
    url: "https://example.com/",
    title: "Example",
    text: "",
    selection: "Selected text",
  });
  assert.deepEqual(wirePage({...page, contentMode: "full"}), {
    url: "https://example.com/",
    title: "Example",
    text: "Page body",
  });
  assert.equal(pageHasContent({text: "body", selection: "", contentMode: "full"}), true);
  assert.equal(pageHasContent({text: "body", selection: "", contentMode: "selection"}), false);
  assert.equal(pageHasContent({text: "", selection: "selected", contentMode: "full"}), false);
});

test("page budget counts only included pages and transmitted fields", () => {
  const pages = [
    {text: "a".repeat(10), selection: "b".repeat(10), contentMode: "full"},
    {text: "c".repeat(10), selection: "d".repeat(10), included: false},
    {text: "e".repeat(10), selection: "f".repeat(10), contentMode: "selection"},
  ];
  const budget = pageBudget(pages);
  assert.equal(budget.pages, 2);
  assert.equal(budget.textBytes, 10);
  assert.equal(budget.selectionBytes, 10);
  assert.equal(budget.over, false);
});

test("page budget rejects a page over its per-page limit", () => {
  const textOver = pageBudget([{text: "x".repeat(PAGE_TEXT_BYTES + 1)}]);
  assert.equal(textOver.overPageText, true);
  assert.equal(textOver.over, true);
  const selectionOver = pageBudget([{text: "body", selection: "s".repeat(SELECTION_BYTES + 1)}]);
  assert.equal(selectionOver.overPageSelection, true);
  assert.equal(selectionOver.over, true);
});

test("mergeCapturedPages preserves order and deduplicates source URLs", () => {
  const existing = [{id: "a", sourceUrl: "https://example.com/a", url: "https://example.com/a"}];
  const incoming = [
    {id: "b", sourceUrl: "https://example.com/b", url: "https://example.com/b"},
    {id: "a2", sourceUrl: "https://example.com/a", url: "https://example.com/a"},
  ];
  const merged = mergeCapturedPages(existing, incoming, 2);
  assert.deepEqual(merged.pages.map((page) => page.id), ["a", "b"]);
  assert.deepEqual(merged.duplicates.map((page) => page.id), ["a2"]);
  assert.deepEqual(merged.rejected, []);
});

test("trimPagesToBudget clips the last page by transmitted UTF-8 bytes", () => {
  const pages = [
    {title: "A", text: "a".repeat(8), selection: "s".repeat(4), contentMode: "both"},
    {title: "B", text: "é".repeat(4), selection: "t".repeat(4), contentMode: "both"},
  ];
  const result = trimPagesToBudget(pages, {
    maxPages: 2,
    maxTextTotal: 10,
    maxSelectionTotal: 6,
    maxTextBytes: 20,
    maxSelectionBytes: 20,
  });
  assert.deepEqual(
    result.pages.map((page) => ({text: page.text, selection: page.selection, included: page.included})),
    [
      {text: "a".repeat(8), selection: "s".repeat(4), included: true},
      {text: "é", selection: "t".repeat(2), included: true},
    ],
  );
  assert.equal(result.budget.textBytes, 10);
  assert.equal(result.budget.selectionBytes, 6);
  assert.equal(result.budget.over, false);
  assert.deepEqual(result.clipped.map((entry) => entry.title), ["B"]);
  assert.equal(result.pages[1].textTrimmed, true);
  assert.equal(result.pages[1].selectionTrimmed, true);
});

test("trimPagesToBudget disables pages after the page limit", () => {
  const result = trimPagesToBudget(
    [
      {title: "A", text: "a"},
      {title: "B", text: "b"},
      {title: "C", text: "c"},
    ],
    {maxPages: 2},
  );
  assert.deepEqual(result.pages.map((page) => page.included), [true, true, false]);
  assert.equal(result.budget.pages, 2);
  assert.deepEqual(result.clipped.at(-1), {
    index: 2,
    title: "C",
    dropped: true,
    reason: "page limit",
  });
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

test("dedupeTabs and filterTabs treat pendingUrl as the tab URL while loading", () => {
  const loading = {
    id: 4,
    title: "",
    url: "",
    pendingUrl: "https://loading.test/beta?picker=1",
    windowId: 10,
    index: 0,
  };
  const loaded = {id: 1, title: "Beta", url: "https://loading.test/beta?picker=1", windowId: 10, index: 1};
  assert.deepEqual(dedupeTabs([loaded, loading]).map((tab) => tab.id), [1]);
  assert.deepEqual(dedupeTabs([loading, loaded]).map((tab) => tab.id), [4]);
  assert.deepEqual(filterTabs([loading], {search: "beta"}).map((tab) => tab.id), [4]);
  assert.deepEqual(filterTabs([loading], {search: "loading.test"}).map((tab) => tab.id), [4]);
  assert.deepEqual(filterTabs([loading], {search: "alpha"}).map((tab) => tab.id), []);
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

test("capturedPage bounds transmitted URL and title but keeps the source URL", () => {
  const sourceUrl = `https://example.com/${"a".repeat(PAGE_URL_BYTES)}`;
  const longTitle = "t".repeat(PAGE_TITLE_BYTES + 10);
  const page = capturedPage(
    {id: 7, windowId: 3, url: sourceUrl, title: longTitle},
    {url: sourceUrl, title: longTitle, text: "Body"},
    1234,
  );
  assert.equal(page.sourceUrl, sourceUrl);
  assert.equal(page.url, sourceUrl.slice(0, PAGE_URL_BYTES));
  assert.equal(page.title, longTitle.slice(0, PAGE_TITLE_BYTES));
  assert.equal(page.stale, false);
  assert.deepEqual(wirePage(page), {
    url: sourceUrl.slice(0, PAGE_URL_BYTES),
    title: longTitle.slice(0, PAGE_TITLE_BYTES),
    text: "Body",
  });
});

test("session attachment drafts are workspace-scoped and memory-only shaped", () => {
  const draft = attachmentDraft({
    workspace: "",
    pages: [
      {id: "1:2", url: "https://example.com/", title: "Example", text: "Body", selection: "", contentMode: "full"},
      {id: "1:3", url: "https://example.com/two", title: "Two", text: "", selection: "Selected", contentMode: "selection"},
      {id: "1:4", url: "https://example.com/empty", title: "Empty", text: "", selection: ""},
    ],
  });
  assert.equal(draft.version, ATTACHMENT_DRAFT_VERSION);
  assert.equal(draft.workspace, "");
  assert.equal(draft.pages.length, 3);

  const restored = restoreAttachmentDraft(draft, {workspace: ""});
  assert.equal(restored.reason, "");
  assert.equal(restored.hadPages, true);
  assert.equal(restored.pages.length, 2);
  assert.deepEqual(restored.pages.map((page) => page.text), ["Body", ""]);
  assert.equal(restored.pages[1].selection, "Selected");

  const mismatch = restoreAttachmentDraft(draft, {workspace: "/tmp/project"});
  assert.equal(mismatch.reason, "scope");
  assert.equal(mismatch.hadPages, true);
  assert.deepEqual(mismatch.pages, []);

  assert.deepEqual(
    restoreAttachmentDraft({...draft, version: 99}, {workspace: ""}).pages,
    [],
  );
});

test("project session drafts restore only URL and title links", () => {
  const draft = attachmentDraft({
    workspace: "/tmp/project",
    pages: [
      {id: "1:2", url: "https://example.com/one", title: "One", text: "Old body", selection: "Old selection"},
      {id: "1:3", url: "", title: "No URL", text: "Content without a URL"},
      {id: "1:4", url: "https://example.com/two", title: "Two", text: "", selection: ""},
    ],
  });
  const restored = restoreAttachmentDraft(draft, {workspace: "/tmp/project"});
  assert.equal(restored.reason, "");
  assert.equal(restored.pages.length, 2);
  assert.deepEqual(restored.pages.map((page) => page.url), [
    "https://example.com/one",
    "https://example.com/two",
  ]);
  assert.deepEqual(restored.pages.map((page) => page.title), ["One", "Two"]);
  assert.equal(restored.pages.every((page) => page.text === "" && page.selection === ""), true);
  assert.equal(restored.pages.every(pageHasLink), true);
});

test("restored session drafts drop invalid pages and cap the list", () => {
  const pages = Array.from({length: MAX_PAGES + 2}, (_, index) => ({
    id: `page-${index}`,
    url: `https://example.com/${index}`,
    title: `Page ${index}`,
    text: `Body ${index}`,
  }));
  pages.push({id: "empty", url: "https://example.com/empty", text: "", selection: ""});
  const restored = restoreAttachmentDraft(
    {version: ATTACHMENT_DRAFT_VERSION, workspace: "", pages},
    {workspace: ""},
  );
  assert.equal(restored.pages.length, MAX_PAGES);
  assert.equal(restored.pages.at(-1).text, `Body ${MAX_PAGES - 1}`);
  assert.equal(restored.pages.some((page) => page.id === "empty"), false);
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
