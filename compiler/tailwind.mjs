import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_TAILWIND_CONFIGS = ['tailwind.config.cjs', 'tailwind.config.js', 'tailwind.config.mjs'];
const NESTED_AT_RULES = new Set([
  'media', 'supports', 'layer', 'container', 'scope', 'document', 'starting-style',
]);
const HEX_RE = /[0-9a-fA-F]/;
const WS_RE = /[ \t\r\n\f]/;
const IDENT_CHAR_RE = /[a-zA-Z0-9_-]/;

function isIdentStartOrPart(ch) {
  return IDENT_CHAR_RE.test(ch) || ch.charCodeAt(0) >= 0x80;
}

/**
 * Decode one CSS escape sequence starting at `pos` (pointing to `\`).
 * Returns `{ char, next }` per CSS Syntax Level 3.
 */
function decodeCssEscape(css, pos) {
  const len = css.length;
  let i = pos + 1;
  if (i >= len) return { char: '\\', next: i };
  if (HEX_RE.test(css[i])) {
    let hex = '';
    while (i < len && hex.length < 6 && HEX_RE.test(css[i])) hex += css[i++];
    // One optional whitespace (or CRLF) terminates a CSS hex escape.
    if (i < len && css[i] === '\r' && css[i + 1] === '\n') i += 2;
    else if (i < len && WS_RE.test(css[i])) i++;
    const cp = parseInt(hex, 16);
    const char = cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
      ? String.fromCodePoint(cp)
      : '\uFFFD';
    return { char, next: i };
  }
  const ch = css[i];
  if (ch === '\n' || ch === '\r' || ch === '\f') return { char: '', next: i + 1 };
  return { char: ch, next: i + 1 };
}

/**
 * Extract unescaped CSS class names exclusively from selector contexts
 * (ignoring declaration values like `opacity: 0.5`, URLs, strings, comments,
 * and `[...]` attribute selectors, while properly decoding CSS hex escapes such as `.\32 xl\:p-4`).
 */
