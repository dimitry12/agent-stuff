#!/usr/bin/env node

import { connect } from "./cdp.js";

const DEBUG = process.env.DEBUG === "1";
const log = DEBUG ? (...args) => console.error("[debug]", ...args) : () => {};

const DEFAULTS = {
  lodge: "YLOL",
  start: "2026-06-01",
  end: "2026-07-31",
  nights: "3",
  json: false,
};

function usage() {
  console.log("Usage: yellowstone-lodge-check.js [options]");
  console.log("");
  console.log("Checks Yellowstone Xanterra lodge room availability from inside Chrome.");
  console.log("This is useful when Python requests are blocked by Cloudflare but Chrome can load the API.");
  console.log("");
  console.log("Options:");
  console.log(`  --lodge <code>   Lodge/property code. Default: ${DEFAULTS.lodge}`);
  console.log(`  --start <date>   Arrival lower bound, YYYY-MM-DD. Default: ${DEFAULTS.start}`);
  console.log(`  --end <date>     Checkout upper bound, YYYY-MM-DD. Default: ${DEFAULTS.end}`);
  console.log(`  --nights <n>     Consecutive nights. Default: ${DEFAULTS.nights}`);
  console.log("  --json           Print raw JSON only");
  console.log("  --help           Show this help");
  console.log("");
  console.log("Example:");
  console.log("  yellowstone-lodge-check.js --lodge YLOL --start 2026-06-01 --end 2026-07-31 --nights 3");
}

function parseArgs(argv) {
  const args = { ...DEFAULTS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    if (arg === "--json") {
      args.json = true;
      continue;
    }
    if (["--lodge", "--start", "--end", "--nights"].includes(arg)) {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} requires a value`);
      args[arg.slice(2)] = value;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function parseDate(dateString, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateString)) {
    throw new Error(`${name} must be YYYY-MM-DD: ${dateString}`);
  }
  const [year, month, day] = dateString.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day));
}

function addDays(date, days) {
  const copy = new Date(date.getTime());
  copy.setUTCDate(copy.getUTCDate() + days);
  return copy;
}

function formatIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

function monthStartsBetween(start, end) {
  const months = [];
  const current = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  while (current <= last) {
    months.push(formatIsoDate(current));
    current.setUTCMonth(current.getUTCMonth() + 1);
  }
  return months;
}

function formatCurrency(value) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return "";
  return `$${Number(value).toFixed(0)}`;
}

function printTable(result) {
  console.log(
    `Yellowstone lodge availability: ${result.lodge} (${result.start} -> ${result.end}, ${result.nights} night${result.nights === 1 ? "" : "s"})`
  );
  console.log(`Checked months: ${result.checkedMonths.join(", ")}`);
  console.log("");

  if (result.availabilities.length === 0) {
    console.log("No availability found.");
    return;
  }

  for (const item of result.availabilities) {
    console.log(`${item.arrival} -> ${item.checkout}`);
    console.log(`  ${item.title || item.roomCode} (${item.roomCode})`);
    console.log(`  ${item.available} available, total price ${formatCurrency(item.totalPrice)}, max occupancy ${item.occupancyMax ?? ""}`);
  }
}

const globalTimeout = setTimeout(() => {
  console.error("✗ Global timeout exceeded (60s)");
  process.exit(1);
}, 60000);

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    process.exit(0);
  }

  const start = parseDate(args.start, "--start");
  const end = parseDate(args.end, "--end");
  const nights = Number.parseInt(args.nights, 10);
  if (!Number.isInteger(nights) || nights < 1) {
    throw new Error(`--nights must be a positive integer: ${args.nights}`);
  }
  if (end <= start) {
    throw new Error("--end must be after --start");
  }

  const months = monthStartsBetween(start, addDays(end, -1));
  const firstRoomsUrl = `https://webapi.xanterra.net/v1/api/availability/rooms/yellowstonenationalparklodges/${encodeURIComponent(args.lodge)}?date=${months[0]}&limit=31&nights=${nights}`;

  log("connecting...");
  const cdp = await connect(5000);

  log("getting pages...");
  const pages = await cdp.getPages();
  const page = pages.at(-1);
  if (!page) {
    console.error("✗ No active tab found. Start Chrome first with start.js");
    process.exit(1);
  }

  log("attaching to page...");
  const sessionId = await cdp.attachToPage(page.targetId);

  // Navigate to the API origin first so subsequent fetch() calls run from the same origin.
  log("navigating to Xanterra API origin...");
  await cdp.navigate(sessionId, firstRoomsUrl, 30000);

  log("evaluating browser fetch check...");
  const browserArgs = {
    lodge: args.lodge,
    start: args.start,
    end: args.end,
    nights,
    months,
  };
  const expression = `
    (async function(input) {
      const parseIsoDate = (dateString) => {
        const [year, month, day] = dateString.split("-").map(Number);
        return new Date(Date.UTC(year, month - 1, day));
      };
      const parseUsDate = (dateString) => {
        const [month, day, year] = dateString.split("/").map(Number);
        return new Date(Date.UTC(year, month - 1, day));
      };
      const addDays = (date, days) => {
        const copy = new Date(date.getTime());
        copy.setUTCDate(copy.getUTCDate() + days);
        return copy;
      };
      const formatIsoDate = (date) => date.toISOString().slice(0, 10);
      const start = parseIsoDate(input.start);
      const end = parseIsoDate(input.end);
      const propertyUrl = \`https://webapi.xanterra.net/v1/api/property/rooms/yellowstonenationalparklodges/\${encodeURIComponent(input.lodge)}\`;
      const propertyResp = await fetch(propertyUrl);
      if (!propertyResp.ok) {
        throw new Error(\`Property request failed: HTTP \${propertyResp.status}\`);
      }
      const properties = await propertyResp.json();
      const availabilities = [];
      const responses = [];
      for (const month of input.months) {
        const roomsUrl = \`https://webapi.xanterra.net/v1/api/availability/rooms/yellowstonenationalparklodges/\${encodeURIComponent(input.lodge)}?date=\${month}&limit=31&nights=\${input.nights}\`;
        const roomsResp = await fetch(roomsUrl);
        responses.push({ month, status: roomsResp.status, ok: roomsResp.ok, url: roomsUrl });
        if (!roomsResp.ok) continue;
        const rooms = await roomsResp.json();
        for (const [arrival, daily] of Object.entries(rooms.availability || {})) {
          const arrivalDate = parseUsDate(arrival);
          const checkoutDate = addDays(arrivalDate, input.nights);
          if (arrivalDate < start || checkoutDate > end) continue;
          for (const room of daily.rooms || []) {
            if ((room.available || 0) <= 0) continue;
            const info = properties[room.roomCode] || {};
            availabilities.push({
              arrival,
              checkout: formatIsoDate(checkoutDate),
              nights: input.nights,
              lodge: input.lodge,
              roomCode: room.roomCode,
              title: info.title || null,
              available: room.available,
              totalPrice: room.price,
              occupancyBase: info.occupancyBase ?? null,
              occupancyMax: info.occupancyMax ?? null,
              type: info.type ?? null,
            });
          }
        }
      }
      availabilities.sort((a, b) => a.arrival.localeCompare(b.arrival) || a.roomCode.localeCompare(b.roomCode));
      return {
        lodge: input.lodge,
        start: input.start,
        end: input.end,
        nights: input.nights,
        checkedMonths: input.months,
        responses,
        availabilities,
      };
    })(${JSON.stringify(browserArgs)})
  `;

  const result = await cdp.evaluate(sessionId, expression, 45000);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printTable(result);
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
