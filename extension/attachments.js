// Page extraction runs inside the explicitly selected tab. Keep this function
// self-contained: Chrome serializes it, so it cannot close over panel state.
export const PAGE_TEXT_BYTES = 60000;
export const SELECTION_BYTES = 20000;
export const PAGE_URL_BYTES = 4096;
export const PAGE_TITLE_BYTES = 1024;
export const MAX_PAGES = 10;
export const MAX_TEXT_TOTAL = 150000;
export const MAX_SELECTION_TOTAL = 40000;
export const PAGES_CAPABILITY = "pages";
export const PROJECT_LINKS_CAPABILITY = "project-links";
export const TAB_GROUP_NONE = -1;
export const CONTENT_MODE_BOTH = "both";
export const CONTENT_MODE_FULL = "full";
export const CONTENT_MODE_SELECTION = "selection";
export const ATTACHMENT_DRAFT_KEY = "attachmentDraft";
export const ATTACHMENT_DRAFT_VERSION = 1;

export function extractPage(maxTextBytes = 60000, maxSelectionBytes = 20000) {
  const truncate = (value, maxBytes) => {
    const limit = Math.max(0, Number(maxBytes) || 0);
    const parts = [];
    let keptBytes = 0;
    let truncated = false;
    const sizeOf = (char) => {
      const codePoint = char.codePointAt(0);
      if (codePoint <= 0x7f) {
        return 1;
      }
      if (codePoint <= 0x7ff) {
        return 2;
      }
      if (codePoint <= 0xffff) {
        return 3;
      }
      return 4;
    };
    for (const char of value) {
      const size = sizeOf(char);
      if (keptBytes + size > limit) {
        truncated = true;
        break;
      }
      parts.push(char);
      keptBytes += size;
    }
    return {text: parts.join(""), bytes: keptBytes, truncated};
  };
  const text = (
    document.body?.innerText ||
    document.documentElement?.innerText ||
    ""
  ).trim();
  const selection = String(window.getSelection?.() || "").trim();
  const boundedText = truncate(text, maxTextBytes);
  const boundedSelection = truncate(selection, maxSelectionBytes);
  return {
    url: String(location.href || ""),
    title: String(document.title || ""),
    text: boundedText.text,
    selection: boundedSelection.text,
    textLength: text.length,
    textBytes: boundedText.bytes,
    textTruncated: boundedText.truncated,
    selectionLength: selection.length,
    selectionBytes: boundedSelection.bytes,
    selectionTruncated: boundedSelection.truncated,
  };
}

export function truncateUtf8(value, maxBytes) {
  return truncatePageText(String(value ?? ""), maxBytes);
}

// Build the attachment that will actually be sent from the current draft and
// the editor values. Cleared fields must never fall back to captured content.
export function applyPageEdits(base, edits, {
  maxUrlBytes = PAGE_URL_BYTES,
  maxTitleBytes = PAGE_TITLE_BYTES,
  maxTextBytes = PAGE_TEXT_BYTES,
  maxSelectionBytes = SELECTION_BYTES,
} = {}) {
  const original = base && typeof base === "object" ? base : {};
  const edited = edits && typeof edits === "object" ? edits : {};
  const value = (key) => String(edited[key] ?? original[key] ?? "");
  const originalText = String(original.text ?? "");
  const originalSelection = String(original.selection ?? "");
  const textValue = value("text");
  const selectionValue = value("selection");
  const text = truncateUtf8(textValue, maxTextBytes);
  const selection = truncateUtf8(selectionValue, maxSelectionBytes);
  const textUnchanged = textValue === originalText;
  const selectionUnchanged = selectionValue === originalSelection;
  const contentMode = normalizeContentMode(
    edited.contentMode ?? original.contentMode,
    {selection: selectionValue},
  );
  return {
    ...original,
    url: truncateUtf8(value("url"), maxUrlBytes).text,
    title: truncateUtf8(value("title"), maxTitleBytes).text,
    text: text.text,
    selection: selection.text,
    contentMode,
    trimmed: null,
    textTrimmed: false,
    selectionTrimmed: false,
    textLength: textUnchanged
      ? finiteOr(original.textLength, textValue.length)
      : textValue.length,
    textBytes: textUnchanged
      ? finiteOr(original.textBytes, byteLength(textValue))
      : byteLength(text.text),
    textTruncated: textUnchanged ? Boolean(original.textTruncated) : text.truncated,
    selectionLength: selectionValue
      ? selectionUnchanged
        ? finiteOr(original.selectionLength, selectionValue.length)
        : selectionValue.length
      : 0,
    selectionBytes: selectionValue
      ? selectionUnchanged
        ? finiteOr(original.selectionBytes, byteLength(selectionValue))
        : byteLength(selection.text)
      : 0,
    selectionTruncated: selectionValue
      ? selectionUnchanged
        ? Boolean(original.selectionTruncated)
        : selection.truncated
      : false,
  };
}

