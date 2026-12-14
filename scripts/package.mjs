#!/usr/bin/env node
/**
 * webss Chrome Extension MV3 zero-dependency release packager & validator.
 * Usage: node scripts/package.mjs
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "dist");

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const OLD_BRAND_TOKEN = ["tab", "pr", "ism"].join("");
const OLD_STAGE_TOKEN = ["pr", "ism"].join("");
const BANNED_RUNTIME_PATTERNS = [
  { label: "old brand name", pattern: new RegExp(OLD_BRAND_TOKEN, "i") },
  { label: "banned token", pattern: new RegExp(OLD_STAGE_TOKEN, "i") },
  { label: "banned metaphor", pattern: /[\u68f1]\u955c|\u6298\u5c04|\u88c2\u53d8|\u5171\u521b/ }
];
const DISALLOWED_PATTERNS = [
  /^dev\//i,
  /^tests\//i,
  /^scripts\//i,
  /^\.git\//i,
  /^dist\//i,
  /annotator/i,
  /\.DS_Store$/i,
  /^node_modules\//i,
  new RegExp(OLD_BRAND_TOKEN, "i"),
  new RegExp(`${OLD_STAGE_TOKEN}-stage`, "i")
];

function fail(msg) {
  console.error(`[package] ERROR: ${msg}`);
  process.exit(1);
}

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    fail(`${path.relative(ROOT, filePath)} is not a valid PNG file`);
  }
  const chunkType = buf.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") {
    fail(`${path.relative(ROOT, filePath)} missing PNG IHDR chunk`);
  }
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

function collectRuntimeFiles(manifest) {
  const relFiles = ["manifest.json", "background.js", "dashboard.html", "styles.css", "bookmarks.css", "LICENSE"];

  for (const rel of relFiles) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      fail(`Missing required runtime file: ${rel}`);
    }
  }

  const iconDir = path.join(ROOT, "icons");
  if (!fs.existsSync(iconDir)) fail("Missing icons/ directory");
  for (const entry of fs.readdirSync(iconDir).sort()) {
    if (entry.toLowerCase().endsWith(".png")) {
      relFiles.push(`icons/${entry}`);
    }
  }

  const jsDir = path.join(ROOT, "js");
  if (!fs.existsSync(jsDir)) fail("Missing js/ directory");
  for (const entry of fs.readdirSync(jsDir).sort()) {
    if (entry.toLowerCase().endsWith(".js")) {
      relFiles.push(`js/${entry}`);
    }
  }

  // Ensure every manifest-referenced icon is included
  const iconEntries = {
    ...(manifest.icons || {}),
    ...(typeof manifest.action?.default_icon === "object" ? manifest.action.default_icon : {})
  };
  for (const rel of Object.values(iconEntries)) {
    const cleanRel = String(rel).replace(/^\.\//, "");
    if (!relFiles.includes(cleanRel)) {
      fail(`Manifest icon missing from runtime files: ${cleanRel}`);
    }
  }

  return relFiles;
}

function validateExtension() {
  if (fs.existsSync(path.join(ROOT, "dev"))) {
    fail("dev/ directory still exists; remove development artifacts before packaging");
  }

  const manifestPath = path.join(ROOT, "manifest.json");
  if (!fs.existsSync(manifestPath)) fail("Missing manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));

  if (manifest.manifest_version !== 3) {
    fail(`manifest_version must be 3, got ${manifest.manifest_version}`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version || ""))) {
    fail(`version must be semver (x.y.z), got "${manifest.version}"`);
  }
  const desc = String(manifest.description || "");
  if (!desc || desc.length > 132) {
    fail(`description length (${desc.length}) must be 1..132 chars for Chrome Web Store`);
  }

  const iconEntries = {
    ...(manifest.icons || {}),
    ...(typeof manifest.action?.default_icon === "object" ? manifest.action.default_icon : {})
  };
  for (const [sizeStr, relPath] of Object.entries(iconEntries)) {
    const expectedSize = Number(sizeStr);
    const absIcon = path.join(ROOT, relPath);
    if (!fs.existsSync(absIcon)) fail(`Missing declared icon: ${relPath}`);
    const dims = readPngDimensions(absIcon);
    if (dims.width !== expectedSize || dims.height !== expectedSize) {
      fail(`Icon ${relPath} dimensions ${dims.width}x${dims.height} != ${expectedSize}x${expectedSize}`);
    }
  }

  const dashboardHtml = fs.readFileSync(path.join(ROOT, "dashboard.html"), "utf8");
  const inlineScripts = [...dashboardHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
    (m) => m[2].trim().length > 0
  );
  if (inlineScripts.length > 0) {
    fail("dashboard.html must not contain inline <script> bodies under MV3 CSP");
  }
  if (/\son[a-z]+\s*=/i.test(dashboardHtml)) {
    fail("dashboard.html must not contain inline on*= event attributes under MV3 CSP");
  }

  for (const jsRel of [
    "js/app.js",
    "js/rounds.js",
    "js/rounds-engine.js",
    "js/rounds-view.js",
    "js/bookmarks-store.js",
    "js/bookmarks-safe-opener.js",
    "js/bookmarks-ui.js"
  ]) {
    const jsPath = path.join(ROOT, jsRel);
    if (fs.existsSync(jsPath) && /\.innerHTML\s*=/.test(fs.readFileSync(jsPath, "utf8"))) {
      fail(`${jsRel} must not assign innerHTML`);
    }
  }

  for (const rel of collectRuntimeFiles(manifest)) {
    if (rel.toLowerCase().endsWith(".png")) continue;
    const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
    for (const { label, pattern } of BANNED_RUNTIME_PATTERNS) {
      if (pattern.test(text)) {
        fail(`Runtime file ${rel} contains banned ${label}`);
      }
    }
  }

  return manifest;
}

function runTests() {
  const testDir = path.join(ROOT, "tests");
  const testFiles = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith(".test.mjs"))
    .sort()
    .map((f) => path.join("tests", f));

  if (testFiles.length === 0) {
    fail("No test files found under tests/");
  }

  console.log(`[package] Running tests: ${testFiles.join(", ")}`);
  execFileSync(process.execPath, ["--test", ...testFiles], {
    cwd: ROOT,
    stdio: "inherit"
  });
}

function buildZip(zipPath, relFiles) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) {
    fs.unlinkSync(zipPath);
  }

  let builtWith = "";
  try {
    execFileSync("zip", ["-rq", zipPath, ...relFiles], { cwd: ROOT, stdio: "inherit" });
    builtWith = "zip";
  } catch {
    // Fallback to Python 3 standard library zipfile when zip binary is unavailable
    const pyScript = [
      "import sys, zipfile",
      "zip_path = sys.argv[1]",
      "files = sys.argv[2:]",
      "with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:",
      "    for f in files:",
      "        zf.write(f, f)"
    ].join("\n");
    execFileSync(process.platform === "win32" ? "python" : "python3", ["-c", pyScript, zipPath, ...relFiles], {
      cwd: ROOT,
      stdio: "inherit"
    });
    builtWith = "python3-zipfile";
  }

  // Inspect generated archive entries independently
  const listPy = [
    "import json, sys, zipfile",
    "with zipfile.ZipFile(sys.argv[1], 'r') as zf:",
    "    print(json.dumps(zf.namelist()))"
  ].join("\n");
  const entries = JSON.parse(
    execFileSync(process.platform === "win32" ? "python" : "python3", ["-c", listPy, zipPath], { cwd: ROOT, encoding: "utf8" })
  );

  for (const entry of entries) {
    for (const bad of DISALLOWED_PATTERNS) {
      if (bad.test(entry)) {
        fail(`Disallowed entry leaked into release zip: ${entry}`);
      }
    }
  }
  for (const req of relFiles) {
    if (!entries.includes(req)) {
      fail(`Expected runtime file missing from zip: ${req}`);
    }
  }

  return { builtWith, entries };
}

function main() {
  const manifest = validateExtension();
  runTests();

  const relFiles = collectRuntimeFiles(manifest);
  const zipName = `webss-v${manifest.version}.zip`;
  const zipPath = path.join(DIST_DIR, zipName);
  const { builtWith, entries } = buildZip(zipPath, relFiles);
  const sizeBytes = fs.statSync(zipPath).size;

  console.log(`\n[package] Built dist/${zipName} via ${builtWith} (${sizeBytes.toLocaleString()} bytes)`);
  console.log(`[package] Verified ${entries.length} runtime entries:`);
  for (const entry of entries) {
    console.log(`  - ${entry}`);
  }
}

main();
