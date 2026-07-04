#!/usr/bin/env node

import { connect } from "./cdp.js";
import { Readability } from "@mozilla/readability";
import { JSDOM } from "jsdom";
import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";

const DEBUG = process.env.DEBUG === "1";
const log = DEBUG ? (...args) => console.error("[debug]", ...args) : () => {};

const url = process.argv[2];

if (!url) {
  console.log("Usage: content.js <url>");
  console.log("\nExtracts readable content from a URL as markdown.");
  console.log("\nExamples:");
  console.log("  content.js https://example.com");
  console.log("  content.js https://en.wikipedia.org/wiki/Rust_(programming_language)");
  process.exit(1);
}

function htmlToMarkdown(html) {
  const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
  turndown.use(gfm);
  turndown.addRule("removeEmptyLinks", {
    filter: (node) => node.nodeName === "A" && !node.textContent?.trim(),
    replacement: () => "",
  });
  return turndown
    .turndown(html)
    .replace(/\[\\?\[\s*\\?\]\]\([^)]*\)/g, "")
    .replace(/ +/g, " ")
    .replace(/\s+,/g, ",")
    .replace(/\s+\./g, ".")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Global timeout
const globalTimeout = setTimeout(() => {
  console.error("✗ Global timeout exceeded (45s)");
  process.exit(1);
}, 45000);

try {
  log("connecting...");
  const cdp = await connect(5000);

  log("getting pages...");
  const pages = await cdp.getPages();
  const page = pages.at(-1);

  if (!page) {
    console.error("✗ No active tab found");
    process.exit(1);
  }

  log("attaching to page...");
  const sessionId = await cdp.attachToPage(page.targetId);

  // Enable Page domain for navigation lifecycle
  await cdp.send("Page.enable", {}, sessionId);

  log("navigating to", url, "...");
  await cdp.send("Page.navigate", { url }, sessionId, 30000);

  // Wait for load event then a bit more for JS rendering
  await new Promise((resolve) => {
    const timeout = setTimeout(resolve, 10000);
    cdp.on("Page.loadEventFired", () => {
      clearTimeout(timeout);
      setTimeout(resolve, 2000); // extra time for JS-rendered content
    });
  });

  log("extracting DOM...");
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true }, sessionId);
  const { outerHTML } = await cdp.send("DOM.getOuterHTML", { nodeId: root.nodeId }, sessionId);

  // Get final URL after redirects
  const finalUrl = await cdp.evaluate(sessionId, "window.location.href");

  log("parsing with Readability...");
  const doc = new JSDOM(outerHTML, { url: finalUrl });
  const reader = new Readability(doc.window.document);
  const article = reader.parse();

  let content;
  if (article && article.content) {
    content = htmlToMarkdown(article.content);
  } else {
    // Fallback: strip non-content elements, find main content area
    log("Readability failed, using fallback...");
    const fallbackDoc = new JSDOM(outerHTML, { url: finalUrl });
    const fallbackBody = fallbackDoc.window.document;
    fallbackBody.querySelectorAll("script, style, noscript, nav, header, footer, aside").forEach((el) => el.remove());
    const main = fallbackBody.querySelector("main, article, [role='main'], .content, #content") || fallbackBody.body;
    const fallbackHtml = main?.innerHTML || "";
    if (fallbackHtml.trim().length > 100) {
      content = htmlToMarkdown(fallbackHtml);
    } else {
      content = "(Could not extract content)";
    }
  }

  console.log(`URL: ${finalUrl}`);
  if (article?.title) console.log(`Title: ${article.title}`);
  console.log("");
  console.log(content);

  log("closing...");
  cdp.close();
  log("done");
} catch (e) {
  console.error("✗", e.message);
  process.exit(1);
} finally {
  clearTimeout(globalTimeout);
  setTimeout(() => process.exit(0), 100);
}