// Project-mode links carry only the URL and title. Keep this helper's output
// compatible with the captured page shape so the preview and draft plumbing can
// share it, but clear all content metadata.
export function applyLinkEdits(base, edits, {
  maxUrlBytes = PAGE_URL_BYTES,
  maxTitleBytes = PAGE_TITLE_BYTES,
} = {}) {
  const original = base && typeof base === "object" ? base : {};
  const edited = edits && typeof edits === "object" ? edits : {};
  const value = (key) => String(edited[key] ?? original[key] ?? "");
  return {
    ...original,
    url: truncateUtf8(value("url"), maxUrlBytes).text,
    title: truncateUtf8(value("title"), maxTitleBytes).text,
    text: "",
    selection: "",
    contentMode: CONTENT_MODE_FULL,
    trimmed: null,
    textTrimmed: false,
    selectionTrimmed: false,
    textLength: 0,
    textBytes: 0,
    textTruncated: false,
    selectionLength: 0,
    selectionBytes: 0,
    selectionTruncated: false,
  };
}

export function pageHasLink(page) {
  return String(page?.url || "").trim() !== "";
}

function finiteOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function byteLength(value) {
  return truncateUtf8(value, Number.MAX_SAFE_INTEGER).bytes;
}

export function normalizeContentMode(value, page = null) {
  if (value === CONTENT_MODE_FULL || value === CONTENT_MODE_SELECTION || value === CONTENT_MODE_BOTH) {
    return value;
  }
  return String(page?.selection || "") ? CONTENT_MODE_BOTH : CONTENT_MODE_FULL;
}

export function pageContent(page, mode = normalizeContentMode(page?.contentMode, page)) {
  const contentMode = normalizeContentMode(mode, page);
  return {
    text: contentMode === CONTENT_MODE_SELECTION ? "" : String(page?.text || ""),
    selection: contentMode === CONTENT_MODE_FULL ? "" : String(page?.selection || ""),
  };
}

export function pageHasContent(page, mode = normalizeContentMode(page?.contentMode, page)) {
  const content = pageContent(page, mode);
  return Boolean(content.text || content.selection);
}

export function includedPages(pages) {
  return (Array.isArray(pages) ? pages : []).filter((page) => page?.included !== false);
}

export function wirePage(page, mode = normalizeContentMode(page?.contentMode, page)) {
  const content = pageContent(page, mode);
  const payload = {
    url: String(page?.url || ""),
    title: String(page?.title || ""),
    text: content.text,
  };
  if (content.selection) {
    payload.selection = content.selection;
  }
  return payload;
}

export function wireLinkPage(page) {
  return {
    url: String(page?.url || ""),
    title: String(page?.title || ""),
    text: "",
  };
}

export function mergeCapturedPages(existing, incoming, max = MAX_PAGES) {
  const existingList = Array.isArray(existing) ? existing : [];
  const incomingList = Array.isArray(incoming) ? incoming : [];
  const pages = [];
  const keys = new Set();
  const added = [];
  const duplicates = [];
  const rejected = [];
  const limit = Math.max(0, Number(max) || 0);
  for (const [index, page] of [...existingList, ...incomingList].entries()) {
    if (!page || typeof page !== "object") {
      continue;
    }
    const key = String(page.sourceUrl || page.url || page.id || "").trim();
    const identity = key || `page:${pages.length}`;
    if (keys.has(identity)) {
      duplicates.push(page);
      continue;
    }
    if (pages.length >= limit) {
      rejected.push(page);
      continue;
    }
    keys.add(identity);
    pages.push(page);
    if (index >= existingList.length) {
      added.push(page);
    }
  }
  return {pages, added, duplicates, rejected};
}

export function tabEligibility(tab) {
  if (!tab || !Number.isInteger(tab.id)) {
    return {eligible: false, reason: "No tab id"};
  }
  const url = String(tab.url || tab.pendingUrl || "").trim();
  if (!url) {
    return {eligible: false, reason: "No URL access"};
  }
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return {eligible: false, reason: "Unreadable URL"};
  }
  if (parsed.protocol === "file:") {
    return {eligible: false, reason: "File tabs are out of scope"};
  }
  if (parsed.protocol === "chrome:") {
    return {eligible: false, reason: "Browser page"};
  }
  if (parsed.protocol === "chrome-extension:") {
    return {eligible: false, reason: "Extension page"};
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {eligible: false, reason: "Restricted page"};
  }
  if (
    parsed.hostname === "chromewebstore.google.com" ||
    (parsed.hostname === "chrome.google.com" && parsed.pathname.startsWith("/webstore"))
  ) {
    return {eligible: false, reason: "Chrome Web Store"};
  }
  if (tab.discarded) {
    return {eligible: false, reason: "Discarded tab"};
  }
  return {eligible: true, reason: ""};
}

