#!/usr/bin/env node

import { connect } from "./cdp.js";

const DEBUG = process.env.DEBUG === "1";
const log = DEBUG ? (...args) => console.error("[debug]", ...args) : () => {};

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

  log("getting cookies...");
  const { cookies } = await cdp.send("Network.getCookies", {}, sessionId);

  if (cookies.length === 0) {
    console.log("No cookies for current tab.");
  } else {
    for (const cookie of cookies) {
      console.log(`${cookie.name}: ${cookie.value}`);
      console.log(`  domain: ${cookie.domain}`);
      console.log(`  path: ${cookie.path}`);
      console.log(`  httpOnly: ${cookie.httpOnly}`);
      console.log(`  secure: ${cookie.secure}`);
      console.log("");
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
