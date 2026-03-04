const MAX_LOG_LINES = 140;

const runState = new Map();

function getRun(runId) {
  if (!runState.has(runId)) {
    runState.set(runId, {
      runId,
      status: "Idle",
      done: false,
      logLines: []
    });
  }

  return runState.get(runId);
}

async function emitProgress(runId, patch = {}) {
  const state = getRun(runId);

  if (patch.status) {
    state.status = patch.status;
  }

  if (patch.done !== undefined) {
    state.done = patch.done;
  }

  if (patch.logLine) {
    state.logLines.push(patch.logLine);
    if (state.logLines.length > MAX_LOG_LINES) {
      state.logLines = state.logLines.slice(-MAX_LOG_LINES);
    }
  }

  const payload = {
    type: "DOC_HARVEST_PROGRESS",
    runId,
    status: state.status,
    done: state.done,
    logLine: patch.logLine || ""
  };

  try {
    await chrome.runtime.sendMessage(payload);
  } catch {
    // Popup may be closed.
  }

  await chrome.storage.local.set({
    docHarvestLastStatus: {
      runId,
      status: state.status,
      done: state.done,
      logLines: state.logLines
    }
  });
}

function sanitizeFileSegment(text) {
  return (text || "")
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 120);
}

function sanitizeTitleForPath(text) {
  return (text || "")
    .normalize("NFKC")
    .replace(/[\x00-\x1F<>:"/\\|?*]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/g, "")
    .slice(0, 90);
}

function normalizeContextPath(contextPath) {
  if (!contextPath) {
    return "";
  }

  if (contextPath === "/") {
    return "";
  }

  return contextPath.startsWith("/") ? contextPath.replace(/\/$/, "") : `/${contextPath.replace(/\/$/, "")}`;
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    credentials: "include",
    headers: {
      Accept: "application/json",
      ...(options.headers || {})
    },
    ...options
  });

  const bodyText = await response.text();

  if (!response.ok) {
    const shortBody = bodyText.slice(0, 500);
    throw new Error(`HTTP ${response.status} for ${url}. ${shortBody}`);
  }

  const parsed = safeJsonParse(bodyText);
  if (!parsed) {
    throw new Error(`Invalid JSON response from ${url}`);
  }

  return parsed;
}

function toAbsoluteUrl(base, maybeRelative) {
  if (!maybeRelative) {
    return "";
  }

  try {
    return new URL(maybeRelative, base).toString();
  } catch {
    return maybeRelative;
  }
}

function extractPageIdFromUrl(rawUrl) {
  if (!rawUrl) {
    return null;
  }

  try {
    const parsed = new URL(rawUrl);
    const queryPageId = parsed.searchParams.get("pageId");
    if (queryPageId && /^\d+$/.test(queryPageId)) {
      return queryPageId;
    }

    const pagesMatch = parsed.pathname.match(/\/pages\/(\d+)\b/);
    if (pagesMatch?.[1]) {
      return pagesMatch[1];
    }

    return null;
  } catch {
    return null;
  }
}

function normalizeUrlKey(rawUrl) {
  if (!rawUrl) {
    return "";
  }

  try {
    const parsed = new URL(rawUrl);
    const pageId = parsed.searchParams.get("pageId");
    parsed.hash = "";

    let pathname = parsed.pathname.replace(/\/+$/, "");
    if (!pathname) {
      pathname = "/";
    }

    if (pageId && /^\d+$/.test(pageId)) {
      return `${parsed.origin}${pathname}?pageId=${pageId}`;
    }

    return `${parsed.origin}${pathname}`;
  } catch {
    return rawUrl;
  }
}

function getImmediateParentId(page) {
  if (!Array.isArray(page.ancestors) || !page.ancestors.length) {
    return null;
  }

  const last = page.ancestors[page.ancestors.length - 1];
  return last?.id ? String(last.id) : null;
}

