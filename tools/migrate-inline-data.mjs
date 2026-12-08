import fs from "node:fs";
import crypto from "node:crypto";

// One-shot migration helper (removed by the workflow after it runs).
// Reconstructs the verified index.html from the untouched baseline.
const input = process.argv[2];
const output = process.argv[3];
let s = fs.readFileSync(input, "utf8");

const dataStart = s.indexOf("const RAW = \`");
if (dataStart < 0) throw new Error("baseline RAW block not found");
const dataEnd = s.indexOf("const tb = document.getElementById(\"tb\");", dataStart);
if (dataEnd < 0) throw new Error("baseline tb declaration not found");
const replacement = "const DATA_URL" + " = \"./data/lectures.json\";\n\n// Row shape: [lecture, speaker, theme, available, notes, id]\n// The id is \"<speaker-slug>-NN\" and is the key votes are stored against.\n// Keep it stable: append new lectures to a speaker's block, never renumber.\nconst ROWS = [];\nlet dataError = \"\";\n\nfunction slugify(s){\n  return String(s).toLowerCase().normalize(\"NFD\").replace(/[\\u0300-\\u036f]/g, \"\")\n    .replace(/[^a-z0-9]+/g, \"-\").replace(/^-+|-+$/g, \"\");\n}\n\nfunction showDataError(message){\n  dataError = message;\n  ROWS.length = 0;\n  tb.innerHTML = \"\";\n  themeList.innerHTML = \"\";\n  THEMES.length = 0;\n  statusEl.className = \"status err\";\n  statusEl.textContent = message;\n}\n\nasync function loadLectures(){\n  let data;\n  try {\n    const res = await fetch(DATA_URL);\n    if (!res.ok) throw new Error(\"HTTP \" + res.status + (res.statusText ? \" \" + res.statusText : \"\"));\n    data = await res.json();\n  } catch (err){\n    const detail = err && err.message ? err.message : \"unknown error\";\n    const hint = location.protocol === \"file:\"\n      ? \" Browsers block fetch() on file:// pages, so this file cannot load its lecture data when opened by double-click. Serve the folder over HTTP instead (for example: python3 -m http.server).\"\n      : \" Check that \" + DATA_URL + \" exists and contains valid JSON.\";\n    showDataError(\"Could not load lecture data from \" + DATA_URL + \" (\" + detail + \").\" + hint);\n    return false;\n  }\n\n  if (!Array.isArray(data)){\n    showDataError(\"Lecture data in \" + DATA_URL + \" is invalid: expected a JSON array.\");\n    return false;\n  }\n  if (data.length === 0){\n    showDataError(\"Lecture data in \" + DATA_URL + \" is empty: expected at least one lecture.\");\n    return false;\n  }\n\n  const seen = new Set();\n  for (let i = 0; i < data.length; i++){\n    const row = data[i];\n    if (!row || typeof row !== \"object\" || Array.isArray(row)){\n      showDataError(\"Lecture data in \" + DATA_URL + \" is invalid: entry \" + (i + 1) + \" is not an object.\");\n      return false;\n    }\n    if (typeof row.id !== \"string\" || !row.id.trim()){\n      showDataError(\"Lecture data in \" + DATA_URL + \" is invalid: entry \" + (i + 1) + \" is missing an id.\");\n      return false;\n    }\n    if (seen.has(row.id)){\n      showDataError(\"Lecture data in \" + DATA_URL + \" is invalid: duplicate id \" + JSON.stringify(row.id) + \".\");\n      return false;\n    }\n    seen.add(row.id);\n  }\n\n  ROWS.length = 0;\n  data.forEach(function(row){\n    ROWS.push([\n      row.lecture,\n      row.speaker,\n      row.theme,\n      row.available ? \"Yes\" : \"No\",\n      row.notes == null ? \"\" : String(row.notes),\n      row.id\n    ]);\n  });\n  dataError = \"\";\n  return true;\n}\n\n";
s = s.slice(0, dataStart) + replacement + s.slice(dataEnd);

const oldTheme = "const THEMES = Array.from(new Set(ROWS.map(function(r){ return r[2]; }))).sort();\n\nTHEMES.forEach(function(t){\n  const label = document.createElement(\"label\");\n  const cb = document.createElement(\"input\");\n  cb.type = \"checkbox\";\n  cb.value = t;\n  label.appendChild(cb);\n  const span = document.createElement(\"span\");\n  span.textContent = t;\n  label.appendChild(span);\n  cb.addEventListener(\"change\", render);\n  themeList.appendChild(label);\n});\n\n";
const newTheme = "const THEMES = [];\n\nfunction buildThemes(){\n  THEMES.length = 0;\n  Array.from(new Set(ROWS.map(function(r){ return r[2]; }))).sort()\n    .forEach(function(t){ THEMES.push(t); });\n\n  themeList.innerHTML = \"\";\n  THEMES.forEach(function(t){\n    const label = document.createElement(\"label\");\n    const cb = document.createElement(\"input\");\n    cb.type = \"checkbox\";\n    cb.value = t;\n    label.appendChild(cb);\n    const span = document.createElement(\"span\");\n    span.textContent = t;\n    label.appendChild(span);\n    cb.addEventListener(\"change\", render);\n    themeList.appendChild(label);\n  });\n}\n\n";
if (!s.includes(oldTheme)) throw new Error("baseline theme block not found");
s = s.replace(oldTheme, newTheme);

const oldStatus = "  mineEl.textContent = n ? n + \" picked\" : \"\";\n  if (!booted) return;";
const newStatus = "  mineEl.textContent = n ? n + \" picked\" : \"\";\n  if (dataError){\n    statusEl.className = \"status err\";\n    statusEl.textContent = dataError;\n    return;\n  }\n  if (!booted) return;";
if (!s.includes(oldStatus)) throw new Error("baseline updateStatus block not found");
s = s.replace(oldStatus, newStatus);

const oldBoot = "  store = live ? supaStore : localStore;\n  refreshBtn.hidden = !live;\n\n  try {";
const newBoot = "  store = live ? supaStore : localStore;\n  refreshBtn.hidden = !live;\n\n  const loaded = await loadLectures();\n  if (!loaded) return;\n  buildThemes();\n\n  try {";
if (!s.includes(oldBoot)) throw new Error("baseline boot block not found");
s = s.replace(oldBoot, newBoot);

fs.writeFileSync(output, s);
console.log("wrote", output, fs.statSync(output).size, "bytes", crypto.createHash("sha256").update(s).digest("hex"));
