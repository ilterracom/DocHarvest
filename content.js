function decodeHtmlEntities(input) {
  const textarea = document.createElement("textarea");
  textarea.innerHTML = input;
  return textarea.value;
}

function cleanText(value) {
  return value.replace(/\s+/g, " ").trim();
}

function escapeMarkdown(text) {
  return text.replace(/([\\`*_{}\[\]()#+!|>])/g, "\\$1");
}

function getPageIdFromUrl(url) {
  try {
    const parsed = new URL(url);
    const queryPageId = parsed.searchParams.get("pageId");
    if (queryPageId && /^\d+$/.test(queryPageId)) {
      return queryPageId;
    }

    const matches = parsed.pathname.match(/\/pages\/(\d+)\b/);
    if (matches?.[1]) {
      return matches[1];
    }

    return null;
  } catch {
    return null;
  }
}

function detectContextPath() {
  const meta = document.querySelector('meta[name="ajs-context-path"]');
  if (meta?.content !== undefined) {
    return meta.content || "";
  }

  if (location.pathname.startsWith("/wiki/")) {
    return "/wiki";
  }

  return "";
}

function collectConfluenceContext() {
  const pageIdMeta = document.querySelector('meta[name="ajs-page-id"]')?.content || null;
  const pageId = pageIdMeta || getPageIdFromUrl(location.href);
  const contextPath = detectContextPath();
  const title =
    document.querySelector('meta[property="og:title"]')?.content ||
    document.querySelector("h1")?.textContent ||
    document.title ||
    "Untitled";

  const isLikelyConfluence =
    Boolean(pageId) ||
    location.pathname.includes("/spaces/") ||
    location.pathname.includes("/display/") ||
    location.pathname.includes("/pages/");

  return {
    url: location.href,
    origin: location.origin,
    contextPath,
    pageId,
    pageTitle: cleanText(title),
    isLikelyConfluence
  };
}

function normalizeWhitespace(text) {
  return text.replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n");
}

function analyzeComplexity(doc) {
  const reasons = new Set();

  if (doc.querySelector("img")) reasons.add("images");
  if (doc.querySelector("table")) reasons.add("tables");
  if (doc.querySelector("svg, canvas, iframe, object, embed, video, audio")) reasons.add("rich-media");
  if (doc.querySelector("a[href*='/download/attachments/']")) reasons.add("attachments");
  if (doc.querySelector("[data-macro-name], [data-node-type='extension'], .ak-renderer-extension")) {
    reasons.add("macros");
  }

  return {
    isComplex: reasons.size > 0,
    reasons: Array.from(reasons)
  };
}

function resolveHref(href, baseUrl) {
  if (!href) {
    return "";
  }

  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return href;
  }
}

function toMarkdownFromHtml(html, baseUrl) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, "text/html");

  doc.querySelectorAll("script, style, noscript").forEach((node) => node.remove());

  function convertChildren(node, depth = 0) {
    return Array.from(node.childNodes)
      .map((child) => convertNode(child, depth))
      .join("");
  }

  function convertList(node, ordered, depth) {
    let out = "";
    let index = 1;

    for (const child of node.children) {
      if (child.tagName?.toLowerCase() !== "li") {
        continue;
      }

      const prefix = ordered ? `${index}. ` : "- ";
      const indent = "  ".repeat(depth);

      const childParts = [];
      const nestedParts = [];

      for (const liNode of child.childNodes) {
        const tag = liNode.nodeType === Node.ELEMENT_NODE ? liNode.tagName.toLowerCase() : null;
        if (tag === "ul" || tag === "ol") {
          nestedParts.push(convertList(liNode, tag === "ol", depth + 1));
        } else {
          childParts.push(convertNode(liNode, depth + 1));
        }
      }

      const content = cleanText(normalizeWhitespace(childParts.join(""))) || "Item";
      out += `${indent}${prefix}${content}\n`;

      if (nestedParts.length) {
        out += `${nestedParts.join("")}\n`;
      }

      index += 1;
    }

    return out;
  }

  function convertTable(tableNode) {
    const rows = Array.from(tableNode.querySelectorAll("tr"));
    if (!rows.length) {
      return "";
    }

    const bodyRows = rows.map((row) =>
      Array.from(row.querySelectorAll("th, td")).map((cell) => cleanText(convertChildren(cell).trim()))
    );

    const width = Math.max(...bodyRows.map((row) => row.length), 1);
    const header = bodyRows[0].concat(Array(Math.max(0, width - bodyRows[0].length)).fill(""));
    let out = `| ${header.join(" | ")} |\n`;
    out += `| ${Array(width).fill("---").join(" | ")} |\n`;

    for (const row of bodyRows.slice(1)) {
      const normalized = row.concat(Array(Math.max(0, width - row.length)).fill(""));
      out += `| ${normalized.join(" | ")} |\n`;
    }

    return `${out}\n`;
  }

  function convertNode(node, depth = 0) {
    if (node.nodeType === Node.TEXT_NODE) {
      return escapeMarkdown(node.textContent || "");
    }

    if (node.nodeType !== Node.ELEMENT_NODE) {
      return "";
    }

    const tag = node.tagName.toLowerCase();

    switch (tag) {
      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const level = Number(tag[1]);
        return `${"#".repeat(level)} ${cleanText(convertChildren(node).trim())}\n\n`;
      }
      case "p":
        return `${convertChildren(node, depth).trim()}\n\n`;
      case "br":
        return "  \n";
      case "strong":
      case "b":
        return `**${convertChildren(node, depth).trim()}**`;
      case "em":
      case "i":
        return `*${convertChildren(node, depth).trim()}*`;
      case "code": {
        if (node.parentElement?.tagName.toLowerCase() === "pre") {
          return node.textContent || "";
        }

        return `\`${(node.textContent || "").replace(/`/g, "\\`")}\``;
      }
      case "pre": {
        const code = (node.textContent || "").replace(/\s+$/, "");
        return `\`\`\`\n${code}\n\`\`\`\n\n`;
      }
      case "ul":
        return `${convertList(node, false, depth)}\n`;
      case "ol":
        return `${convertList(node, true, depth)}\n`;
      case "blockquote": {
        const raw = convertChildren(node, depth).trim();
        const lines = raw
          .split("\n")
          .map((line) => `> ${line.trim()}`)
          .join("\n");
        return `${lines}\n\n`;
      }
      case "a": {
        const href = resolveHref(node.getAttribute("href") || "", baseUrl);
        const text = cleanText(convertChildren(node, depth)) || href;
        return href ? `[${text}](${href})` : text;
      }
      case "img": {
        const src = resolveHref(node.getAttribute("src") || "", baseUrl);
        const alt = escapeMarkdown(node.getAttribute("alt") || "Image");
        return src ? `![${alt}](${src})` : "";
      }
      case "hr":
        return "---\n\n";
      case "table":
        return convertTable(node);
      case "li":
        return `- ${cleanText(convertChildren(node, depth))}\n`;
      case "div":
      case "section":
      case "article":
      case "main":
      case "header":
      case "footer":
      case "figure":
      case "figcaption":
        return `${convertChildren(node, depth)}\n`;
      case "span":
      case "small":
      case "sup":
      case "sub":
      case "u":
      case "mark":
      case "time":
      case "label":
        return convertChildren(node, depth);
      default:
        return convertChildren(node, depth);
    }
  }

  const body = doc.body || doc.documentElement;
  const markdown = normalizeWhitespace(convertChildren(body, 0))
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]+\n/g, "\n")
    .trim();

  return markdown ? `${decodeHtmlEntities(markdown)}\n` : "";
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || typeof message !== "object") {
    return;
  }

  if (message.type === "DOC_HARVEST_GET_CONTEXT") {
    sendResponse({ ok: true, context: collectConfluenceContext() });
    return;
  }

  if (message.type === "DOC_HARVEST_CONVERT_HTML") {
    try {
      const parser = new DOMParser();
      const parsed = parser.parseFromString(message.html || "", "text/html");
      const complexity = analyzeComplexity(parsed);
      const markdown = toMarkdownFromHtml(message.html || "", message.baseUrl || location.origin);

      sendResponse({
        ok: true,
        markdown,
        isComplex: complexity.isComplex,
        complexityReasons: complexity.reasons
      });
    } catch (error) {
      sendResponse({ ok: false, error: error.message || String(error) });
    }

    return true;
  }
});
