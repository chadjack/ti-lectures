#!/usr/bin/env node
/*
 * Extract the inline lecture dataset from a legacy index.html into JSON.
 *
 * Usage:
 *   node tools/extract-lectures.mjs /tmp/old-index.html --out data/lectures.json
 *
 * The parser mirrors the page's original runtime logic exactly:
 *   - blocks are separated by blank lines
 *   - the first line is "Speaker|Yes" or "Speaker|No (rider)"
 *   - remaining lines are "Theme~Lecture Title"
 *   - id = slugify(speaker) + "-" + zero-padded 1-based sequence per speaker
 *   - available is false only when the marker is No; the rider goes in notes
 *
 * This script is intentionally dependency-free and deterministic.
 * It exits non-zero on malformed input instead of silently dropping lines.
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";

function slugify(s){
  return String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function fail(message){
  console.error("extract-lectures: " + message);
  process.exitCode = 1;
  throw new Error(message);
}

function extractRaw(html){
  const start = html.indexOf("const RAW = `");
  if (start < 0) fail("could not find `const RAW = ` in the input HTML");
  const bodyStart = start + "const RAW = `".length;
  const end = html.indexOf("`;", bodyStart);
  if (end < 0) fail("could not find the terminating backtick-semicolon for RAW");
  return html.slice(bodyStart, end);
}

function parse(raw){
  const rows = [];
  const seq = Object.create(null);
  const skipped = [];
  const blocks = raw.trim().split(/\n\s*\n/);

  blocks.forEach(function(block, blockIndex){
    const lines = block.trim().split("\n");
    const head = lines[0].split("|");
    const name = head[0].trim();
    const rawMarker = (head[1] || "Yes").trim();
    const m = rawMarker.match(/^(Yes|No)\s*(?:\((.*)\))?\s*$/);
    if (!name) fail("block " + (blockIndex + 1) + " has an empty speaker name");
    if (!m) fail("block " + (blockIndex + 1) + " has an invalid availability marker: " + JSON.stringify(rawMarker));

    const available = m[1] === "Yes";
    const notes = m[2] ? m[2] : "";
    const speakerSlug = slugify(name);
    if (!speakerSlug) fail("block " + (blockIndex + 1) + " speaker produces an empty slug: " + JSON.stringify(name));

    let lectures = 0;
    for (let i = 1; i < lines.length; i++){
      const line = lines[i].trim();
      if (!line) continue;
      const j = line.indexOf("~");
      if (j < 0){
        skipped.push({ block: blockIndex + 1, speaker: name, line: lines[i] });
        continue;
      }
      const theme = line.slice(0, j).trim();
      const lecture = line.slice(j + 1).trim();
      if (!theme) fail("block " + (blockIndex + 1) + " has a lecture with an empty theme");
      if (!lecture) fail("block " + (blockIndex + 1) + " has a lecture with an empty title");

      seq[speakerSlug] = (seq[speakerSlug] || 0) + 1;
      const id = speakerSlug + "-" + String(seq[speakerSlug]).padStart(2, "0");
      rows.push({ id, lecture, speaker: name, theme, available, notes });
      lectures++;
    }

    if (!lectures) fail("block " + (blockIndex + 1) + " for " + JSON.stringify(name) + " contains no lectures");
  });

  return { rows, skipped };
}

async function main(){
  const args = process.argv.slice(2);
  const input = args.find(function(a){ return !a.startsWith("--") && a !== "data/lectures.json" && a !== "out"; });
  const outIndex = args.indexOf("--out");
  if (!input || outIndex < 0 || !args[outIndex + 1]){
    fail("usage: node tools/extract-lectures.mjs <index.html> --out <lectures.json>");
  }
  const outPath = args[outIndex + 1];

  const html = await readFile(input, "utf8");
  const raw = extractRaw(html);
  const { rows, skipped } = parse(raw);

  if (skipped.length){
    console.error("extract-lectures: skipped " + skipped.length + " lecture line(s) without `~`:");
    skipped.forEach(function(s){
      console.error("  block " + s.block + " (" + s.speaker + "): " + JSON.stringify(s.line));
    });
    fail("refusing to write partial data; fix the source or the parser first");
  }
  if (!rows.length) fail("parsed zero lectures");

  const ids = new Set();
  for (const row of rows){
    if (!/^[a-z0-9-]+-\d{2,}$/.test(row.id)) fail("malformed id: " + JSON.stringify(row.id));
    if (ids.has(row.id)) fail("duplicate id: " + row.id);
    ids.add(row.id);
  }
  if (ids.size !== rows.length) fail("duplicate ids detected");

  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(rows, null, 2) + "\n", "utf8");

  const speakers = new Set(rows.map(function(r){ return r.speaker; }));
  const unavailable = rows.filter(function(r){ return !r.available; }).length;
  console.log("wrote " + rows.length + " lectures, " + speakers.size + " speakers, " +
    unavailable + " unavailable lecture(s) to " + outPath);
  console.log("first id: " + rows[0].id);
  console.log("last id: " + rows[rows.length - 1].id);
}

main().catch(function(err){
  if (!process.exitCode) process.exitCode = 1;
  if (err && err.message) console.error("extract-lectures: " + err.message);
});