function normalizePage(rawPage, apiBase, explicitParentId = null) {
  const id = String(rawPage.id);
  const title = rawPage.title || `Page-${id}`;
  const bodyHtml = rawPage.body?.export_view?.value || "";
  const links = rawPage._links || {};
  const base = links.base || apiBase;
  const webui = links.webui ? toAbsoluteUrl(base, links.webui) : "";
  const tinyui = links.tinyui ? toAbsoluteUrl(base, links.tinyui) : "";
  const parentId = explicitParentId || getImmediateParentId(rawPage);

  return {
    id,
    title,
    bodyHtml,
    parentId,
    webui,
    tinyui,
    sourceUrl: webui || `${apiBase}/pages/viewpage.action?pageId=${id}`,
    targetFormat: "md",
    isComplex: false,
    complexityReasons: [],
    markdownRaw: "",
    fileName: ""
  };
}

async function fetchPageContent(apiBase, pageId) {
  const url = `${apiBase}/rest/api/content/${pageId}?expand=body.export_view,ancestors`;
  return fetchJson(url);
}

async function fetchDescendants(apiBase, rootId) {
  const limit = 50;
  const allResults = [];
  let start = 0;

  while (true) {
    const url = `${apiBase}/rest/api/content/${rootId}/descendant/page?limit=${limit}&start=${start}&expand=body.export_view,ancestors`;
    const payload = await fetchJson(url);
    const results = Array.isArray(payload.results) ? payload.results : [];

    allResults.push(...results);

    if (results.length < limit) {
      break;
    }

    start += limit;
    if (start > 20000) {
      throw new Error("Descendant pagination guard reached.");
    }
  }

  return allResults;
}

async function fetchTreeByChildren(apiBase, rootId, runId) {
  const limit = 100;
  const queue = [String(rootId)];
  const seen = new Set(queue);
  const collected = [];

  while (queue.length > 0) {
    const parentId = queue.shift();
    let start = 0;

    while (true) {
      const url = `${apiBase}/rest/api/content/${parentId}/child/page?limit=${limit}&start=${start}&expand=ancestors`;
      const payload = await fetchJson(url);
      const children = Array.isArray(payload.results) ? payload.results : [];

      for (const child of children) {
        const childId = String(child.id);
        if (seen.has(childId)) {
          continue;
        }

        seen.add(childId);
        queue.push(childId);

        const detailed = await fetchPageContent(apiBase, childId);
        collected.push({ page: detailed, parentId: String(parentId) });
      }

      if (children.length < limit) {
        break;
      }

      start += limit;
    }

    await emitProgress(runId, {
      status: "Traversing tree (fallback API)...",
      logLine: `Visited parent page ${parentId}, queue size ${queue.length}`
    });
  }

  return collected;
}

async function getConfluenceContext(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, { type: "DOC_HARVEST_GET_CONTEXT" });
    if (response?.ok) {
      return response.context;
    }
  } catch {
    // Continue with script injection.
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"]
  });

  const response = await chrome.tabs.sendMessage(tabId, { type: "DOC_HARVEST_GET_CONTEXT" });
  if (!response?.ok) {
    throw new Error("Unable to detect Confluence context from the active tab.");
  }

  return response.context;
}

async function convertHtmlInTab(tabId, html, baseUrl) {
  const response = await chrome.tabs.sendMessage(tabId, {
    type: "DOC_HARVEST_CONVERT_HTML",
    html,
    baseUrl
  });

  if (!response?.ok) {
    throw new Error(response?.error || "HTML conversion failed.");
  }

  return response;
}

function buildPageStem(page) {
  const titlePart = sanitizeTitleForPath(page.title);
  const base = titlePart || "page";
  return `${base}__${page.id}`;
}

function splitPathSegments(path) {
  return (path || "").split("/").filter(Boolean);
}

