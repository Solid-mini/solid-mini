import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const RESERVED_TEMPLATE_NAMES = new Set([
  'sm_text',
  'sm_list',
  'sm_frag',
  'sm_empty',
  'sm_recursive',
]);

const FIRST_CHARS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NEXT_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const TEMPLATE_DEF_RE = /^<template name="([^"]+)">([\s\S]*)<\/template>$/;
// Match double, single, or backtick-quoted template IDs (oxc-minify may emit backticks).
const JS_TEMPLATE_ID_RE = /(["'`])(sm_[0-9a-f]{12}_\d+)\1/g;
const TEMPLATE_INVOCATION_RE = /<template(?=[\s/>])/i;
const PRESERVE_WS_TAGS = new Set(['text', 'rich-text']);

export function parseTemplateDef(text) {
  const match = TEMPLATE_DEF_RE.exec(text);
  if (!match) throw new Error(`Invalid generated template definition: ${text.slice(0, 80)}`);
  return { name: match[1], body: match[2] };
}

export function formatTemplateDef(name, body) {
  return `<template name="${name}">${body}</template>`;
}

/**
 * Return true iff a template body is a leaf template (contains no `<template ...>`
 * invocations). WeChat Mini Program `<import>` has isolated, non-transitive scoping:
 * a template defined inside an imported file cannot resolve `<template is="...">`
 * calls to page-local templates, built-ins (`sm_text`, `sm_list`, `sm_recursive`),
 * or sibling `<import>` files. Only leaf templates are safe to extract.
 */
export function isLeafTemplateBody(body) {
  return !TEMPLATE_INVOCATION_RE.test(body);
}

/**
 * Find the closing `}}` of a WXML mustache starting right after `{{`,
 * skipping single- and double-quoted JS string literals (with `\` escapes).
 * Returns the index of the first `}` of `}}`, or -1 if unclosed.
 */
function findMustacheEnd(src, start) {
  const len = src.length;
  let i = start;
  let quote = '';
  while (i < len) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '}' && src[i + 1] === '}') return i;
    i++;
  }
  return -1;
}

/**
 * Minify WXML by stripping comments and redundant inter-tag whitespace strictly outside
 * whitespace-sensitive (`<text>`, `<rich-text>`) and raw (`<wxs>`) elements, while preserving
 * `{{...}}` bindings (including strings with `}}` or `>`), attribute values, and preventing
 * `{` + `{` / `{{{` brace collisions.
 */
