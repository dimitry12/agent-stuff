---
name: web-browser
description: "Allows to interact with web pages by performing actions such as clicking buttons, filling out forms, and navigating links. It works by remote controlling Google Chrome or Chromium browsers using the Chrome DevTools Protocol (CDP). When Claude needs to browse the web, it can use this skill to do so."
license: Stolen from Mario
---

# Web Browser Skill

Minimal CDP tools for collaborative site exploration.

## Start Chrome

```bash
~/.pi/agent/skills/web-browser/scripts/start.js
```

Start Chrome on `:9222` with remote debugging.

## Navigate

```bash
~/.pi/agent/skills/web-browser/scripts/nav.js https://example.com
~/.pi/agent/skills/web-browser/scripts/nav.js https://example.com --new
```

Navigate current tab or open new tab.

## Evaluate JavaScript

```bash
~/.pi/agent/skills/web-browser/scripts/eval.js 'document.title'
~/.pi/agent/skills/web-browser/scripts/eval.js 'document.querySelectorAll("a").length'
~/.pi/agent/skills/web-browser/scripts/eval.js 'JSON.stringify(Array.from(document.querySelectorAll("a")).map(a => ({ text: a.textContent.trim(), href: a.href })).filter(link => !link.href.startsWith("https://")))'
```

Execute JavaScript in active tab (async context).  Be careful with string escaping, best to use single quotes.

## Screenshot

```bash
~/.pi/agent/skills/web-browser/scripts/screenshot.js
```

Screenshot current viewport, returns temp file path

## Pick Elements

```bash
~/.pi/agent/skills/web-browser/scripts/pick.js "Click the submit button"
```

**IMPORTANT**: Use this tool when the user wants to select specific DOM elements on the page. This launches an interactive picker that lets the user click elements to select them. The user can select multiple elements (Cmd/Ctrl+Click) and press Enter when done. The tool returns CSS selectors for the selected elements.

Common use cases:
- User says "I want to click that button" → Use this tool to let them select it
- User says "extract data from these items" → Use this tool to let them select the elements
- When you need specific selectors but the page structure is complex or ambiguous

## View Cookies

```bash
~/.pi/agent/skills/web-browser/scripts/cookies.js
```

Display all cookies for the current tab including domain, path, httpOnly, and secure flags. Useful for debugging authentication or session issues.

## Extract Page Content

```bash
~/.pi/agent/skills/web-browser/scripts/content.js https://example.com
~/.pi/agent/skills/web-browser/scripts/content.js https://en.wikipedia.org/wiki/Rust_(programming_language)
```

Navigate to a URL and extract readable content as markdown. Uses Mozilla Readability for article extraction and Turndown for HTML-to-markdown conversion. Works on JS-rendered pages (waits for load).

## Google Search Results

```bash
~/.pi/agent/skills/web-browser/scripts/google-results.js
```

Extract search results (title, URL, snippet) from the current Google search results page. Navigate to a Google search first, then run this to parse the results.

```bash
~/.pi/agent/skills/web-browser/scripts/nav.js 'https://www.google.com/search?q=site%3Areddit.com+cloud+run+timeout' && ~/.pi/agent/skills/web-browser/scripts/google-results.js
```

## Dismiss Cookie Dialogs

```bash
~/.pi/agent/skills/web-browser/scripts/dismiss-cookies.js          # Accept cookies
~/.pi/agent/skills/web-browser/scripts/dismiss-cookies.js --reject # Reject cookies (where possible)
```

Automatically dismisses EU cookie consent dialogs.

Run after navigating to a page:
```bash
~/.pi/agent/skills/web-browser/scripts/nav.js https://example.com && ~/.pi/agent/skills/web-browser/scripts/dismiss-cookies.js
```

## Background Logging (Console + Errors + Network)

Automatically started by `start.js` and writes JSONL logs to:

```
~/.cache/agent-web/logs/YYYY-MM-DD/<targetId>.jsonl
```

