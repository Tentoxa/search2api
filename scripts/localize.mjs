#!/usr/bin/env node
/**
 * Translates the built app without touching the upstream sources.
 *
 * Upstream writes its UI and messages in Chinese, directly in the code. This script takes the build
 * (dist/ and static/), replaces every Chinese text by its entry in locales/en.json and writes a
 * ready-to-run copy to build/. It fails when a text has no translation, so an upstream update can
 * never ship half translated. `--missing` prints the untranslated texts as JSON.
 */
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "acorn";

const root = fileURLToPath(new URL("../", import.meta.url));
const out = path.join(root, "build");
const messages = JSON.parse(readFileSync(path.join(root, "locales/en.json"), "utf8"));
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;
const missing = new Set();
const used = new Set();

/**
 * Text runs between markup, quotes and line breaks. Chinese needs no spaces around values and its
 * wide punctuation includes them; English needs both. `joinStart` / `joinEnd` tell that a template
 * value touches this chunk.
 */
const translate = (text, joinStart = false, joinEnd = false) =>
  text.replace(/(?:(?!\\n)[^<>"\n])+/g, (run, offset) => {
    if (!CJK.test(run)) return run;
    let [, lead, key, trail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(run);
    if (!Object.hasOwn(messages, key)) {
      missing.add(key);
      return run;
    }
    used.add(key);
    const message = messages[key];
    if (!message) return joinStart && joinEnd && run === text ? " " : "";
    if (key.startsWith("（") || (joinStart && offset === 0 && /^(?!s\b|m\b)[\w(·—]/.test(message))) lead ||= " ";
    if (/[：，；]$/.test(key) || (joinEnd && offset + run.length === text.length && /[\w:,;·]$/.test(message))) trail ||= " ";
    return lead + message + trail;
  });

/** String literals, template chunks and regular expressions; comments stay as they are. */
function* literals(node) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) yield* literals(child);
    return;
  }
  if (node.type === "Literal" && (typeof node.value === "string" || node.regex)) {
    yield node;
    return;
  }
  if (node.type === "TemplateLiteral") {
    for (const [i, chunk] of node.quasis.entries()) yield { ...chunk, joinStart: i > 0, joinEnd: !chunk.tail };
    yield* literals(node.expressions);
    return;
  }
  for (const [key, child] of Object.entries(node)) if (key !== "type") yield* literals(child);
}

function localizeScript(source, sourceType) {
  const edits = [];
  for (const node of literals(parse(source, { ecmaVersion: "latest", sourceType }))) {
    const raw = source.slice(node.start, node.end);
    if (!CJK.test(raw)) continue;
    const text =
      node.type === "TemplateElement"
        ? translate(raw, node.joinStart, node.joinEnd)
        : raw[0] + translate(raw.slice(1, -1)) + raw.at(-1);
    edits.push([node.start, node.end, text]);
  }
  for (const [start, end, text] of edits.sort((a, b) => b[0] - a[0])) source = source.slice(0, start) + text + source.slice(end);
  parse(source, { ecmaVersion: "latest", sourceType });
  return source;
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out);
for (const item of ["dist", "static", "docs/assets/brand", "package.json"]) cpSync(path.join(root, item), path.join(out, item), { recursive: true });

const edit = (file, fn) => writeFileSync(file, fn(readFileSync(file, "utf8")));
for (const entry of readdirSync(path.join(out, "dist"), { recursive: true }))
  if (entry.endsWith(".js")) edit(path.join(out, "dist", entry), (s) => localizeScript(s, "module"));
edit(path.join(out, "static/app.js"), (s) => localizeScript(s, "script").replaceAll('"zh-CN"', '"de-DE"'));
edit(path.join(out, "static/index.html"), (s) => translate(s).replace('lang="zh-CN"', 'lang="en"'));
edit(path.join(out, "dist/web/security.js"), (s) => s.replace('lang="zh"', 'lang="en"'));
rmSync(path.join(out, "static/i18n.js"));

if (process.argv.includes("--missing")) console.log(JSON.stringify([...missing], null, 1));
const unused = Object.keys(messages).filter((key) => !used.has(key));
if (unused.length) console.error(`${unused.length} unused translations: ${unused.slice(0, 5).join(" | ")}`);
if (missing.size) {
  console.error(`${missing.size} texts without a translation; run with --missing to list them`);
  process.exitCode = 1;
} else console.error(`localized ${used.size} texts into build/`);