function makeRelativePath(fromFilePath, toFilePath) {
  const fromParts = splitPathSegments(fromFilePath);
  const toParts = splitPathSegments(toFilePath);

  fromParts.pop();

  let pivot = 0;
  while (pivot < fromParts.length && pivot < toParts.length && fromParts[pivot] === toParts[pivot]) {
    pivot += 1;
  }

  const up = Array(fromParts.length - pivot).fill("..");
  const down = toParts.slice(pivot);
  const relative = [...up, ...down].join("/");

  return relative || "";
}

function assignExportPaths(pages, rootId) {
  const { byId, childrenByParent } = buildTreeMaps(pages);
  const reserved = new Set();

  function reserveUniqueStem(parentDir, preferredStem) {
    const folderPrefix = parentDir ? `${parentDir}/` : "";
    const base = sanitizeFileSegment(preferredStem) || "page";
    let candidate = base;
    let suffix = 2;

    while (
      reserved.has(`${folderPrefix}${candidate}`) ||
      reserved.has(`${folderPrefix}${candidate}.md`) ||
      reserved.has(`${folderPrefix}${candidate}.pdf`)
    ) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }

    reserved.add(`${folderPrefix}${candidate}`);
    return candidate;
  }

  function walk(pageId, parentDir) {
    const page = byId.get(pageId);
    if (!page) {
      return;
    }

    const stem = reserveUniqueStem(parentDir, buildPageStem(page));
    const ext = page.targetFormat === "pdf" ? "pdf" : "md";
    const folderPrefix = parentDir ? `${parentDir}/` : "";

    page.fileStem = stem;
    page.relativeFilePath = `${folderPrefix}${stem}.${ext}`;
    page.relativeChildrenDir = `${folderPrefix}${stem}`;
    page.fileName = page.relativeFilePath.split("/").pop() || "";

    reserved.add(page.relativeFilePath);

    const children = childrenByParent.get(pageId) || [];
    for (const childId of children) {
      walk(childId, page.relativeChildrenDir);
    }
  }

  walk(String(rootId), "");

  // If API returned pages disconnected from the root tree, keep them grouped.
  const detachedDir = "_detached";
  for (const page of pages) {
    if (page.relativeFilePath) {
      continue;
    }

    const stem = reserveUniqueStem(detachedDir, buildPageStem(page));
    const ext = page.targetFormat === "pdf" ? "pdf" : "md";
    page.fileStem = stem;
    page.relativeFilePath = `${detachedDir}/${stem}.${ext}`;
    page.relativeChildrenDir = `${detachedDir}/${stem}`;
    page.fileName = `${stem}.${ext}`;
    reserved.add(page.relativeFilePath);
  }
}

function buildLinkIndex(pages) {
  const byId = new Map();
  const urlToId = new Map();

  for (const page of pages) {
    byId.set(page.id, page);

    const candidates = [page.sourceUrl, page.webui, page.tinyui].filter(Boolean);

    try {
      candidates.push(`${new URL(page.sourceUrl).origin}/pages/viewpage.action?pageId=${page.id}`);
    } catch {
      // Ignore synthetic candidate if sourceUrl is not parseable.
    }

    for (const candidate of candidates) {
      urlToId.set(normalizeUrlKey(candidate), page.id);

      try {
        const parsed = new URL(candidate);
        parsed.search = "";
        parsed.hash = "";
        urlToId.set(normalizeUrlKey(parsed.toString()), page.id);
      } catch {
        // Ignore malformed candidate.
      }
    }
  }

  return { byId, urlToId };
}

function resolveLinkTarget(href, currentPage, linkIndex) {
  if (!href || href.startsWith("#")) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(href, currentPage.sourceUrl);
  } catch {
    return null;
  }

  const absoluteUrl = parsed.toString();
  const pageIdFromUrl = extractPageIdFromUrl(absoluteUrl);
  if (pageIdFromUrl && linkIndex.byId.has(pageIdFromUrl)) {
    return {
      targetId: pageIdFromUrl,
      hash: parsed.hash || ""
    };
  }

  const direct = linkIndex.urlToId.get(normalizeUrlKey(absoluteUrl));
  if (direct) {
    return {
      targetId: direct,
      hash: parsed.hash || ""
    };
  }

  return null;
}

