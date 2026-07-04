#!/usr/bin/env node

import { connect } from "./cdp.js";

const DEBUG = process.env.DEBUG === "1";
const log = DEBUG ? (...args) => console.error("[debug]", ...args) : () => {};

// Global timeout
const globalTimeout = setTimeout(() => {
  console.error("✗ Global timeout exceeded (15s)");
  process.exit(1);
}, 15000);

const checkScript = `
(function() {
  const found = [];

  // HTTP status
  const nav = performance.getEntriesByType('navigation')[0];
  const status = nav ? nav.responseStatus : null;
  if (status === 403 || status === 429) {
    found.push('HTTP ' + status);
  }

  // Page title
  const title = document.title.toLowerCase();
  const blockedTitles = [
    'just a moment', 'attention required', 'access denied',
    'robot check', 'are you a robot', 'security check',
    'please wait', 'checking your browser', 'verify you are human'
  ];
  for (const t of blockedTitles) {
    if (title.includes(t)) { found.push('title: "' + document.title + '"'); break; }
  }

  // Body text (first 5000 chars to keep it fast)
  const bodyText = (document.body?.innerText || '').slice(0, 5000).toLowerCase();
  const blockedPhrases = [
    'verify you are human', 'are you a robot', 'unusual traffic',
    'please complete the security check', 'enable javascript and cookies',
    'ray id', 'checking if the site connection is secure',
    'please stand by', 'needs to review the security of your connection'
  ];
  for (const phrase of blockedPhrases) {
    if (bodyText.includes(phrase)) { found.push('text: "' + phrase + '"'); break; }
  }

  // Cloudflare
  if (document.querySelector('#challenge-running, #challenge-stage, .cf-turnstile, #cf-challenge-running, #turnstile-wrapper')) {
    found.push('cloudflare challenge element');
  }
  const scripts = document.querySelectorAll('script');
  for (const s of scripts) {
    if ((s.textContent || '').includes('__cf_chl_opt')) { found.push('cloudflare __cf_chl_opt'); break; }
  }

  // reCAPTCHA
  if (document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, #recaptcha')) {
    found.push('reCAPTCHA');
  }

  // hCaptcha
  if (document.querySelector('iframe[src*="hcaptcha"], .h-captcha')) {
    found.push('hCaptcha');
  }

  // PerimeterX
  if (document.querySelector('#px-captcha, ._pxCaptcha')) {
    found.push('PerimeterX');
  }

  // DataDome
  if (document.querySelector('#datadome-captcha, iframe[src*="datadome"]')) {
    found.push('DataDome');
  }

  // Akamai
  if (document.querySelector('#ak-challenge, #akamai-challenge')) {
    found.push('Akamai');
  }

  return JSON.stringify({ blocked: found.length > 0, signals: found, url: location.href });
})()
`;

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

  log("checking for bot protection...");
  const raw = await cdp.evaluate(sessionId, checkScript);
  const result = JSON.parse(raw);

  if (result.blocked) {
    console.log("⚠ BLOCKED — bot protection detected on", result.url);
    for (const signal of result.signals) {
      console.log("  •", signal);
    }
    console.log("\nAsk the user to solve this before continuing.");
  } else {
    console.log("✓ No bot protection detected on", result.url);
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