export function dedupeTabs(tabs) {
  const seen = new Set();
  const unique = [];
  for (const [index, tab] of (Array.isArray(tabs) ? tabs : []).entries()) {
    if (!tab || typeof tab !== "object") {
      continue;
    }
    const url = String(tab.url || tab.pendingUrl || "").trim();
    const key = url ? `url:${url}` : `tab:${tab?.id ?? index}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    unique.push(tab);
  }
  return unique;
}

export function filterTabs(tabs, {scope = "all", windowId = null, search = ""} = {}) {
  const query = String(search || "").trim().toLowerCase();
  return (Array.isArray(tabs) ? tabs : []).filter((tab) => {
    if (!tab || typeof tab !== "object") {
      return false;
    }
    if (scope === "window" && tab.windowId !== windowId) {
      return false;
    }
    if (!query) {
      return true;
    }
    return `${tab.title || ""} ${tab.url || ""} ${tab.pendingUrl || ""}`.toLowerCase().includes(query);
  });
}

export function tabSections(tabs, groups = [], windowOrder = []) {
  const byWindow = new Map();
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (!tab || typeof tab !== "object") {
      continue;
    }
    const windowId = tab.windowId;
    if (!byWindow.has(windowId)) {
      byWindow.set(windowId, []);
    }
    byWindow.get(windowId).push(tab);
  }
  const order = [];
  for (const windowId of Array.isArray(windowOrder) ? windowOrder : []) {
    if (byWindow.has(windowId) && !order.includes(windowId)) {
      order.push(windowId);
    }
  }
  for (const windowId of byWindow.keys()) {
    if (!order.includes(windowId)) {
      order.push(windowId);
    }
  }
  const groupById = new Map();
  for (const group of Array.isArray(groups) ? groups : []) {
    groupById.set(`${group.windowId}:${group.id}`, group);
  }
  return order.map((windowId) => {
    const tabsInWindow = byWindow.get(windowId).slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const sections = new Map();
    for (const tab of tabsInWindow) {
      const groupId = Number.isInteger(tab.groupId) ? tab.groupId : TAB_GROUP_NONE;
      if (!sections.has(groupId)) {
        const group = groupById.get(`${windowId}:${groupId}`);
        sections.set(groupId, {
          groupId,
          title: group?.title || (groupId === TAB_GROUP_NONE ? "Ungrouped" : "Group"),
          color: group?.color || "",
          tabs: [],
        });
      }
      sections.get(groupId).tabs.push(tab);
    }
    return {windowId, groups: [...sections.values()]};
  }).filter((section) => section.groups.length);
}

export function selectEligibleTabs(selected, tabs, max = MAX_PAGES) {
  const next = new Set(selected || []);
  const limit = Math.max(0, Number(max) || 0);
  const added = [];
  const rejected = [];
  for (const tab of Array.isArray(tabs) ? tabs : []) {
    if (!tab || !Number.isInteger(tab.id) || next.has(tab.id)) {
      continue;
    }
    if (!tabEligibility(tab).eligible) {
      continue;
    }
    if (next.size >= limit) {
      rejected.push(tab);
      continue;
    }
    next.add(tab.id);
    added.push(tab);
  }
  return {selected: next, added, rejected};
}

export function capturedPage(tab, result, capturedAt = Date.now()) {
  const text = String(result?.text || "");
  const selection = String(result?.selection || "");
  const sourceUrl = String(result?.url || tab?.url || "");
  const url = truncateUtf8(sourceUrl, PAGE_URL_BYTES).text;
  const title = truncateUtf8(
    String(result?.title || tab?.title || ""),
    PAGE_TITLE_BYTES,
  ).text;
  const stale = Boolean(result?.stale);
  return {
    id: `${tab?.windowId ?? "window"}:${tab?.id ?? "tab"}`,
    tabId: tab?.id,
    windowId: tab?.windowId,
    groupId: Number.isInteger(tab?.groupId) ? tab.groupId : TAB_GROUP_NONE,
    url,
    sourceUrl,
    title,
    text,
    selection,
    contentMode: normalizeContentMode(result?.contentMode, {selection}),
    included: result?.included !== false,
    stale,
    staleReason: stale ? String(result?.staleReason || "") : "",
    trimmed: null,
    textLength: Number.isFinite(result?.textLength) ? result.textLength : text.length,
    textBytes: Number.isFinite(result?.textBytes) ? result.textBytes : null,
    textTruncated: Boolean(result?.textTruncated),
    selectionLength: Number.isFinite(result?.selectionLength) ? result.selectionLength : selection.length,
    selectionBytes: Number.isFinite(result?.selectionBytes) ? result.selectionBytes : null,
    selectionTruncated: Boolean(result?.selectionTruncated),
    capturedAt: Number.isFinite(capturedAt) ? capturedAt : Date.now(),
  };
}

export function capturedLinkPage(tab, capturedAt = Date.now()) {
  const sourceUrl = String(tab?.url || tab?.pendingUrl || "");
  const url = truncateUtf8(sourceUrl, PAGE_URL_BYTES).text;
  const title = truncateUtf8(String(tab?.title || ""), PAGE_TITLE_BYTES).text;
  return {
    id: `${tab?.windowId ?? "window"}:${tab?.id ?? "tab"}`,
    tabId: tab?.id,
    windowId: tab?.windowId,
    groupId: Number.isInteger(tab?.groupId) ? tab.groupId : TAB_GROUP_NONE,
    url,
    sourceUrl,
    title,
    text: "",
    selection: "",
    contentMode: CONTENT_MODE_FULL,
    included: true,
    stale: false,
    staleReason: "",
    trimmed: null,
    textLength: 0,
    textBytes: 0,
    textTruncated: false,
    selectionLength: 0,
    selectionBytes: 0,
    selectionTruncated: false,
    capturedAt: Number.isFinite(capturedAt) ? capturedAt : Date.now(),
  };
}

export function pageBudget(pages) {
  const list = includedPages(pages);
  const textBytes = list.reduce((total, page) => {
    return total + truncateUtf8(pageContent(page).text, PAGE_TEXT_BYTES).bytes;
  }, 0);
  const selectionBytes = list.reduce((total, page) => {
    return total + truncateUtf8(pageContent(page).selection, SELECTION_BYTES).bytes;
  }, 0);
  const overPages = list.length > MAX_PAGES;
  const overPageText = list.some((page) => {
    return truncateUtf8(pageContent(page).text, PAGE_TEXT_BYTES).bytes > PAGE_TEXT_BYTES;
  });
  const overPageSelection = list.some((page) => {
    return truncateUtf8(pageContent(page).selection, SELECTION_BYTES).bytes > SELECTION_BYTES;
  });
  const overText = overPageText || textBytes > MAX_TEXT_TOTAL;
  const overSelection = overPageSelection || selectionBytes > MAX_SELECTION_TOTAL;
  return {
    pages: list.length,
    textBytes,
    selectionBytes,
    overPages,
    overPageText,
    overPageSelection,
    overText,
    overSelection,
    over: overPages || overText || overSelection,
  };
}

export function trimPagesToBudget(pages, {
  maxPages = MAX_PAGES,
  maxTextTotal = MAX_TEXT_TOTAL,
  maxSelectionTotal = MAX_SELECTION_TOTAL,
  maxTextBytes = PAGE_TEXT_BYTES,
  maxSelectionBytes = SELECTION_BYTES,
} = {}) {
  const list = Array.isArray(pages) ? pages : [];
  const pageLimit = Math.max(0, Number(maxPages) || 0);
  const textLimit = Math.max(0, Number(maxTextTotal) || 0);
  const selectionLimit = Math.max(0, Number(maxSelectionTotal) || 0);
  const perTextLimit = Math.max(0, Number(maxTextBytes) || 0);
  const perSelectionLimit = Math.max(0, Number(maxSelectionBytes) || 0);
  let textUsed = 0;
  let selectionUsed = 0;
  let includedCount = 0;
  const nextPages = [];
  const clipped = [];
  for (const [index, page] of list.entries()) {
    const source = page && typeof page === "object" ? page : {};
    if (source.included === false) {
      nextPages.push({...source});
      continue;
    }
    if (includedCount >= pageLimit) {
      nextPages.push({...source, included: false});
      clipped.push({index, title: source.title || source.url || "Untitled page", dropped: true, reason: "page limit"});
      continue;
    }
    const mode = normalizeContentMode(source.contentMode, source);
    const content = pageContent(source, mode);
    const text = truncateUtf8(
      content.text,
      Math.min(perTextLimit, Math.max(0, textLimit - textUsed)),
    );
    const selection = truncateUtf8(
      content.selection,
      Math.min(perSelectionLimit, Math.max(0, selectionLimit - selectionUsed)),
    );
    const textRemoved = content.text.length - text.text.length;
    const selectionRemoved = content.selection.length - selection.text.length;
    const next = {...source, contentMode: mode, included: true};
    if (mode !== CONTENT_MODE_SELECTION && textRemoved) {
      next.text = text.text;
      next.textBytes = byteLength(text.text);
      next.textTruncated = true;
      next.textTrimmed = true;
    }
    if (mode !== CONTENT_MODE_FULL && selectionRemoved) {
      next.selection = selection.text;
      next.selectionBytes = byteLength(selection.text);
      next.selectionTruncated = true;
      next.selectionTrimmed = true;
    }
    if (textRemoved || selectionRemoved) {
      next.trimmed = {
        textChars: textRemoved,
        selectionChars: selectionRemoved,
      };
      clipped.push({
        index,
        title: source.title || source.url || "Untitled page",
        dropped: false,
        textChars: textRemoved,
        selectionChars: selectionRemoved,
      });
    }
    if (!pageHasContent(next, mode)) {
      next.included = false;
      clipped.push({index, title: source.title || source.url || "Untitled page", dropped: true, reason: "empty after trim"});
      nextPages.push(next);
      continue;
    }
    includedCount += 1;
    textUsed += byteLength(pageContent(next, mode).text);
    selectionUsed += byteLength(pageContent(next, mode).selection);
    nextPages.push(next);
  }
  return {pages: nextPages, clipped, budget: pageBudget(nextPages)};
}

// The committed set is mirrored in chrome.storage.session so a panel reopen
// keeps a carefully edited set. The workspace is the authority scope: a draft
// saved for page mode or another project must not be restored in a new mode.
export function attachmentDraft({workspace = "", pages = []} = {}) {
  const list = (Array.isArray(pages) ? pages : [])
    .filter((page) => page && typeof page === "object")
    .slice(0, MAX_PAGES)
    .map((page) => ({...page}));
  return {
    version: ATTACHMENT_DRAFT_VERSION,
    workspace: String(workspace || ""),
    pages: list,
  };
}

export function restoreAttachmentDraft(value, {workspace = ""} = {}) {
  const stored = value && typeof value === "object" ? value : null;
  const hadPages = Array.isArray(stored?.pages) && stored.pages.length > 0;
  if (!stored || stored.version !== ATTACHMENT_DRAFT_VERSION) {
    return {pages: [], reason: "invalid", hadPages};
  }
  if (String(stored.workspace || "") !== String(workspace || "")) {
    return {pages: [], reason: "scope", hadPages};
  }
  const pages = [];
  const projectScope = String(workspace || "") !== "";
  for (const raw of (Array.isArray(stored.pages) ? stored.pages : []).slice(0, MAX_PAGES)) {
    if (!raw || typeof raw !== "object") {
      continue;
    }
    if (projectScope) {
      const page = applyLinkEdits(raw, {}, {
        maxUrlBytes: PAGE_URL_BYTES,
        maxTitleBytes: PAGE_TITLE_BYTES,
      });
      if (pageHasLink(page)) {
        pages.push(page);
      }
      continue;
    }
    const page = applyPageEdits(raw, {}, {
      maxUrlBytes: PAGE_URL_BYTES,
      maxTitleBytes: PAGE_TITLE_BYTES,
      maxTextBytes: PAGE_TEXT_BYTES,
      maxSelectionBytes: SELECTION_BYTES,
    });
    if (pageHasContent(page)) {
      pages.push(page);
    }
  }
  return {pages, reason: pages.length ? "" : "empty", hadPages};
}

function truncatePageText(value, maxBytes) {
  const limit = Math.max(0, Number(maxBytes) || 0);
  const parts = [];
  let bytes = 0;
  let keptBytes = 0;
  let truncated = false;
  for (const char of value) {
    const size = utf8Size(char);
    bytes += size;
    if (truncated) {
      continue;
    }
    if (keptBytes + size <= limit) {
      parts.push(char);
      keptBytes += size;
    } else {
      truncated = true;
    }
  }
  return {text: parts.join(""), bytes, truncated};
}

function utf8Size(char) {
  const codePoint = char.codePointAt(0);
  if (codePoint <= 0x7f) {
    return 1;
  }
  if (codePoint <= 0x7ff) {
    return 2;
  }
  if (codePoint <= 0xffff) {
    return 3;
  }
  return 4;
}