Manually start:
```bash
~/.pi/agent/skills/web-browser/scripts/watch.js
```

Tail latest log:
```bash
~/.pi/agent/skills/web-browser/scripts/logs-tail.js           # dump current log and exit
~/.pi/agent/skills/web-browser/scripts/logs-tail.js --follow  # keep following
```

Summarize network responses:
```bash
~/.pi/agent/skills/web-browser/scripts/net-summary.js
```

## Check for Bot Protection

```bash
~/.pi/agent/skills/web-browser/scripts/check-blocked.js
```

Detect CAPTCHA or anti-bot protection on the current page. Checks for Cloudflare, reCAPTCHA, hCaptcha, PerimeterX, DataDome, Akamai, HTTP 403/429, and common block phrases.

Run after navigating to a page:
```bash
~/.pi/agent/skills/web-browser/scripts/nav.js https://example.com && ~/.pi/agent/skills/web-browser/scripts/check-blocked.js
```

## CAPTCHA & Bot Protection

**IMPORTANT**: If `check-blocked.js` reports a block, or you encounter any CAPTCHA, bot detection, anti-automation challenge, or access block (e.g., Cloudflare, reCAPTCHA, hCaptcha, "verify you are human", 403/429 responses), **stop and ask the user to solve it**. Do not attempt to bypass, solve, or work around it yourself. Do not abandon the blocked path or try an alternative route — the user will help resolve it, then you can continue.

## When to Use

- Testing frontend code in a real browser
- Interacting with pages that require JavaScript
- When user needs to visually see or interact with a page
- Debugging authentication or session issues
- Scraping dynamic content that requires JS execution

---

## Efficiency Guide

### DOM Inspection Over Screenshots

**Don't** take screenshots to see page state. **Do** parse the DOM directly:

```javascript
// Get page structure
document.body.innerHTML.slice(0, 5000)

// Find interactive elements
Array.from(document.querySelectorAll('button, input, [role="button"]')).map(e => ({
  id: e.id,
  text: e.textContent.trim(),
  class: e.className
}))
```

### Complex Scripts in Single Calls

Wrap everything in an IIFE to run multi-statement code:

```javascript
(function() {
  // Multiple operations
  const data = document.querySelector('#target').textContent;
  const buttons = document.querySelectorAll('button');
  
  // Interactions
  buttons[0].click();
  
  // Return results
  return JSON.stringify({ data, buttonCount: buttons.length });
})()
```

### Batch Interactions

**Don't** make separate calls for each click. **Do** batch them:

```javascript
(function() {
  const actions = ["btn1", "btn2", "btn3"];
  actions.forEach(id => document.getElementById(id).click());
  return "Done";
})()
```

### Typing/Input Sequences

```javascript
(function() {
  const text = "HELLO";
  for (const char of text) {
    document.getElementById("key-" + char).click();
  }
  document.getElementById("submit").click();
  return "Submitted: " + text;
})()
```

### Reading App/Game State

Extract structured state in one call:

```javascript
(function() {
  const state = {
    score: document.querySelector('.score')?.textContent,
    status: document.querySelector('.status')?.className,
    items: Array.from(document.querySelectorAll('.item')).map(el => ({
      text: el.textContent,
      active: el.classList.contains('active')
    }))
  };
  return JSON.stringify(state, null, 2);
})()
```

### Waiting for Updates

If DOM updates after actions, add a small delay with bash:

```bash
sleep 0.5 && ~/.pi/agent/skills/web-browser/scripts/eval.js '...'
```

### Investigate Before Interacting

Always start by understanding the page structure:

```javascript
(function() {
  return {
    title: document.title,
    forms: document.forms.length,
    buttons: document.querySelectorAll('button').length,
    inputs: document.querySelectorAll('input').length,
    mainContent: document.body.innerHTML.slice(0, 3000)
  };
})()
```

Then target specific elements based on what you find.