function rewriteMarkdownLinks(markdown, currentPage, linkIndex) {
  if (!markdown) {
    return markdown;
  }

  return markdown.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (fullMatch, text, rawHref) => {
    const href = rawHref.trim().replace(/^<|>$/g, "");
    const target = resolveLinkTarget(href, currentPage, linkIndex);

    if (!target?.targetId) {
      return fullMatch;
    }

    const targetPage = linkIndex.byId.get(target.targetId);
    if (!targetPage?.relativeFilePath) {
      return fullMatch;
    }

    const relativePath = makeRelativePath(currentPage.relativeFilePath, targetPage.relativeFilePath);
    if (!relativePath && !target.hash) {
      return fullMatch;
    }

    return `[${text}](${encodeURI(relativePath)}${target.hash || ""})`;
  });
}

function buildTreeMaps(pages) {
  const byId = new Map();
  const childrenByParent = new Map();

  for (const page of pages) {
    byId.set(page.id, page);
    const parentKey = page.parentId || "__root__";

    if (!childrenByParent.has(parentKey)) {
      childrenByParent.set(parentKey, []);
    }

    childrenByParent.get(parentKey).push(page.id);
  }

  for (const ids of childrenByParent.values()) {
    ids.sort((a, b) => {
      const aTitle = byId.get(a)?.title || "";
      const bTitle = byId.get(b)?.title || "";
      return aTitle.localeCompare(bTitle);
    });
  }

  return { byId, childrenByParent };
}

function buildIndexMarkdown(pages, rootId, mode) {
  const { byId, childrenByParent } = buildTreeMaps(pages);
  const lines = [];

  lines.push("# Confluence Export Index");
  lines.push("");
  lines.push(`Generated: ${new Date().toISOString()}`);
  lines.push(`Mode: ${mode}`);
  lines.push(`Pages: ${pages.length}`);
  lines.push("");

  function walk(pageId, depth) {
    const page = byId.get(pageId);
    if (!page) {
      return;
    }

    const prefix = "  ".repeat(depth);
    const suffix = page.targetFormat === "pdf" ? " (PDF)" : "";
    const sourcePart = page.sourceUrl ? ` ([source](<${page.sourceUrl}>))` : "";
    lines.push(`${prefix}- [${page.title}](${encodeURI(page.relativeFilePath || page.fileName)})${suffix}${sourcePart}`);

    const children = childrenByParent.get(pageId) || [];
    for (const childId of children) {
      walk(childId, depth + 1);
    }
  }

  walk(String(rootId), 0);

  return `${lines.join("\n")}\n`;
}