export function minifyWxml(wxml) {
  let out = '';
  let i = 0;
  let preserveDepth = 0;
  const len = wxml.length;

  while (i < len) {
    // Preserve {{...}} expressions verbatim (respecting quoted strings inside).
    if (wxml[i] === '{' && wxml[i + 1] === '{') {
      const end = findMustacheEnd(wxml, i + 2);
      if (end === -1) {
        out += wxml.slice(i);
        break;
      }
      out += wxml.slice(i, end + 2);
      i = end + 2;
      continue;
    }

    // Strip WXML comments <!-- ... --> unless doing so would glue '{' next to '{'.
    if (wxml.startsWith('<!--', i)) {
      const end = wxml.indexOf('-->', i + 4);
      const nextIdx = end === -1 ? len : end + 3;
      if (out.endsWith('{') && nextIdx < len && wxml[nextIdx] === '{') {
        out += wxml.slice(i, nextIdx);
      }
      i = nextIdx;
      continue;
    }

    if (wxml[i] === '<') {
      // Scan to matching '>' while respecting quoted attributes and {{...}} (even inside quotes).
      let j = i + 1;
      let quote = '';
      while (j < len) {
        const ch = wxml[j];
        if (ch === '{' && wxml[j + 1] === '{') {
          const end = findMustacheEnd(wxml, j + 2);
          j = end === -1 ? len : end + 2;
          continue;
        }
        if (quote) {
          if (ch === quote) quote = '';
          j++;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
          j++;
        } else if (ch === '>') {
          j++;
          break;
        } else {
          j++;
        }
      }
      const tag = wxml.slice(i, j);
      const closeMatch = /^<\/([a-zA-Z][a-zA-Z0-9-]*)\s*>$/.exec(tag);
      const openMatch = !closeMatch ? /^<([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/.exec(tag) : null;
      const selfClosing = tag.endsWith('/>');
      const tagName = (closeMatch?.[1] ?? openMatch?.[1] ?? '').toLowerCase();

      // Copy inline <wxs ...>...</wxs> verbatim so JS '<', '>', comments, and ASI newlines stay intact.
      if (openMatch && tagName === 'wxs' && !selfClosing) {
        const closeRe = /<\/wxs\s*>/i;
        const rest = wxml.slice(j);
        const m = closeRe.exec(rest);
        if (m) {
          const endIdx = j + m.index + m[0].length;
          out += wxml.slice(i, endIdx);
          i = endIdx;
        } else {
          out += wxml.slice(i);
          i = len;
        }
        continue;
      }

      if (closeMatch && PRESERVE_WS_TAGS.has(tagName) && preserveDepth > 0) preserveDepth--;
      else if (openMatch && PRESERVE_WS_TAGS.has(tagName) && !selfClosing) preserveDepth++;
      out += tag;
      i = j;
      continue;
    }

    // Outside tags: collect raw text until next '<' or '{{'.
    let j = i;
    while (j < len && wxml[j] !== '<' && !(wxml[j] === '{' && wxml[j + 1] === '{')) j++;
    const chunk = wxml.slice(i, j);
    if (preserveDepth === 0 && /^[ \t\r\n]+$/.test(chunk) && /[\r\n]/.test(chunk)) {
      const prevIsTagEnd = out.endsWith('>');
      const nextIsTagStart = j < len && wxml[j] === '<' && !wxml.startsWith('<!--', j);
      if (prevIsTagEnd && nextIsTagStart) {
        i = j;
        continue;
      }
      // Also drop whitespace right before a comment that sits between tags (without causing '{' + '{').
      if (prevIsTagEnd && j < len && wxml.startsWith('<!--', j)) {
        let probe = j;
        while (probe < len) {
          if (wxml.startsWith('<!--', probe)) {
            const cEnd = wxml.indexOf('-->', probe + 4);
            probe = cEnd === -1 ? len : cEnd + 3;
          } else if (/[ \t\r\n]/.test(wxml[probe])) {
            probe++;
          } else {
            break;
          }
        }
        if (probe >= len || wxml[probe] === '<') {
          i = j;
          continue;
        }
      }
    }
    out += chunk;
    i = j;
  }

  return out.trim();
}

/**
 * Deterministic short identifier generator:
 * a..z, A..Z (52 1-char IDs), then a0..Z9 (3224 2-char IDs), etc.
 */
export function createShortIdGenerator(reserved = RESERVED_TEMPLATE_NAMES) {
  let index = 0;
  function encode(n) {
    if (n < FIRST_CHARS.length) return FIRST_CHARS[n];
    let rem = n - FIRST_CHARS.length;
    let width = 1;
    let block = FIRST_CHARS.length * NEXT_CHARS.length;
    while (rem >= block) {
      rem -= block;
      width++;
      block *= NEXT_CHARS.length;
    }
    const suffix = [];
    for (let k = 0; k < width; k++) {
      suffix.push(NEXT_CHARS[rem % NEXT_CHARS.length]);
      rem = Math.floor(rem / NEXT_CHARS.length);
    }
    return FIRST_CHARS[rem] + suffix.reverse().join('');
  }
  return function nextId() {
    while (true) {
      const candidate = encode(index++);
      if (!reserved.has(candidate)) return candidate;
    }
  };
}

function buildChangesMap(idMap) {
  const changes = new Map();
  for (const [oldName, newName] of idMap) {
    if (oldName !== newName) changes.set(oldName, newName);
  }
  return changes;
}

/** Pure in-memory template ID rewriter (zero disk I/O). */
export function rewriteCodeTemplateIds(code, changes) {
  if (!changes.size || !code.includes('sm_')) return code;
  return code.replace(JS_TEMPLATE_ID_RE, (match, quote, name) => {
    const replacement = changes.get(name);
    return replacement !== undefined ? `${quote}${replacement}${quote}` : match;
  });
}

export async function rewriteJsTemplateIds(jsFiles, idMap) {
  const changes = buildChangesMap(idMap);
  if (!changes.size || !jsFiles.length) return;
  const uniqueFiles = [...new Set(jsFiles)];
  await Promise.all(uniqueFiles.map(async file => {
    const original = await readFile(file, 'utf8');
    const updated = rewriteCodeTemplateIds(original, changes);
    if (updated !== original) await writeFile(file, updated);
  }));
}

function relativeImportPath(fromDirPosix, targetRelPosix) {
  let rel = path.posix.relative(fromDirPosix, targetRelPosix);
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

function joinWxmlParts(parts, minify) {
  const nonEmpty = parts.filter(Boolean);
  const raw = nonEmpty.join(minify ? '' : '\n');
  return minify ? minifyWxml(raw) : `${raw}\n`;
}

/**
 * Single-entry WXML optimization (used by standalone buildPage / buildComponent):
 * - Deduplicates identical template bodies within the entry
 * - Assigns compact deterministic production IDs when minify is true
 * - Rewrites JS template ID references (in-memory if `jsItem` provided, or on disk via `jsFile`)
 * - Writes WXML (plus .recursive/index.wxml if needed)
 */
export async function optimizeSingleEntryWxml({ entrySpec, jsFile, jsItem, minify = false }) {
  const bodyToCanonical = new Map();
  const dedupMap = new Map();
  const canonicalOrder = [];
  const canonicalBody = new Map();

  for (const { name, body } of entrySpec.moduleTemplates) {
    // Only deduplicate leaf templates by body. Merging two non-leaf wrappers (e.g.
    // `<view class="{{v0}}"><template is="{{c0.t}}"/></view>`) into one template ID can create
    // a synthetic ancestor-cycle (`y -> ... -> y`) that triggers `sm_recursive` on acyclic pages.
    if (isLeafTemplateBody(body) && bodyToCanonical.has(body)) {
      dedupMap.set(name, bodyToCanonical.get(body));
    } else {
      if (isLeafTemplateBody(body)) bodyToCanonical.set(body, name);
      dedupMap.set(name, name);
      canonicalOrder.push(name);
      canonicalBody.set(name, body);
    }
  }

  const idMap = new Map();
  if (minify) {
    const nextId = createShortIdGenerator(new Set(RESERVED_TEMPLATE_NAMES));
    const canonicalToShort = new Map();
    for (const canonical of canonicalOrder) canonicalToShort.set(canonical, nextId());
    for (const [orig, canonical] of dedupMap) idMap.set(orig, canonicalToShort.get(canonical));
  } else {
    for (const [orig, canonical] of dedupMap) idMap.set(orig, canonical);
  }

  if (jsItem) {
    const changes = buildChangesMap(idMap);
    jsItem.code = rewriteCodeTemplateIds(jsItem.code, changes);
  } else if (jsFile) {
    await rewriteJsTemplateIds([jsFile], idMap);
  }

  const localDefs = canonicalOrder.map(canonical =>
    formatTemplateDef(idMap.get(canonical), canonicalBody.get(canonical)));
  const definitions = [...entrySpec.builtInTemplates, ...localDefs];

  await writeFile(
    path.join(entrySpec.outdir, `${entrySpec.name}.wxml`),
    joinWxmlParts([...definitions, entrySpec.rootInvocation], minify),
  );
  if (entrySpec.needsRecursive) {
    await writeFile(
      path.join(entrySpec.recursiveDirectory, 'index.wxml'),
      joinWxmlParts([...definitions, entrySpec.recursiveRootInvocation], minify),
    );
  }
  return { idMap };
}

/**
 * Group-level WXML & template ID optimization (used by buildApp per splitting group):
 * 1. Identical-body deduplication across all entries in the group
 * 2. Compact deterministic production template IDs (minify: true), shortest IDs for most-shared templates
 * 3. Rewrites all group JS chunks (in-memory `jsItems` preferred; falls back to disk `jsFiles`)
 * 4. Extracts ONLY LEAF templates (zero `<template ...>` calls inside body, required by WeChat
 *    `<import>` isolated non-transitive scoping) used by >= 2 entries into flat shared WXML chunks:
 *    - `${subRoot}/chunks/t.wxml` when all consumers live in one normal subpackage `subRoot`
 *    - `${chunkPrefix}t.wxml` otherwise (main group -> `chunks/t.wxml`, independent -> `<subRoot>/chunks/t.wxml`)
 * 5. Prepends exact relative `<import src="..."/>` to each consuming entry WXML and its `.recursive/index.wxml`
 */
export async function optimizeEntryWxmlGroup({
  entries,
  jsItems,
  jsFiles = [],
  stage,
  chunkPrefix,
  normalSubRoots = [],
  reservedRoutes = new Set(),
  minify = false,
}) {
  if (!entries.length) return { emittedWxmlChunks: [], idMap: new Map() };

  const sortedEntries = [...entries].sort((a, b) => a.route.localeCompare(b.route));

  // Guard against any template name that somehow maps to different bodies across entries.
  const nameToBodies = new Map();
  for (const entry of sortedEntries) {
    for (const { name, body } of entry.moduleTemplates) {
      let bodies = nameToBodies.get(name);
      if (!bodies) { bodies = new Set(); nameToBodies.set(name, bodies); }
      bodies.add(body);
    }
  }
  const conflictingNames = new Set(
    [...nameToBodies.entries()].filter(([, bodies]) => bodies.size > 1).map(([name]) => name),
  );

  // Step 1: Identical-body deduplication across non-conflicting templates.
  const bodyToCanonical = new Map();
  const dedupMap = new Map();
  const canonicalBody = new Map();
  const canonicalUsers = new Map();

  for (const entry of sortedEntries) {
    for (const { name, body } of entry.moduleTemplates) {
      if (conflictingNames.has(name)) continue;
      const leaf = isLeafTemplateBody(body);
      let canonical = leaf ? bodyToCanonical.get(body) : (canonicalBody.has(name) ? name : undefined);
      if (!canonical) {
        canonical = name;
        if (leaf) bodyToCanonical.set(body, canonical);
        canonicalBody.set(canonical, body);
        canonicalUsers.set(canonical, new Set());
      }
      dedupMap.set(name, canonical);
      canonicalUsers.get(canonical).add(entry.route);
    }
  }

  // Step 2: Compact deterministic IDs when minify is true (most-referenced templates get 1-char IDs first).
  const idMap = new Map();
  const canonicalToFinal = new Map();
  if (minify) {
    const reserved = new Set([...RESERVED_TEMPLATE_NAMES, ...conflictingNames]);
    const nextId = createShortIdGenerator(reserved);
    const rankedCanonicals = [...canonicalBody.keys()].sort((a, b) => {
      const diff = canonicalUsers.get(b).size - canonicalUsers.get(a).size;
      return diff !== 0 ? diff : a.localeCompare(b);
    });
    for (const canonical of rankedCanonicals) canonicalToFinal.set(canonical, nextId());
    for (const [orig, canonical] of dedupMap) idMap.set(orig, canonicalToFinal.get(canonical));
  } else {
    for (const canonical of canonicalBody.keys()) canonicalToFinal.set(canonical, canonical);
    for (const [orig, canonical] of dedupMap) idMap.set(orig, canonical);
  }

  // Step 3: Rewrite JS chunks in memory (0 disk I/O) or on disk for legacy callers.
  if (jsItems) {
    const changes = buildChangesMap(idMap);
    if (changes.size) {
      for (const item of jsItems) item.code = rewriteCodeTemplateIds(item.code, changes);
    }
  } else if (jsFiles.length) {
    await rewriteJsTemplateIds(jsFiles, idMap);
  }

  // Step 4: Partition shared LEAF templates (referenced by >= 2 entries, no nested <template>) into flat WXML chunk files.
  const normalSubRootOf = route => normalSubRoots.find(subRoot => route.startsWith(`${subRoot}/`));
  const sharedBuckets = new Map();
  const templateToChunk = new Map();

  if (sortedEntries.length >= 2) {
    const canonicalsInOrder = [...canonicalBody.keys()].sort((a, b) =>
      canonicalToFinal.get(a).localeCompare(canonicalToFinal.get(b)),
    );
    for (const canonical of canonicalsInOrder) {
      const users = canonicalUsers.get(canonical);
      if (users.size < 2) continue;
      const body = canonicalBody.get(canonical);
      if (!isLeafTemplateBody(body)) continue;

      let targetChunk = `${chunkPrefix}t.wxml`;
      if (normalSubRoots.length) {
        const userSubRoots = new Set([...users].map(normalSubRootOf));
        if (userSubRoots.size === 1) {
          const soleSubRoot = [...userSubRoots][0];
          if (soleSubRoot && !reservedRoutes.has(`${soleSubRoot}/chunks/t`)) {
            targetChunk = `${soleSubRoot}/chunks/t.wxml`;
          }
        }
      }
      if (reservedRoutes.has(targetChunk.replace(/\.wxml$/, ''))) continue;

      const finalName = canonicalToFinal.get(canonical);
      let bucket = sharedBuckets.get(targetChunk);
      if (!bucket) { bucket = new Map(); sharedBuckets.set(targetChunk, bucket); }
      bucket.set(finalName, body);
      templateToChunk.set(finalName, targetChunk);
    }
  }

  // Write each flat shared WXML chunk file (leaf templates only -> WeChat isolated <import> scope safe).
  const emittedWxmlChunks = [...sharedBuckets.keys()].sort();
  await Promise.all(emittedWxmlChunks.map(async chunkRel => {
    const bucket = sharedBuckets.get(chunkRel);
    const defs = [...bucket.entries()].map(([name, body]) => formatTemplateDef(name, body));
    const absPath = path.join(stage, chunkRel);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, joinWxmlParts(defs, minify));
  }));

  // Step 5: Emit each entry's WXML (and .recursive/index.wxml if needed) with exact relative <import>s.
  await Promise.all(sortedEntries.map(async entry => {
    const usedChunks = new Set();
    const localDefs = [];
    const seenLocal = new Set();

    for (const { name, body } of entry.moduleTemplates) {
      if (conflictingNames.has(name)) {
        if (!seenLocal.has(name)) {
          seenLocal.add(name);
          localDefs.push(formatTemplateDef(name, body));
        }
        continue;
      }
      const finalName = idMap.get(name);
      const sharedChunk = templateToChunk.get(finalName);
      if (sharedChunk) {
        usedChunks.add(sharedChunk);
      } else if (!seenLocal.has(finalName)) {
        seenLocal.add(finalName);
        localDefs.push(formatTemplateDef(finalName, canonicalBody.get(dedupMap.get(name))));
      }
    }

    const sortedChunks = [...usedChunks].sort();
    const entryDirPosix = path.posix.dirname(entry.route);
    const importTags = sortedChunks.map(chunkRel =>
      `<import src="${relativeImportPath(entryDirPosix, chunkRel)}"/>`);
    const definitions = [...importTags, ...entry.builtInTemplates, ...localDefs];

    await writeFile(
      path.join(entry.outdir, `${entry.name}.wxml`),
      joinWxmlParts([...definitions, entry.rootInvocation], minify),
    );

    if (entry.needsRecursive) {
      const recDirPosix = path.posix.join(entryDirPosix, `${entry.name}.recursive`);
      const recImportTags = sortedChunks.map(chunkRel =>
        `<import src="${relativeImportPath(recDirPosix, chunkRel)}"/>`);
      const recDefs = [...recImportTags, ...entry.builtInTemplates, ...localDefs];
      await writeFile(
        path.join(entry.recursiveDirectory, 'index.wxml'),
        joinWxmlParts([...recDefs, entry.recursiveRootInvocation], minify),
      );
    }
  }));

  return { emittedWxmlChunks, idMap };
}
