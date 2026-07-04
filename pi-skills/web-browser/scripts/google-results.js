#!/usr/bin/env node

import { connect } from "./cdp.js";

const DEBUG = process.env.DEBUG === "1";
const log = DEBUG ? (...args) => console.error("[debug]", ...args) : () => {};

const usage = () => {
  console.log("Usage: google-results.js");
  console.log("\nExtracts search results (title, URL, snippet) from the current Google results page.");
  console.log("\nExamples:");
  console.log('  nav.js "https://www.google.com/search?q=cloud+run+timeout" && google-results.js');
  process.exit(1);
};

if (process.argv.includes("--help") || process.argv.includes("-h")) usage();

// Global timeout
const globalTimeout = setTimeout(() => {
  console.error("✗ Global timeout exceeded (15s)");
  process.exit(1);
}, 15000);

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

  log("extracting results...");
  const results = await cdp.evaluate(
    sessionId,
    `(function() {
      const results = [];
      const headings = document.querySelectorAll("a h3");
      headings.forEach(h3 => {
        const a = h3.closest("a");
        if (!a) return;
        const container = a.closest("div");
        const parent = container ? container.parentElement : null;
        let snippet = "";
        if (parent) {
          for (const span of parent.querySelectorAll("span, div.VwiC3b, [data-sncf]")) {
            const text = span.textContent.trim();
            if (text.length > 40 && !span.querySelector("h3") && !span.querySelector("a h3")) {
              snippet = text;
              break;
            }
          }
        }
        results.push({
          title: h3.textContent.trim(),
          url: a.href,
          snippet: snippet
        });
      });
      return results;
    })()`
  );

  if (!results || results.length === 0) {
    console.log("No results found on this page. Is it a Google search results page?");
  } else {
    for (let i = 0; i < results.length; i++) {
      if (i > 0) console.log("");
      console.log(`${i + 1}. ${results[i].title}`);
      console.log(`   ${results[i].url}`);
      if (results[i].snippet) console.log(`   ${results[i].snippet}`);
    }
  }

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