export function extractClassNames(css) {
  const set = new Set();
  const len = css.length;
  const blockStack = []; // 'at-nested' | 'decl'
  let i = 0;

  const inSelectorContext = () => blockStack.length === 0 || blockStack[blockStack.length - 1] === 'at-nested';

  while (i < len) {
    const ch = css[i];

    // Skip CSS comments
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Skip string literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      while (i < len) {
        if (css[i] === '\\') { i += 2; continue; }
        if (css[i] === quote) { i++; break; }
        i++;
      }
      continue;
    }

    if (ch === '}') {
      if (blockStack.length) blockStack.pop();
      i++;
      continue;
    }

    if (!inSelectorContext()) {
      // Distinguish CSS Nesting rules (next unquoted/uncommented delimiter is '{') from declarations (';' or '}').
      let probe = i;
      let pDepth = 0;
      let bDepth = 0;
      let nextDelim = '';
      while (probe < len) {
        const c = css[probe];
        if (c === '\\') { probe += 2; continue; }
        if (c === '/' && css[probe + 1] === '*') {
          const end = css.indexOf('*/', probe + 2);
          probe = end === -1 ? len : end + 2;
          continue;
        }
        if (c === '"' || c === "'") {
          const q = c;
          probe++;
          while (probe < len) {
            if (css[probe] === '\\') { probe += 2; continue; }
            if (css[probe] === q) { probe++; break; }
            probe++;
          }
          continue;
        }
        if (c === '(') { pDepth++; probe++; continue; }
        if (c === ')') { if (pDepth > 0) pDepth--; probe++; continue; }
        if (c === '[') { bDepth++; probe++; continue; }
        if (c === ']') { if (bDepth > 0) bDepth--; probe++; continue; }
        if (pDepth === 0 && bDepth === 0 && (c === ';' || c === '{' || c === '}')) {
          nextDelim = c;
          break;
        }
        probe++;
      }
      if (nextDelim === '{') {
        // Nested rule or nested @rule inside a declaration block: parse its selector header.
        const nestedHeader = css.slice(i, probe);
        if (nestedHeader.trimStart().startsWith('@')) {
          blockStack.push('decl');
        } else {
          for (const cls of extractClassNames(`${nestedHeader}{}`)) set.add(cls);
          blockStack.push('decl');
        }
        i = probe + 1;
        continue;
      }
      if (nextDelim === ';') {
        i = probe + 1;
        continue;
      }
      i = probe;
      if (i < len && css[i] === '}') continue;
      i++;
      continue;
    }

    // In selector / at-rule context: handle @rules
    if (ch === '@') {
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_-]/.test(css[j])) j++;
      const atName = css.slice(i + 1, j).toLowerCase();
      // Scan until '{' or ';' (respecting strings and comments)
      while (j < len) {
        const c = css[j];
        if (c === '/' && css[j + 1] === '*') {
          const end = css.indexOf('*/', j + 2);
          j = end === -1 ? len : end + 2;
        } else if (c === '"' || c === "'") {
          const q = c;
          j++;
          while (j < len) {
            if (css[j] === '\\') { j += 2; continue; }
            if (css[j] === q) { j++; break; }
            j++;
          }
        } else if (c === ';') {
          j++;
          break;
        } else if (c === '{') {
          blockStack.push(NESTED_AT_RULES.has(atName) ? 'at-nested' : 'decl');
          j++;
          break;
        } else {
          j++;
        }
      }
      i = j;
      continue;
    }

    // Skip attribute selectors `[class*=".foo"]`
    if (ch === '[') {
      let depth = 1;
      i++;
      while (i < len && depth > 0) {
        const c = css[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '/' && css[i + 1] === '*') {
          const end = css.indexOf('*/', i + 2);
          i = end === -1 ? len : end + 2;
          continue;
        }
        if (c === '"' || c === "'") {
          const q = c;
          i++;
          while (i < len) {
            if (css[i] === '\\') { i += 2; continue; }
            if (css[i] === q) { i++; break; }
            i++;
          }
          continue;
        }
        if (c === '[') depth++;
        else if (c === ']') depth--;
        i++;
      }
      continue;
    }

    if (ch === '{') {
      blockStack.push('decl');
      i++;
      continue;
    }

    if (ch === '.') {
      let j = i + 1;
      let name = '';
      while (j < len) {
        const c = css[j];
        if (c === '\\') {
          const dec = decodeCssEscape(css, j);
          name += dec.char;
          j = dec.next;
        } else if (isIdentStartOrPart(c)) {
          name += c;
          j++;
        } else {
          break;
        }
      }
      if (name) set.add(name);
      i = j;
      continue;
    }

    i++;
  }

  return set;
}

/**
 * Stateful, spec-safe CSS/WXSS minifier:
 * - Preserves string literals, `url(...)`, backslash/hex escapes, `calc()` +/- spacing,
 *   `@keyframes` `0%`, CSS custom property empty values (`--tw-*: ;`), and descendant
 *   pseudo-class combinator spaces (`.parent :first-child`).
 */
