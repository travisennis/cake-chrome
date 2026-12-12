// Page extraction runs inside the explicitly selected tab. Keep this function
// self-contained: Chrome serializes it, so it cannot close over panel state.
export const PAGE_TEXT_BYTES = 60000;
export const SELECTION_BYTES = 20000;

export function extractPage(maxTextBytes = 60000, maxSelectionBytes = 20000) {
  const text = (
    document.body?.innerText ||
    document.documentElement?.innerText ||
    ""
  ).trim();
  const selection = String(window.getSelection?.() || "").trim();
  const boundedText = truncatePageText(text, maxTextBytes);
  const boundedSelection = truncatePageText(selection, maxSelectionBytes);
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
