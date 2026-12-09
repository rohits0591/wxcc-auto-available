#!/usr/bin/env node
/**
 * Adds the auto-available headless widget to an existing WxCC Desktop Layout.
 *
 * Usage:
 *   node tools/merge-layout.cjs <your-layout.json> <script-url> [output.json] [idleAuxCodeId]
 *
 * - Download your team's current layout (or the Global layout) from
 *   Control Hub > Contact Center > Desktop Layouts first, so nothing you
 *   already have (AI Assistant, custom widgets, nav pages) is lost.
 * - Applies to the "agent" and "supervisorAgent" personas (the ones that take contacts).
 * - If the layout already has a headless area, the widget is ADDED next to the
 *   existing headless widgets instead of replacing them.
 */
const fs = require("fs");
const path = require("path");

const [, , inFile, scriptUrl, outFile, idleCode] = process.argv;
if (!inFile || !scriptUrl) {
  console.error("Usage: node tools/merge-layout.cjs <layout.json> <https-script-url> [output.json] [idleAuxCodeId]");
  process.exit(1);
}
if (!/^https:\/\//i.test(scriptUrl)) console.warn("WARNING: script URL is not https:// - Desktop will block it in production.");

const layout = JSON.parse(fs.readFileSync(inFile, "utf8"));
const block = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "layout", "headless-auto-available.json"), "utf8"));
const widget = block.widgets.autoAvailable;
widget.script = scriptUrl;
if (idleCode) widget.properties.idleAuxCodeId = idleCode;

let touched = 0;
for (const persona of ["agent", "supervisorAgent"]) {
  const p = layout[persona];
  if (!p || !p.area) continue;
  const h = p.area.headless;
  if (!h || !h.widgets) {
    p.area.headless = JSON.parse(JSON.stringify(block));
    p.area.headless.widgets.autoAvailable = widget;
  } else {
    // keep existing headless widgets, add ours as a new column
    h.widgets.autoAvailable = widget;
    h.layout = h.layout || { areas: [[]], size: { cols: [], rows: [1] } };
    const row = h.layout.areas[0] || (h.layout.areas[0] = []);
    if (!row.includes("autoAvailable")) {
      row.push("autoAvailable");
      h.layout.size = h.layout.size || { rows: [1] };
      h.layout.size.cols = row.map(() => 1);
    }
  }
  touched++;
  console.log(`added auto-available-widget to persona: ${persona}`);
}
if (!touched) { console.error("No agent/supervisorAgent persona found - is this a Desktop Layout JSON?"); process.exit(2); }

const out = outFile || inFile.replace(/\.json$/i, "") + "-auto-available.json";
fs.writeFileSync(out, JSON.stringify(layout, null, 2));
console.log("written: " + out);