export function minifyCss(css) {
  const len = css.length;
  const blockStack = []; // 'at-nested' | 'decl'
  let parenDepth = 0;
  const parenStack = []; // 'selector-fn' | 'other'
  let out = '';
  let i = 0;
  let pendingSpace = false;
  let atRulePending = '';
  let inAtRuleHead = false;
  let curDeclName = '';
  let inDeclValue = false;

  const inDecl = () => blockStack.length > 0 && blockStack[blockStack.length - 1] === 'decl';
  const lastChar = () => (out.length ? out[out.length - 1] : '');
  const isWordLike = ch => ch !== '' && (/[a-zA-Z0-9_%\])]/.test(ch) || ch.charCodeAt(0) >= 0x80);
  const isDeclTokenChar = ch => isWordLike(ch) || ch === '-' || ch === '+' || ch === '.' || ch === '#';

  const inSelectorFnParen = () => parenStack.includes('selector-fn');
  const isNestedSelectorAhead = pos => {
    let probe = pos;
    let pD = 0;
    let bD = 0;
    while (probe < len) {
      const c = css[probe];
      if (c === '\\') { probe += 2; continue; }
      if (c === '/' && css[probe + 1] === '*') {
        const end = css.indexOf('*/', probe + 2);
        probe = end === -1 ? len : end + 2;
        continue;
      }
      if (c === '"' || c === "'") {
        const q = c;
        probe++;
        while (probe < len) { if (css[probe] === '\\') { probe += 2; continue; } if (css[probe] === q) { probe++; break; } probe++; }
        continue;
      }
      if (c === '(') { pD++; probe++; continue; }
      if (c === ')') { if (pD > 0) pD--; probe++; continue; }
      if (c === '[') { bD++; probe++; continue; }
      if (c === ']') { if (bD > 0) bD--; probe++; continue; }
      if (pD === 0 && bD === 0) {
        if (c === '{') return true;
        if (c === ';' || c === '}') return false;
      }
      probe++;
    }
    return false;
  };
  const flushSpaceIfNeeded = nextCh => {
    if (!pendingSpace) return;
    pendingSpace = false;
    const prev = lastChar();
    if (!prev || !nextCh) return;
    const keepDescendantColon = nextCh === ':' && (
      inSelectorFnParen()
      || (!inDecl() && !inAtRuleHead)
      || (inDecl() && !inDeclValue && isNestedSelectorAhead(i))
    );
    if (keepDescendantColon) {
      if (prev !== '{' && prev !== '}' && prev !== ';' && prev !== ',' && prev !== '>' && prev !== '+' && prev !== '~' && prev !== '(') {
        out += ' ';
      }
      return;
    }
    if (nextCh === '{' || nextCh === '}' || nextCh === ';' || nextCh === ',' || nextCh === ')') return;
    if (prev === '{' || prev === '}' || prev === ';' || prev === ',' || prev === '(') return;
    if (inDecl() && parenDepth === 0 && (prev === ':' || nextCh === ':')) return;
    if (!inDecl() && inAtRuleHead && !inSelectorFnParen() && parenDepth > 0 && (prev === ':' || nextCh === ':')) return;
    if (!inDecl() && parenDepth === 0 && (prev === '>' || nextCh === '>' || prev === '~' || nextCh === '~' || prev === '+' || nextCh === '+')) return;
    out += ' ';
  };

  while (i < len) {
    const ch = css[i];

    // Comments /* ... */
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const nextIdx = end === -1 ? len : end + 2;
      const prev = lastChar();
      const nextCh = nextIdx < len ? css[nextIdx] : '';
      if (inDecl() ? (isDeclTokenChar(prev) && isDeclTokenChar(nextCh)) : (isWordLike(prev) && isWordLike(nextCh))) pendingSpace = true;
      i = nextIdx;
      continue;
    }

    // Whitespace
    if (WS_RE.test(ch)) {
      while (i < len && WS_RE.test(css[i])) i++;
      pendingSpace = true;
      continue;
    }

    // String literals ("..." or '...') — preserve verbatim
    if (ch === '"' || ch === "'") {
      flushSpaceIfNeeded(ch);
      const quote = ch;
      let j = i + 1;
      while (j < len) {
        if (css[j] === '\\') { j += 2; continue; }
        if (css[j] === quote) { j++; break; }
        j++;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }

    // url(...) — preserve inner URL verbatim (trimming outer whitespace only)
    if ((ch === 'u' || ch === 'U') && /^url\(/i.test(css.slice(i, i + 4)) && (pendingSpace || !/[a-zA-Z0-9_-]/.test(lastChar()))) {
      flushSpaceIfNeeded('u');
      let j = i + 4;
      while (j < len && WS_RE.test(css[j])) j++;
      if (j < len && (css[j] === '"' || css[j] === "'")) {
        const quote = css[j];
        const qStart = j;
        j++;
        while (j < len) {
          if (css[j] === '\\') { j += 2; continue; }
          if (css[j] === quote) { j++; break; }
          j++;
        }
        const quoted = css.slice(qStart, j);
        const afterQuote = j;
        while (j < len) {
          if (WS_RE.test(css[j])) { j++; continue; }
          if (css[j] === '/' && css[j + 1] === '*') {
            const end = css.indexOf('*/', j + 2);
            j = end === -1 ? len : end + 2;
            continue;
          }
          break;
        }
        if (j < len && css[j] === ')') {
          j++;
          out += `url(${quoted})`;
        } else {
          // Unexpected url modifiers after quote: copy verbatim through closing ')'
          let k = afterQuote;
          let depth = 1;
          while (k < len && depth > 0) {
            if (css[k] === '\\') { k += 2; continue; }
            if (css[k] === '"' || css[k] === "'") {
              const q2 = css[k++];
              while (k < len) { if (css[k] === '\\') { k += 2; continue; } if (css[k] === q2) { k++; break; } k++; }
              continue;
            }
            if (css[k] === '(') depth++;
            else if (css[k] === ')') depth--;
            k++;
          }
          out += `url(${quoted}${css.slice(afterQuote, k)}`;
          j = k;
        }
      } else {
        const uStart = j;
        while (j < len && css[j] !== ')') {
          if (css[j] === '\\') { j += 2; continue; }
          j++;
        }
        // Trim leading whitespace and only unescaped trailing whitespace (preserve `url(foo\ )`)
        let rawEnd = j;
        while (rawEnd > uStart && WS_RE.test(css[rawEnd - 1])) {
          let slashes = 0;
          for (let b = rawEnd - 2; b >= uStart && css[b] === '\\'; b--) slashes++;
          if (slashes % 2 === 1) break;
          rawEnd--;
        }
        const rawUrl = css.slice(uStart, rawEnd).trimStart();
        if (j < len && css[j] === ')') j++;
        out += `url(${rawUrl})`;
      }
      i = j;
      continue;
    }

    // Backslash escape (including CSS hex escapes with their mandatory trailing space)
    if (ch === '\\') {
      flushSpaceIfNeeded('\\');
      let j = i + 1;
      if (j < len && HEX_RE.test(css[j])) {
        let count = 0;
        while (j < len && count < 6 && HEX_RE.test(css[j])) { j++; count++; }
        if (j < len && css[j] === '\r' && css[j + 1] === '\n') j += 2;
        else if (j < len && WS_RE.test(css[j])) j++;
      } else if (j < len) {
        j++;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }

    // Track @rule name when in selector / top-level context
    if (ch === '@' && !inDecl() && parenDepth === 0) {
      flushSpaceIfNeeded('@');
      let j = i + 1;
      while (j < len && /[a-zA-Z0-9_-]/.test(css[j])) j++;
      atRulePending = css.slice(i + 1, j).toLowerCase();
      inAtRuleHead = true;
      out += css.slice(i, j);
      i = j;
      continue;
    }

    if (ch === '(') {
      flushSpaceIfNeeded('(');
      const isSelectorFn = /(?:^|[^a-zA-Z0-9_-])selector$/i.test(out);
      parenStack.push(isSelectorFn ? 'selector-fn' : 'other');
      parenDepth++;
      out += '(';
      i++;
      continue;
    }

    if (ch === ')') {
      pendingSpace = false;
      if (parenDepth > 0) parenDepth--;
      if (parenStack.length) parenStack.pop();
      out += ')';
      i++;
      continue;
    }

    if (ch === '{') {
      pendingSpace = false;
      if (atRulePending) {
        blockStack.push(NESTED_AT_RULES.has(atRulePending) ? 'at-nested' : 'decl');
        atRulePending = '';
      inAtRuleHead = false;
      } else {
        blockStack.push('decl');
      }
      curDeclName = '';
      inDeclValue = false;
      out += '{';
      i++;
      continue;
    }

    if (ch === '}') {
      pendingSpace = false;
      // Drop redundant trailing ';' before '}', while preserving empty custom property value `--x: `.
      if (out.endsWith(';') && !/--[a-zA-Z0-9_-]+: ;$/.test(out)) {
        out = out.slice(0, -1);
      }
      if (blockStack.length) blockStack.pop();
      curDeclName = '';
      inDeclValue = false;
      atRulePending = '';
      inAtRuleHead = false;
      out += '}';
      i++;
      continue;
    }

    if (ch === ';') {
      pendingSpace = false;
      out += ';';
      curDeclName = '';
      inDeclValue = false;
      atRulePending = '';
      inAtRuleHead = false;
      i++;
      continue;
    }

    if (ch === ':' && inDecl() && parenDepth === 0 && !inDeclValue && !isNestedSelectorAhead(i)) {
      pendingSpace = false;
      inDeclValue = true;
      out += ':';
      i++;
      // Preserve single space for empty CSS custom property values (`--tw-blur: ;` / `--tw-blur: }`).
      if (curDeclName.startsWith('--')) {
        let probe = i;
        let sawWs = false;
        while (probe < len) {
          if (WS_RE.test(css[probe])) { sawWs = true; probe++; }
          else if (css[probe] === '/' && css[probe + 1] === '*') {
            const cEnd = css.indexOf('*/', probe + 2);
            probe = cEnd === -1 ? len : cEnd + 2;
          } else break;
        }
        if (sawWs && probe < len && (css[probe] === ';' || css[probe] === '}')) {
          out += ' ';
          i = probe;
        }
      }
      continue;
    }

    // Track property name inside declaration block
    if (inDecl() && parenDepth === 0 && !inDeclValue) {
      flushSpaceIfNeeded(ch);
      curDeclName += ch;
      out += ch;
      i++;
      continue;
    }

    flushSpaceIfNeeded(ch);
    out += ch;
    i++;
  }

  return out.trim();
}

function packageNameFromSpecifier(specifier) {
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/');
  return specifier.split('/')[0];
}

function pickExportTarget(entry) {
  if (typeof entry === 'string') return entry;
  if (Array.isArray(entry)) {
    for (const item of entry) {
      const picked = pickExportTarget(item);
      if (picked) return picked;
    }
    return null;
  }
  if (entry && typeof entry === 'object') {
    for (const cond of ['import', 'node', 'default', 'require']) {
      if (Object.hasOwn(entry, cond)) {
        const picked = pickExportTarget(entry[cond]);
        if (picked) return picked;
      }
    }
  }
  return null;
}

async function resolveEsmFromRoot(root, specifier) {
  const pkgName = packageNameFromSpecifier(specifier);
  const rest = specifier.slice(pkgName.length);
  const subpath = rest ? `.${rest}` : '.';
  let dir = path.resolve(root);
  while (true) {
    const pkgDir = path.join(dir, 'node_modules', ...pkgName.split('/'));
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    try {
      const pkgJson = JSON.parse(await readFile(pkgJsonPath, 'utf8'));
      let target = null;
      if (pkgJson.exports !== undefined) {
        if (typeof pkgJson.exports === 'string') {
          target = subpath === '.' ? pkgJson.exports : null;
        } else if (pkgJson.exports && typeof pkgJson.exports === 'object') {
          if (Object.hasOwn(pkgJson.exports, subpath)) {
            target = pickExportTarget(pkgJson.exports[subpath]);
          } else if (subpath === '.' && !Object.keys(pkgJson.exports).some(k => k.startsWith('.'))) {
            target = pickExportTarget(pkgJson.exports);
          } else {
            let bestPrefixLen = -1;
            let bestSuffixLen = -1;
            for (const [pattern, val] of Object.entries(pkgJson.exports)) {
              const star = pattern.indexOf('*');
              if (star === -1) continue;
              const prefix = pattern.slice(0, star);
              const suffix = pattern.slice(star + 1);
              if (subpath.startsWith(prefix) && subpath.endsWith(suffix) && subpath.length >= prefix.length + suffix.length) {
                if (prefix.length > bestPrefixLen || (prefix.length === bestPrefixLen && suffix.length > bestSuffixLen)) {
                  const matched = subpath.slice(prefix.length, subpath.length - suffix.length);
                  const rawTarget = pickExportTarget(val);
                  if (rawTarget) {
                    target = rawTarget.replaceAll('*', matched);
                    bestPrefixLen = prefix.length;
                    bestSuffixLen = suffix.length;
                  }
                }
              }
            }
          }
        }
      } else if (subpath === '.') {
        target = pkgJson.module ?? pkgJson.main ?? 'index.js';
      } else {
        for (const cand of [subpath, `${subpath}.mjs`, `${subpath}.js`, `${subpath}/index.mjs`, `${subpath}/index.js`]) {
          const abs = path.resolve(pkgDir, cand);
          if (await fileExists(abs)) return abs;
        }
      }
      if (target) {
        const resolvedAbs = path.resolve(pkgDir, target);
        if (await fileExists(resolvedAbs)) return resolvedAbs;
      }
    } catch {
      // Continue walking up parent node_modules directories.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function loadConsumerModule(req, root, specifier, { optional = false } = {}) {
  let resolved;
  let requireError;
  try {
    resolved = req.resolve(specifier);
  } catch (error) {
    requireError = error;
    // Fallback for ESM-only packages whose `exports` only defines `"import"` (no `"require"`).
    const esmAbs = await resolveEsmFromRoot(root, specifier);
    if (esmAbs) return await import(pathToFileURL(esmAbs).href);
    if (optional) return null;
    const pkgName = packageNameFromSpecifier(specifier);
    throw new Error(
      `[@solid-mini/solid-mini/tailwind] Could not resolve "${specifier}" from "${root}". `
      + `Install it in your project: npm i -D ${pkgName} (or pnpm add -D ${pkgName}).`,
      { cause: requireError },
    );
  }
  try {
    return req(resolved);
  } catch (error) {
    if (error && (error.code === 'ERR_REQUIRE_ESM' || error.code === 'ERR_REQUIRE_ASYNC_MODULE')) {
      return await import(pathToFileURL(resolved).href);
    }
    throw error;
  }
}

function unwrapDefault(mod) {
  return mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod;
}

async function fileExists(filename) {
  try {
    await stat(filename);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function resolveTailwindConfigPath(root, configOption, isExplicit) {
  if (configOption === false || configOption === '') return undefined;

  if (isExplicit) {
    const configAbs = path.resolve(root, configOption);
    if (!(await fileExists(configAbs))) {
      throw new Error(`[@solid-mini/solid-mini/tailwind] Tailwind config not found: ${configAbs}`);
    }
    return configAbs;
  }
  for (const candidate of DEFAULT_TAILWIND_CONFIGS) {
    const abs = path.resolve(root, candidate);
    if (await fileExists(abs)) return abs;
  }
  return undefined;
}

async function resolvePackageMajor(root, pkgName) {
  const pkgJsonAbs = await resolveEsmFromRoot(root, `${pkgName}/package.json`);
  if (!pkgJsonAbs) return null;
  try {
    const pkgJson = JSON.parse(await readFile(pkgJsonAbs, 'utf8'));
    const major = Number.parseInt(String(pkgJson.version ?? ''), 10);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

function resolveGlobArray(root, entries) {
  return entries.map(entry => {
    const negated = entry.startsWith('!');
    const raw = negated ? entry.slice(1) : entry;
    const resolved = path.isAbsolute(raw) ? raw : path.join(root, raw);
    return negated ? `!${resolved}` : resolved;
  });
}

function resolveContentPatterns(root, optionContent) {
  if (optionContent === undefined) return [path.join(root, 'src/**/*.{ts,tsx}')];
  const files = Array.isArray(optionContent) ? optionContent : optionContent?.files;
  if (!Array.isArray(files) || !files.every(entry => typeof entry === 'string')) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.content must be a string array or { files: string[] }');
  }
  return resolveGlobArray(root, files);
}

function buildTailwindDirectives(rawCss, configAbs, contentPatterns) {
  const directives = [];
  if (configAbs && !/@config\b/.test(rawCss)) directives.push(`@config "${configAbs}";`);
  for (const entry of contentPatterns) {
    const negated = entry.startsWith('!');
    const pattern = negated ? entry.slice(1) : entry;
    directives.push(negated ? `@source not "${pattern}";` : `@source "${pattern}";`);
  }
  return directives.length ? `${directives.join('\n')}\n${rawCss}` : rawCss;
}

/**
 * Convert lowercase `px` lengths in a CSS declaration value to `rpx` by `ratio`
 * (default 1:1 matching Taro `pxtransform` at `designWidth: 750`).
 * Preserves quoted strings, `url(...)`, existing `rpx`, and uppercase `PX`.
 */
export function transformPxToRpx(value, ratio = 1) {
  if (typeof ratio !== 'number' || !Number.isFinite(ratio) || ratio <= 0) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] transformPxToRpx ratio must be a positive finite number');
  }
  if (!value || !value.includes('px')) return value;
  const len = value.length;
  let out = '';
  let i = 0;

  while (i < len) {
    const ch = value[i];
    // Preserve CSS comments verbatim
    if (ch === '/' && value[i + 1] === '*') {
      const end = value.indexOf('*/', i + 2);
      const nextIdx = end === -1 ? len : end + 2;
      out += value.slice(i, nextIdx);
      i = nextIdx;
      continue;
    }
    // Preserve quoted strings verbatim
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      while (j < len) {
        if (value[j] === '\\') { j += 2; continue; }
        if (value[j] === q) { j++; break; }
        j++;
      }
      out += value.slice(i, j);
      i = j;
      continue;
    }
    // Preserve url(...) verbatim
    if ((ch === 'u' || ch === 'U') && /^url\(/i.test(value.slice(i, i + 4)) && (i === 0 || !/[a-zA-Z0-9_-]/.test(value[i - 1]))) {
      let j = i + 4;
      let q = null;
      while (j < len) {
        const c = value[j];
        if (q) {
          if (c === '\\') { j += 2; continue; }
          if (c === q) q = null;
          j++;
        } else {
          if (c === '\\') { j += 2; continue; }
          if (c === '"' || c === "'") { q = c; j++; }
          else if (c === ')') { j++; break; }
          else j++;
        }
      }
      out += value.slice(i, j);
      i = j;
      continue;
    }
    // Skip custom property name inside var(--name, fallback) so `var(--gap-16px, 8px)` preserves `--gap-16px`
    if ((ch === 'v' || ch === 'V') && /^var\(/i.test(value.slice(i, i + 4)) && (i === 0 || !/[a-zA-Z0-9_-]/.test(value[i - 1]))) {
      let j = i + 4;
      while (j < len && value[j] !== ',' && value[j] !== ')') j++;
      out += value.slice(i, j);
      i = j;
      continue;
    }
    // Match numeric literal followed by lowercase `px` (never inside hyphenated CSS idents like `fade-10px` or `--gap-16px`)
    if ((ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) && (i === 0 || !/[a-zA-Z0-9_-]/.test(value[i - 1]))) {
      const m = /^(-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)px(?![a-zA-Z0-9_-])/.exec(value.slice(i));
      if (m) {
        const num = Number(m[1]);
        const scaled = Number((num * ratio).toFixed(4));
        out += `${Object.is(scaled, -0) ? 0 : scaled}rpx`;
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function tailwind(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options must be an object');
  }
  const {
    entry = 'src/app.css',
    config,
    content,
    rem2rpx = true,
    px2rpx = false,
    outFile = 'app.wxss',
    minify,
    skipRuntime = true,
  } = options;
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.entry must be a non-empty string');
  }
  if (typeof outFile !== 'string' || !outFile.trim()) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.outFile must be a non-empty string');
  }
  if (config !== undefined && config !== false && typeof config !== 'string') {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.config must be a string or false');
  }
  if (path.isAbsolute(outFile) || outFile.startsWith('/') || outFile.startsWith('\\') || outFile.split(/[\\/]/).includes('..')) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.outFile must be a relative path inside outdir');
  }
  if (minify !== undefined && typeof minify !== 'boolean') {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.minify must be a boolean');
  }
  if (typeof skipRuntime !== 'boolean') {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.skipRuntime must be a boolean');
  }
  if (typeof rem2rpx !== 'boolean' && (rem2rpx === null || typeof rem2rpx !== 'object' || Array.isArray(rem2rpx))) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.rem2rpx must be a boolean or an object');
  }
  if (typeof px2rpx !== 'boolean' && (typeof px2rpx !== 'number' || !Number.isFinite(px2rpx) || px2rpx <= 0)) {
    throw new TypeError('[@solid-mini/solid-mini/tailwind] options.px2rpx must be a boolean or a positive number');
  }
  const px2rpxRatio = px2rpx === true ? 1 : typeof px2rpx === 'number' ? px2rpx : 0;
  const explicitConfig = options.config !== undefined;

  const states = new WeakMap();
  const fallbackKey = {};
  const stateKeyFor = ctx => (ctx && typeof ctx.build === 'object' && ctx.build !== null ? ctx.build : fallbackKey);

  return {
    name: 'solid-mini-tailwind',

    async buildStart(ctx) {
      const stateKey = stateKeyFor(ctx);
      states.delete(stateKey);

      const { root } = ctx;
      const req = createRequire(path.join(root, 'package.json'));
      const depResults = await Promise.allSettled([
        loadConsumerModule(req, root, 'postcss'),
        loadConsumerModule(req, root, '@tailwindcss/postcss'),
        loadConsumerModule(req, root, 'autoprefixer', { optional: true }),
        loadConsumerModule(req, root, 'weapp-tailwindcss/core'),
      ]);
      for (const res of depResults) {
        if (res.status === 'rejected') throw res.reason;
      }
      const [postcssMod, tailwindPostcssMod, autoprefixerMod, weappTwMod] = depResults.map(r => r.value);

      const postcss = unwrapDefault(postcssMod);
      const tailwindPostcss = unwrapDefault(tailwindPostcssMod);
      const autoprefixer = autoprefixerMod ? unwrapDefault(autoprefixerMod) : null;
      const tailwindMajor = await resolvePackageMajor(root, 'tailwindcss');
      if (tailwindMajor === null) {
        throw new Error(`[@solid-mini/solid-mini/tailwind] Could not resolve "tailwindcss" from "${root}". Install Tailwind CSS v4: npm i -D tailwindcss@^4 @tailwindcss/postcss`);
      }
      if (tailwindMajor < 4) {
        throw new Error(`[@solid-mini/solid-mini/tailwind] Requires Tailwind CSS v4 (found v${tailwindMajor}). Upgrade tailwindcss to ^4.0.0 and install @tailwindcss/postcss.`);
      }
      const createContext = weappTwMod?.createContext ?? weappTwMod?.default?.createContext;
      if (typeof createContext !== 'function') {
        throw new Error('[@solid-mini/solid-mini/tailwind] Failed to load createContext from "weapp-tailwindcss/core".');
      }

      const entryAbs = path.resolve(root, entry);
      let rawCss;
      try {
        rawCss = await readFile(entryAbs, 'utf8');
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          throw new Error(`[@solid-mini/solid-mini/tailwind] Entry CSS not found: ${entryAbs}`, { cause: error });
        }
        throw error;
      }

      const configAbs = await resolveTailwindConfigPath(root, config, explicitConfig);
      const contentPatterns = resolveContentPatterns(root, content);
      const inputCss = buildTailwindDirectives(rawCss, configAbs, contentPatterns);

      const postcssPlugins = [tailwindPostcss()];
      if (typeof autoprefixer === 'function') postcssPlugins.push(autoprefixer());
      if (px2rpxRatio > 0) {
        postcssPlugins.push({
          postcssPlugin: 'solid-mini-px2rpx',
          Declaration(decl) {
            if (decl.value && decl.value.includes('px')) {
              decl.value = transformPxToRpx(decl.value, px2rpxRatio);
            }
          },
        });
      }

      const postcssRes = await postcss(postcssPlugins).process(inputCss, {
        from: entryAbs,
        to: path.resolve(ctx.outdir, outFile),
      });
      const classNameSet = extractClassNames(postcssRes.css);
      const twCtx = createContext({
        rem2rpx,
        tailwindcss: { version: 4, v4: { cssEntries: [entryAbs] } },
      });
      states.set(stateKey, { twCtx, classNameSet });

      const wxssRes = await twCtx.transformWxss(postcssRes.css);
      const rawWxss = typeof wxssRes === 'string' ? wxssRes : wxssRes.css;
      const shouldMinify = minify ?? ctx.minify;
      const finalWxss = shouldMinify ? minifyCss(rawWxss) : rawWxss;

      const watchSet = new Set([entryAbs]);
      if (configAbs) watchSet.add(configAbs);
      for (const msg of postcssRes.messages ?? []) {
        if (msg.type === 'dependency' && typeof msg.file === 'string') {
          watchSet.add(path.resolve(msg.file));
        }
      }
      return {
        emitFiles: { [outFile]: finalWxss },
        watchFiles: [...watchSet],
      };
    },

    async transformWxml(code, ctx) {
      const state = states.get(stateKeyFor(ctx));
      if (!state?.twCtx) return code;
      const transformed = await state.twCtx.transformWxml(code, { runtimeSet: state.classNameSet });
      return typeof transformed === 'string' ? transformed : transformed.code;
    },

    async transformJs(code, ctx) {
      const state = states.get(stateKeyFor(ctx));
      if (!state?.twCtx || (skipRuntime && ctx?.isRuntime)) return code;
      const transformed = await state.twCtx.transformJs(code, { classNameSet: state.classNameSet, runtimeSet: state.classNameSet });
      return typeof transformed === 'string' ? transformed : transformed.code;
    },
  };
}
