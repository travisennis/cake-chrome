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
export const TAB_GROUP_NONE = -1;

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
  return {
    url: truncateUtf8(value("url"), maxUrlBytes).text,
    title: truncateUtf8(value("title"), maxTitleBytes).text,
    text: text.text,
    selection: selection.text,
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

function finiteOr(value, fallback) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function byteLength(value) {
  return truncateUtf8(value, Number.MAX_SAFE_INTEGER).bytes;
}

export function wirePage(page) {
  const payload = {
    url: String(page?.url || ""),
    title: String(page?.title || ""),
    text: String(page?.text || ""),
  };
  const selection = String(page?.selection || "");
  if (selection) {
    payload.selection = selection;
  }
  return payload;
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
    const url = String(tab.url || "").trim();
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
    return `${tab.title || ""} ${tab.url || ""}`.toLowerCase().includes(query);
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
  return {
    id: `${tab?.windowId ?? "window"}:${tab?.id ?? "tab"}`,
    tabId: tab?.id,
    windowId: tab?.windowId,
    groupId: Number.isInteger(tab?.groupId) ? tab.groupId : TAB_GROUP_NONE,
    url: String(result?.url || tab?.url || ""),
    title: String(result?.title || tab?.title || ""),
    text,
    selection,
    textLength: Number.isFinite(result?.textLength) ? result.textLength : text.length,
    textBytes: Number.isFinite(result?.textBytes) ? result.textBytes : null,
    textTruncated: Boolean(result?.textTruncated),
    selectionLength: Number.isFinite(result?.selectionLength) ? result.selectionLength : selection.length,
    selectionBytes: Number.isFinite(result?.selectionBytes) ? result.selectionBytes : null,
    selectionTruncated: Boolean(result?.selectionTruncated),
    capturedAt: Number.isFinite(capturedAt) ? capturedAt : Date.now(),
    stale: false,
  };
}

export function pageBudget(pages) {
  const list = Array.isArray(pages) ? pages : [];
  const textBytes = list.reduce(
    (total, page) => total + truncateUtf8(page?.text || "", PAGE_TEXT_BYTES).bytes,
    0,
  );
  const selectionBytes = list.reduce(
    (total, page) => total + truncateUtf8(page?.selection || "", SELECTION_BYTES).bytes,
    0,
  );
  const overPages = list.length > MAX_PAGES;
  const overText = textBytes > MAX_TEXT_TOTAL;
  const overSelection = selectionBytes > MAX_SELECTION_TOTAL;
  return {
    pages: list.length,
    textBytes,
    selectionBytes,
    overPages,
    overText,
    overSelection,
    over: overPages || overText || overSelection,
  };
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