function escapeHtml(text) {
  return (text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildTocHtml(pages, rootId, mode) {
  const { byId, childrenByParent } = buildTreeMaps(pages);
  const generatedAt = new Date().toISOString();

  function renderNode(pageId) {
    const page = byId.get(pageId);
    if (!page) {
      return "";
    }

    const children = childrenByParent.get(pageId) || [];
    const formatLabel = page.targetFormat === "pdf" ? "PDF" : "MD";
    const href = encodeURI(page.relativeFilePath || page.fileName || "");

    const sourceHref = page.sourceUrl ? escapeHtml(page.sourceUrl) : "";
    const sourceLink = sourceHref ? `<a class="src" href="${sourceHref}" target="_blank" rel="noopener noreferrer">source</a>` : "";
    const head = `<li><a href="${escapeHtml(href)}" target="_blank">${escapeHtml(page.title)}</a><span class="fmt">${formatLabel}</span>${sourceLink}`;
    if (!children.length) {
      return `${head}</li>`;
    }

    const nested = children.map((childId) => renderNode(childId)).join("");
    return `${head}<ul>${nested}</ul></li>`;
  }

  const rootTree = renderNode(String(rootId));
  const detachedNodes = pages
    .filter((page) => page.id !== String(rootId))
    .filter((page) => {
      if (!page.parentId) {
        return true;
      }

      return !byId.has(String(page.parentId));
    })
    .map((page) => renderNode(page.id))
    .join("");

  const detachedSection = detachedNodes
    ? `<section><h2>Detached Pages</h2><ul>${detachedNodes}</ul></section>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>DocHarvest TOC</title>
  <style>
    :root { font-family: "Segoe UI", Arial, sans-serif; color-scheme: light; }
    body { margin: 24px auto; max-width: 980px; padding: 0 16px 48px; background: #f8fafc; color: #0f172a; }
    h1 { margin: 0 0 8px; }
    .meta { color: #334155; font-size: 14px; margin: 0 0 22px; }
    ul { list-style: none; padding-left: 18px; }
    li { margin: 6px 0; }
    a { color: #0f172a; text-decoration: none; border-bottom: 1px dashed #94a3b8; }
    a:hover { color: #0369a1; border-bottom-color: #0369a1; }
    .fmt { margin-left: 8px; font-size: 11px; border: 1px solid #cbd5e1; border-radius: 999px; padding: 2px 7px; color: #475569; }
    .src { margin-left: 8px; font-size: 12px; color: #0369a1; border-bottom: 1px solid #bae6fd; }
    section { margin-top: 20px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px 14px; }
  </style>
</head>
<body>
  <h1>Confluence Export</h1>
  <p class="meta">Generated: ${escapeHtml(generatedAt)} | Mode: ${escapeHtml(mode)} | Pages: ${pages.length}</p>
  <section>
    <h2>Tree</h2>
    <ul>${rootTree}</ul>
  </section>
  ${detachedSection}
</body>
</html>
`;
}

async function fetchPdfBytes(context, pageId) {
  const contextPath = normalizeContextPath(context.contextPath);
  const withContextBase = `${context.origin}${contextPath}`;
  const candidates = [
    `${withContextBase}/spaces/flyingpdf/pdfpageexport.action?pageId=${pageId}`,
    `${context.origin}/spaces/flyingpdf/pdfpageexport.action?pageId=${pageId}`,
    `${withContextBase}/plugins/servlet/pdf?pageId=${pageId}`,
    `${context.origin}/plugins/servlet/pdf?pageId=${pageId}`
  ];

  const uniqueCandidates = Array.from(new Set(candidates));

  for (const candidate of uniqueCandidates) {
    try {
      const response = await fetch(candidate, {
        credentials: "include",
        headers: {
          Accept: "application/pdf,application/octet-stream,text/html"
        }
      });

      if (!response.ok) {
        continue;
      }

      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength < 4) {
        continue;
      }

      const signature = new TextDecoder().decode(arrayBuffer.slice(0, 4));
      if (signature !== "%PDF") {
        continue;
      }

      return new Uint8Array(arrayBuffer);
    } catch {
      // Try next endpoint.
    }
  }

  throw new Error(`Could not fetch PDF for page ${pageId}.`);
}

async function downloadFromUrl(url, filename, saveAs = false) {
  await chrome.downloads.download({
    url,
    filename,
    saveAs,
    conflictAction: "uniquify"
  });
}

const ZIP_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const index = (crc ^ bytes[i]) & 0xff;
    crc = ZIP_CRC_TABLE[index] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concatBytes(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function normalizeZipPath(path) {
  return (path || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function dosDateTime(date = new Date()) {
  const d = new Date(date);
  let year = d.getFullYear();
  if (year < 1980) {
    year = 1980;
  }

  const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  const dosDate = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { dosTime, dosDate };
}

function u16le(value) {
  const buffer = new Uint8Array(2);
  buffer[0] = value & 0xff;
  buffer[1] = (value >>> 8) & 0xff;
  return buffer;
}

function u32le(value) {
  const buffer = new Uint8Array(4);
  buffer[0] = value & 0xff;
  buffer[1] = (value >>> 8) & 0xff;
  buffer[2] = (value >>> 16) & 0xff;
  buffer[3] = (value >>> 24) & 0xff;
  return buffer;
}

const utf8Encoder = new TextEncoder();

function utf8Bytes(text) {
  return utf8Encoder.encode(text || "");
}

function createZipBytes(rawEntries) {
  const entries = rawEntries
    .map((entry) => ({
      path: normalizeZipPath(entry.path),
      data: entry.data instanceof Uint8Array ? entry.data : utf8Bytes(String(entry.data ?? "")),
      date: entry.date || new Date()
    }))
    .filter((entry) => Boolean(entry.path));

  if (entries.length > 65535) {
    throw new Error("ZIP entry limit exceeded (65535).");
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = utf8Bytes(entry.path);
    const data = entry.data;
    const checksum = crc32(data);
    const { dosTime, dosDate } = dosDateTime(entry.date);

    const localHeader = concatBytes([
      u32le(0x04034b50),
      u16le(20),
      u16le(0),
      u16le(0),
      u16le(dosTime),
      u16le(dosDate),
      u32le(checksum),
      u32le(data.length),
      u32le(data.length),
      u16le(nameBytes.length),
      u16le(0),
      nameBytes
    ]);

    localParts.push(localHeader, data);

    const centralHeader = concatBytes([
      u32le(0x02014b50),
      u16le(20),
      u16le(20),
      u16le(0),
      u16le(0),
      u16le(dosTime),
      u16le(dosDate),
      u32le(checksum),
      u32le(data.length),
      u32le(data.length),
      u16le(nameBytes.length),
      u16le(0),
      u16le(0),
      u16le(0),
      u16le(0),
      u32le(0),
      u32le(offset),
      nameBytes
    ]);

    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const centralOffset = offset;
  const endRecord = concatBytes([
    u32le(0x06054b50),
    u16le(0),
    u16le(0),
    u16le(entries.length),
    u16le(entries.length),
    u32le(centralSize),
    u32le(centralOffset),
    u16le(0)
  ]);

  return concatBytes([...localParts, ...centralParts, endRecord]);
}

function bytesToBase64(bytes) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let output = "";
  let i = 0;

  for (; i + 2 < bytes.length; i += 3) {
    const value = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    output += alphabet[(value >>> 18) & 63];
    output += alphabet[(value >>> 12) & 63];
    output += alphabet[(value >>> 6) & 63];
    output += alphabet[value & 63];
  }

  if (i < bytes.length) {
    const remaining = bytes.length - i;
    const value = (bytes[i] << 16) | (remaining === 2 ? bytes[i + 1] << 8 : 0);
    output += alphabet[(value >>> 18) & 63];
    output += alphabet[(value >>> 12) & 63];
    output += remaining === 2 ? alphabet[(value >>> 6) & 63] : "=";
    output += "=";
  }

  return output;
}

function bytesToDataUrl(bytes, mimeType) {
  return `data:${mimeType};base64,${bytesToBase64(bytes)}`;
}

function textToBytes(content) {
  return utf8Bytes(content || "");
}

function formatRunName(rootTitle) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const titlePart = sanitizeTitleForPath(rootTitle).replace(/\s+/g, "-");
  const name = sanitizeFileSegment(titlePart) || "confluence-export";
  return `${name}-${timestamp}`;
}

async function loadTree(apiBase, rootId, runId) {
  const rootRaw = await fetchPageContent(apiBase, rootId);
  const pagesById = new Map();

  pagesById.set(String(rootRaw.id), normalizePage(rootRaw, apiBase, null));

  try {
    const descendants = await fetchDescendants(apiBase, rootId);

    for (const page of descendants) {
      const normalized = normalizePage(page, apiBase, null);
      pagesById.set(normalized.id, normalized);
    }
  } catch (error) {
    await emitProgress(runId, {
      status: "Descendant API unavailable, using fallback traversal...",
      logLine: `Fallback reason: ${error.message}`
    });

    const descendants = await fetchTreeByChildren(apiBase, rootId, runId);
    for (const item of descendants) {
      const normalized = normalizePage(item.page, apiBase, item.parentId);
      pagesById.set(normalized.id, normalized);
    }
  }

  // Some Confluence responses may omit body.export_view for descendants.
  // Fetch those pages individually to avoid empty exports.
  for (const [pageId, page] of pagesById) {
    if (page.bodyHtml) {
      continue;
    }

    try {
      const detailed = await fetchPageContent(apiBase, pageId);
      const normalized = normalizePage(detailed, apiBase, page.parentId || null);
      pagesById.set(pageId, {
        ...page,
        ...normalized,
        parentId: page.parentId || normalized.parentId
      });

      await emitProgress(runId, {
        status: "Loading page tree...",
        logLine: `Fetched missing body for page ${pageId}`
      });
    } catch {
      await emitProgress(runId, {
        status: "Loading page tree...",
        logLine: `Could not fetch body for page ${pageId}; continuing`
      });
    }
  }

  return Array.from(pagesById.values());
}

async function runExport({ runId, tabId, mode }) {
  await emitProgress(runId, {
    status: "Reading current Confluence page...",
    logLine: "Detecting current page context"
  });

  const context = await getConfluenceContext(tabId);

  if (!context?.isLikelyConfluence) {
    throw new Error("The active tab does not look like a Confluence page.");
  }

  if (!context?.pageId) {
    throw new Error("Could not detect current Confluence pageId from URL or page metadata.");
  }

  const apiBase = `${context.origin}${normalizeContextPath(context.contextPath)}`;

  await emitProgress(runId, {
    status: "Loading page tree...",
    logLine: `Root pageId: ${context.pageId}`
  });

  const pages = await loadTree(apiBase, context.pageId, runId);

  if (!pages.length) {
    throw new Error("No pages found for export.");
  }

  const rootPage = pages.find((page) => page.id === String(context.pageId)) || pages[0];

  await emitProgress(runId, {
    status: "Converting pages...",
    logLine: `Loaded ${pages.length} pages in tree`
  });

  let convertedCount = 0;

  for (const page of pages) {
    if (mode === "pdf") {
      page.targetFormat = "pdf";
      continue;
    }

    const conversion = await convertHtmlInTab(tabId, page.bodyHtml || "", page.sourceUrl || context.url);
    page.markdownRaw = conversion.markdown || "";
    page.isComplex = Boolean(conversion.isComplex);
    page.complexityReasons = Array.isArray(conversion.complexityReasons) ? conversion.complexityReasons : [];

    if (mode === "markdown") {
      page.targetFormat = "md";
    } else {
      page.targetFormat = page.isComplex ? "pdf" : "md";
    }

    convertedCount += 1;

    if (convertedCount % 10 === 0 || convertedCount === pages.length) {
      await emitProgress(runId, {
        status: "Converting pages...",
        logLine: `Converted ${convertedCount}/${pages.length}`
      });
    }
  }

  assignExportPaths(pages, rootPage.id);

  const linkIndex = buildLinkIndex(pages);

  for (const page of pages) {
    if (page.targetFormat !== "md") {
      continue;
    }

    const baseBody = page.markdownRaw?.trim() || "_(No textual content extracted)_";
    const withHeader = `# ${page.title}\n\n${baseBody}\n`;
    page.markdown = rewriteMarkdownLinks(withHeader, page, linkIndex);
  }

  const runName = formatRunName(rootPage.title || context.pageTitle || "confluence-export");
  const archiveRoot = runName;
  const zipEntries = [];

  await emitProgress(runId, {
    status: "Preparing archive...",
    logLine: `Archive root: ${archiveRoot}`
  });

  let exported = 0;
  let processed = 0;
  const errors = [];

  for (const page of pages) {
    try {
      if (page.targetFormat === "md") {
        const content = page.markdown || `# ${page.title}\n\n_(Empty export)_\n`;
        zipEntries.push({
          path: `${archiveRoot}/${page.relativeFilePath || page.fileName}`,
          data: textToBytes(content)
        });
      } else {
        const pdfBytes = await fetchPdfBytes(context, page.id);
        zipEntries.push({
          path: `${archiveRoot}/${page.relativeFilePath || page.fileName}`,
          data: pdfBytes
        });
      }

      exported += 1;
    } catch (error) {
      errors.push({
        pageId: page.id,
        title: page.title,
        message: error.message || String(error)
      });

      const fallbackStem = sanitizeFileSegment(sanitizeTitleForPath(page.title).replace(/\s+/g, "-")) || `page-${page.id}`;
      const fallbackName = `${fallbackStem}-${page.id}-export-error.md`;
      const fallbackContent = [
        `# ${page.title}`,
        "",
        "Export failed for this page.",
        "",
        `- pageId: ${page.id}`,
        `- preferred format: ${page.targetFormat}`,
        `- error: ${error.message || String(error)}`,
        "",
        `- source URL: ${page.sourceUrl}`
      ].join("\n");

      const baseDirParts = splitPathSegments(page.relativeFilePath);
      baseDirParts.pop();
      const baseDir = baseDirParts.join("/");
      const fallbackRelativePath = baseDir ? `${baseDir}/${fallbackName}` : fallbackName;
      page.relativeFilePath = fallbackRelativePath;
      page.targetFormat = "md";

      zipEntries.push({
        path: `${archiveRoot}/${fallbackRelativePath}`,
        data: textToBytes(fallbackContent)
      });
    }

    processed += 1;

    if (processed % 10 === 0 || processed === pages.length) {
      await emitProgress(runId, {
        status: "Preparing archive...",
        logLine: `Processed ${processed}/${pages.length} (success: ${exported}, errors: ${errors.length})`
      });
    }
  }

  const indexMd = buildIndexMarkdown(pages, rootPage.id, mode);
  const tocHtml = buildTocHtml(pages, rootPage.id, mode);
  zipEntries.push({ path: `${archiveRoot}/index.md`, data: textToBytes(indexMd) });
  zipEntries.push({ path: `${archiveRoot}/toc.html`, data: textToBytes(tocHtml) });

  if (errors.length > 0) {
    const reportLines = [
      "# Export Report",
      "",
      `Generated: ${new Date().toISOString()}`,
      `Errors: ${errors.length}`,
      ""
    ];

    for (const err of errors) {
      reportLines.push(`- [${err.pageId}] ${err.title}: ${err.message}`);
    }

    zipEntries.push({
      path: `${archiveRoot}/export-report.md`,
      data: textToBytes(reportLines.join("\n") + "\n")
    });
  }

  await emitProgress(runId, {
    status: "Building ZIP archive...",
    logLine: `Files in archive: ${zipEntries.length}`
  });

  const zipBytes = createZipBytes(zipEntries);
  const zipDataUrl = bytesToDataUrl(zipBytes, "application/zip");

  await emitProgress(runId, {
    status: "Downloading ZIP archive...",
    logLine: `Archive size: ${(zipBytes.length / 1024 / 1024).toFixed(2)} MB`
  });

  await downloadFromUrl(zipDataUrl, `${runName}.zip`, true);

  await emitProgress(runId, {
    status: errors.length ? "Export completed with warnings" : "Export completed",
    logLine: errors.length
      ? `Finished with ${errors.length} warning(s). ZIP: ${runName}.zip`
      : `Finished successfully. ZIP: ${runName}.zip`,
    done: true
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return;
  }

  if (message.type === "DOC_HARVEST_START_EXPORT") {
    const runId = crypto.randomUUID();

    const tabId = message.tabId;
    const mode = ["auto", "markdown", "pdf"].includes(message.mode) ? message.mode : "auto";

    runExport({ runId, tabId, mode }).catch(async (error) => {
      await emitProgress(runId, {
        status: "Export failed",
        logLine: error.message || String(error),
        done: true
      });
    });

    sendResponse({ ok: true, runId });
    return true;
  }
});
