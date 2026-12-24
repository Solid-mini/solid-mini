import { rolldown } from 'rolldown';
import { parseSync } from 'rolldown/utils';
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

const ROLLDOWN_RUNTIME_ID = '\0rolldown/runtime.js';
const SCOPE_TYPES = new Set([
  'Program', 'BlockStatement', 'FunctionDeclaration', 'FunctionExpression',
  'ArrowFunctionExpression', 'CatchClause', 'ForStatement', 'ForInStatement',
  'ForOfStatement', 'SwitchStatement', 'StaticBlock', 'ClassDeclaration', 'ClassExpression',
]);
const VAR_SCOPE_TYPES = new Set([
  'Program', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'StaticBlock',
]);

/** Shared per-build filesystem & compilation cache to avoid redundant syscalls and TSX parses. */
export function createBuildContext() {
  const realCache = new Map();
  const sourceCache = new Map();
  const compileCache = new Map();

  async function canonicalPath(filename) {
    const resolved = path.resolve(filename);
    if (realCache.has(resolved)) return realCache.get(resolved);
    let result;
    try {
      result = await realpath(resolved);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(resolved);
      result = parent === resolved ? resolved : path.join(await canonicalPath(parent), path.basename(resolved));
    }
    realCache.set(resolved, result);
    if (result !== resolved) realCache.set(result, result);
    return result;
  }

  async function readSource(canonical) {
    if (sourceCache.has(canonical)) return sourceCache.get(canonical);
    const content = await readFile(canonical, 'utf8');
    sourceCache.set(canonical, content);
    return content;
  }

  return { canonicalPath, readSource, compileCache };
}

function createDiagnosticError(message, location) {
  const error = new Error(message);
  error.errors = [{ text: message, ...(location ? { location } : {}) }];
  return error;
}

export function rolldownMinifyConfig(minify) {
  return minify ? { compress: { dropDebugger: true, dropConsole: false }, mangle: true } : false;
}

function staticStringValue(node) {
  if (!node) return undefined;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && !node.expressions.length && node.quasis.length === 1) {
    return node.quasis[0].value.cooked;
  }
  return undefined;
}

function collectPatternIdents(pattern, out) {
  if (!pattern) return;
  if (pattern.type === 'Identifier') { out.push(pattern); return; }
  if (pattern.type === 'ObjectPattern') {
    for (const prop of pattern.properties) {
      collectPatternIdents(prop.type === 'RestElement' ? prop.argument : prop.value, out);
    }
  } else if (pattern.type === 'ArrayPattern') {
    for (const el of pattern.elements) if (el) collectPatternIdents(el, out);
  } else if (pattern.type === 'AssignmentPattern') {
    collectPatternIdents(pattern.left, out);
  } else if (pattern.type === 'RestElement') {
    collectPatternIdents(pattern.argument, out);
  }
}

/**
 * Inspect a bundled CJS chunk string in memory using Rolldown's native Rust OXC parser
 * to determine exact imported runtime bindings after tree-shaking.
 * Returns `undefined` if the runtime namespace escapes or is accessed dynamically.
 */
export function collectRuntimeUsageFromCode(code, runtimeTarget, { hasRolldownRuntime = false, runtimeHelperSpecs = null, filename = 'chunk.js' } = {}) {
  if (!code.includes(runtimeTarget)) return ['flush'];
  const program = parseSync(filename, code).program;

  const parentOf = new WeakMap();
  const scopeOf = new WeakMap();
  const scopeBindings = new WeakMap();
  const declIdents = new WeakSet();
  const identBinding = new WeakMap();

  const ensureScope = node => {
    let map = scopeBindings.get(node);
    if (!map) { map = new Map(); scopeBindings.set(node, map); }
    return map;
  };
  const bindIdent = (scopeNode, ident) => {
    const map = ensureScope(scopeNode);
    let sym = map.get(ident.name);
    if (!sym) { sym = Symbol(ident.name); map.set(ident.name, sym); }
    declIdents.add(ident);
    identBinding.set(ident, sym);
    return sym;
  };
  const bindPattern = (scopeNode, pattern) => {
    const ids = [];
    collectPatternIdents(pattern, ids);
    for (const id of ids) bindIdent(scopeNode, id);
  };
  const nearestVarScope = scopeNode => {
    let cur = scopeNode;
    while (cur && !VAR_SCOPE_TYPES.has(cur.type)) cur = scopeOf.get(cur);
    return cur ?? program;
  };

  const requireCalls = [];
  const allIdents = [];

  function indexAst(node, parent, currentScope) {
    if (!node || typeof node !== 'object') return;
    parentOf.set(node, parent);
    scopeOf.set(node, currentScope);
    const nextScope = SCOPE_TYPES.has(node.type) ? (ensureScope(node), node) : currentScope;

    if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
      if (node.id) bindIdent(node.type === 'FunctionDeclaration' ? currentScope : node, node.id);
      for (const param of node.params) bindPattern(node, param);
    } else if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      if (node.id) bindIdent(node.type === 'ClassDeclaration' ? currentScope : node, node.id);
    } else if (node.type === 'CatchClause' && node.param) {
      bindPattern(node, node.param);
    } else if (node.type === 'VariableDeclaration') {
      const targetScope = node.kind === 'var' ? nearestVarScope(currentScope) : currentScope;
      for (const decl of node.declarations) bindPattern(targetScope, decl.id);
    } else if (
      node.type === 'CallExpression' && node.callee.type === 'Identifier' && node.callee.name === 'require'
      && node.arguments.length === 1 && staticStringValue(node.arguments[0]) === runtimeTarget
    ) {
      requireCalls.push(node);
    } else if (node.type === 'Identifier') {
      allIdents.push(node);
    }

    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'loc' || key === 'range') continue;
      const val = node[key];
      if (!val || typeof val !== 'object') continue;
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          if (val[i]?.type) indexAst(val[i], node, nextScope);
        }
      } else if (val.type) {
        indexAst(val, node, nextScope);
      }
    }
  }

  indexAst(program, null, null);

  const resolveSymbol = ident => {
    let scope = scopeOf.get(ident);
    while (scope) {
      const sym = scopeBindings.get(scope)?.get(ident.name);
      if (sym) return sym;
      scope = scopeOf.get(scope);
    }
    return undefined;
  };

  const memberName = (member, obj) => {
    if (member.type !== 'MemberExpression' || member.object !== obj) return null;
    if (!member.computed && member.property.type === 'Identifier') return member.property.name;
    if (member.computed) return staticStringValue(member.property);
    return undefined;
  };

  const toEsmSymbols = new Set();
  if (hasRolldownRuntime) {
    const isToEsmFn = fn => {
      if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression' && fn.type !== 'FunctionDeclaration')) return false;
      if (fn.params.length < 2 || fn.params.length > 3) return false;
      const src = code.slice(fn.start, fn.end);
      return src.includes('__esModule') && (src.includes('"default"') || src.includes("'default'") || src.includes('`default`'));
    };
    for (const stmt of program.body) {
      if (stmt.type === 'VariableDeclaration') {
        for (const decl of stmt.declarations) {
          if (decl.id.type === 'Identifier' && isToEsmFn(decl.init)) {
            const sym = identBinding.get(decl.id);
            if (sym) toEsmSymbols.add(sym);
          }
        }
      } else if (stmt.type === 'FunctionDeclaration' && stmt.id && isToEsmFn(stmt)) {
        const sym = identBinding.get(stmt.id);
        if (sym) toEsmSymbols.add(sym);
      }
    }
  }
  const helperChunkProps = new Map();
  if (runtimeHelperSpecs?.size) {
    const propsForSpec = spec => {
      if (runtimeHelperSpecs instanceof Map) return runtimeHelperSpecs.get(spec);
      return runtimeHelperSpecs.has(spec) ? new Set(['__toESM']) : undefined;
    };
    for (const stmt of program.body) {
      if (stmt.type !== 'VariableDeclaration') continue;
      for (const decl of stmt.declarations) {
        if (decl.id.type !== 'Identifier' || !decl.init || decl.init.type !== 'CallExpression') continue;
        if (decl.init.callee.type !== 'Identifier' || decl.init.callee.name !== 'require' || decl.init.arguments.length !== 1) continue;
        const spec = staticStringValue(decl.init.arguments[0]);
        const allowedProps = spec ? propsForSpec(spec) : undefined;
        if (allowedProps?.size) {
          const sym = identBinding.get(decl.id);
          if (sym) helperChunkProps.set(sym, allowedProps);
        }
      }
    }
  }
  const isValidSecondToEsmArg = arg => {
    if (!arg) return true;
    if (arg.type === 'Literal' && (typeof arg.value === 'number' || typeof arg.value === 'boolean')) return true;
    if (arg.type === 'UnaryExpression' && arg.operator === '!' && arg.argument?.type === 'Literal'
      && (arg.argument.value === 0 || arg.argument.value === 1)) return true;
    return false;
  };
  const isToEsmCall = node => {
    if (!node || node.type !== 'CallExpression' || node.arguments.length < 1 || node.arguments.length > 2) return false;
    if (!isValidSecondToEsmArg(node.arguments[1])) return false;
    if (hasRolldownRuntime && node.callee.type === 'Identifier' && toEsmSymbols.has(resolveSymbol(node.callee))) {
      return true;
    }
    if (helperChunkProps.size && node.callee.type === 'MemberExpression' && !node.callee.computed
      && node.callee.object.type === 'Identifier' && node.callee.property.type === 'Identifier') {
      const allowedProps = helperChunkProps.get(resolveSymbol(node.callee.object));
      if (allowedProps?.has(node.callee.property.name)) return true;
    }
    return false;
  };

  const names = new Set(['flush']);
  const aliasSymbols = new Set();

  for (const call of requireCalls) {
    let top = call;
    for (let p = parentOf.get(top); p; p = parentOf.get(top)) {
      if (p.type === 'ParenthesizedExpression'
        || (isToEsmCall(p) && p.arguments[0] === top)) {
        top = p;
      } else break;
    }
    const parent = parentOf.get(top);
    if (!parent) return undefined;
    if (parent.type === 'VariableDeclarator' && parent.init === top && parent.id.type === 'Identifier') {
      const sym = identBinding.get(parent.id);
      if (sym) aliasSymbols.add(sym); else return undefined;
    } else if (parent.type === 'MemberExpression' && parent.object === top) {
      const prop = memberName(parent, top);
      if (prop !== undefined) names.add(prop); else return undefined;
    } else if (parent.type !== 'ExpressionStatement'
      && !(parent.type === 'SequenceExpression' && parent.expressions.at(-1) !== top)) {
      return undefined;
    }
  }

  if (aliasSymbols.size) {
    for (const ident of allIdents) {
      if (declIdents.has(ident)) continue;
      const parent = parentOf.get(ident);
      if (!parent) continue;
      if (
        (parent.type === 'MemberExpression' && !parent.computed && parent.property === ident)
        || (parent.type === 'Property' && parent.key === ident && (!parent.computed || parent.shorthand))
        || ((parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && !parent.computed && parent.key === ident)
        || ((parent.type === 'LabeledStatement' || parent.type === 'BreakStatement' || parent.type === 'ContinueStatement') && parent.label === ident)
      ) continue;

      const sym = resolveSymbol(ident);
      if (!sym || !aliasSymbols.has(sym)) continue;

      const prop = memberName(parent, ident);
      if (prop !== null) {
        if (prop !== undefined) { names.add(prop); continue; }
        return undefined;
      }

      // Recognize Rolldown's CJS namespace interop: `alias = __toESM(alias)`
      if (hasRolldownRuntime || helperChunkProps.size) {
        const isSelfWrapAssign = (assign, targetSym) => (
          assign?.type === 'AssignmentExpression' && assign.operator === '='
          && assign.left.type === 'Identifier' && resolveSymbol(assign.left) === targetSym
          && isToEsmCall(assign.right)
          && assign.right.arguments[0].type === 'Identifier' && resolveSymbol(assign.right.arguments[0]) === targetSym
        );
        if (isSelfWrapAssign(parent, sym) || (parent.type === 'CallExpression' && parent.callee !== ident && isSelfWrapAssign(parentOf.get(parent), sym))) {
          continue;
        }
      }
      return undefined;
    }
  }

  return [...names].sort();
}

/**
 * Smart subpackage-aware Rolldown code-splitting config:
 * Merges shared business modules (>= 2 entries) into one clean `common` chunk per package scope,
 * avoiding tiny < 1 KB micro-chunks while keeping normal-subpackage-exclusive modules isolated.
 */
export function createSmartCodeSplitting(entryRouteById, normalSubRoots = []) {
  if (!normalSubRoots.length) {
    return { groups: [{ name: 'common', minShareCount: 2 }] };
  }
  const normalSubRootOf = route => normalSubRoots.find(sr => route.startsWith(`${sr}/`));
  return {
    groups: [{
      debugName: 'solid-mini-shared',
      minShareCount: 2,
      name(moduleId, ctx) {
        const owners = new Set();
        const visited = new Set([moduleId]);
        const stack = [moduleId];
        while (stack.length) {
          const cur = stack.pop();
          const info = ctx.getModuleInfo(cur);
          if (!info) continue;
          if (info.isEntry) {
            const route = entryRouteById.get(cur);
            const owner = !route || route === 'app' ? '__main__' : (normalSubRootOf(route) ?? '__main__');
            owners.add(owner);
            if (owners.size > 1) return 'common';
          }
          for (const imp of [...(info.importers ?? []), ...(info.dynamicImporters ?? [])]) {
            if (!visited.has(imp)) { visited.add(imp); stack.push(imp); }
          }
        }
        if (owners.size === 1) {
          const [sole] = owners;
          if (sole !== '__main__') return `sub-${sole.replaceAll('/', '_')}`;
        }
        return 'common';
      },
    }],
  };
}

/**
 * Bundle one or more TSX/TS/JS entries into in-memory CJS chunks via Rolldown (single-pass).
 * Collects exact inputGraph, specifierMap, rendererImporters, compiled TSX modules, and allInputs.
 */
export async function bundleEntries({
  input,
  dir,
  entryFileNames = '[name].js',
  chunkFileNames = 'chunks/[name]-[hash].js',
  runtimeId,
  compileModule,
  CompileError,
  blockedRuntimeModules,
  blockedRuntimeError,
  runtimeModules,
  conditions,
  minify = false,
  sourcemap = !minify,
  codeSplitting,
  define,
  compileOptionsFor,
  virtualEntries = null,
  componentScopes = null,
  context = createBuildContext(),
}) {
  const modules = new Map();
  const inputGraph = new Map();
  const specifierMap = new Map();
  const rendererImporters = new Set();
  const allInputs = new Set();
  let capturedError = null;

  const plugin = {
    name: 'solid-mini-tsx',
    resolveId: {
      async handler(source, importer) {
        if (blockedRuntimeModules.test(source)) {
          capturedError = createDiagnosticError(blockedRuntimeError);
          throw capturedError;
        }
        if (virtualEntries?.has(source)) {
          return source;
        }
        if (runtimeModules.test(source)) {
          if (source === '@solid-mini/solid-mini/renderer' && importer) {
            if (virtualEntries?.has(importer)) rendererImporters.add(importer);
            else if (!importer.startsWith('\0')) rendererImporters.add(await context.canonicalPath(importer));
          }
          return { id: runtimeId, external: true };
        }
        const compScope = importer && (componentScopes?.get(importer) ?? (!importer.startsWith('\0') ? componentScopes?.get(await context.canonicalPath(importer)) : undefined));
        const virtualRealImporter = importer && virtualEntries?.get(importer);
        if ((virtualRealImporter || compScope) && !source.startsWith('\0')) {
          const realImp = virtualRealImporter ?? importer;
          const fromKey = virtualRealImporter ? importer : await context.canonicalPath(importer);
          const resolved = await this.resolve(source, realImp, { skipSelf: true });
          if (resolved && !resolved.external && !resolved.id.startsWith('\0')) {
            const to = await context.canonicalPath(resolved.id);
            let targetKey = to;
            if (compScope && to.endsWith('.tsx') && virtualEntries) {
              targetKey = `${to}?sm-comp=${encodeURIComponent(compScope.route)}`;
              virtualEntries.set(targetKey, to);
              componentScopes.set(targetKey, compScope);
            }
            let specMap = specifierMap.get(fromKey);
            if (!specMap) { specMap = new Map(); specifierMap.set(fromKey, specMap); }
            specMap.set(source, targetKey);
            if (targetKey !== to) return targetKey;
          }
          return resolved;
        }
        if (importer && !importer.startsWith('\0') && !source.startsWith('\0') && importer.endsWith('.tsx')) {
          const resolved = await this.resolve(source, importer, { skipSelf: true });
          if (resolved && !resolved.external && !resolved.id.startsWith('\0')) {
            const from = await context.canonicalPath(importer);
            const to = await context.canonicalPath(resolved.id);
            let specMap = specifierMap.get(from);
            if (!specMap) { specMap = new Map(); specifierMap.set(from, specMap); }
            specMap.set(source, to);
          }
          return resolved;
        }
        return null;
      },
    },
    load: {
      filter: { id: /\.tsx(?:\?|$)/ },
      async handler(id) {
        try {
          const isVirtual = Boolean(virtualEntries?.has(id));
          const realPath = isVirtual ? virtualEntries.get(id) : await context.canonicalPath(id);
          const entryKey = isVirtual ? id : realPath;
          const opts = compileOptionsFor(entryKey, realPath);
          if (!opts) return null;
          let compiled = opts.cacheKey ? context.compileCache.get(opts.cacheKey) : undefined;
          if (!compiled) {
            const source = await context.readSource(realPath);
            compiled = compileModule(source, { ...opts.compileOpts, inlineSourceMap: false });
            if (opts.cacheKey) context.compileCache.set(opts.cacheKey, compiled);
          }
          modules.set(entryKey, compiled);
          return {
            code: compiled.code,
            map: sourcemap && compiled.map ? compiled.map : undefined,
            moduleType: 'js',
          };
        } catch (error) {
          if (error instanceof CompileError) {
            capturedError = createDiagnosticError(error.message, { ...error.location, file: id });
            throw capturedError;
          }
          throw error;
        }
      },
    },
    async buildEnd() {
      for (const modId of this.getModuleIds()) {
        const isVirtual = Boolean(virtualEntries?.has(modId));
        if ((!isVirtual && modId.startsWith('\0')) || modId === runtimeId) continue;
        const info = this.getModuleInfo(modId);
        if (!info || info.isExternal) continue;
        const from = isVirtual ? modId : await context.canonicalPath(modId);
        allInputs.add(isVirtual ? virtualEntries.get(modId) : from);
        let targets = inputGraph.get(from);
        if (!targets) { targets = new Set(); inputGraph.set(from, targets); }
        for (const depId of [...(info.importedIds ?? []), ...(info.dynamicallyImportedIds ?? [])]) {
          const depVirtual = Boolean(virtualEntries?.has(depId));
          if ((!depVirtual && depId.startsWith('\0')) || depId === runtimeId) continue;
          targets.add(depVirtual ? depId : await context.canonicalPath(depId));
        }
      }
    },
  };

  let bundle;
  try {
    bundle = await rolldown({
      input,
      platform: 'neutral',
      preserveEntrySignatures: false,
      resolve: { conditionNames: conditions },
      transform: {
        target: 'es2020',
        ...(define && Object.keys(define).length ? { define: { ...define } } : {}),
      },
      onwarn(warning, defaultHandler) {
        if (warning.code === 'EMPTY_BUNDLE') return;
        defaultHandler(warning);
      },
      plugins: [plugin],
    });

    const generated = await bundle.generate({
      dir,
      format: 'cjs',
      entryFileNames,
      chunkFileNames,
      sourcemap,
      minify: rolldownMinifyConfig(minify),
      comments: minify ? false : undefined,
      esModule: false,
      externalLiveBindings: false,
      ...(codeSplitting !== undefined ? { codeSplitting } : {}),
    });

    const chunks = generated.output.filter(item => item.type === 'chunk');
    return { chunks, modules, inputGraph, specifierMap, rendererImporters, allInputs };
  } catch (error) {
    if (capturedError) throw capturedError;
    throw error;
  } finally {
    if (bundle) await bundle.close();
  }
}

/**
 * Relocate chunks imported exclusively by pages of a single normal subpackage from
 * main `chunks/` into `<subRoot>/chunks/`, collect exact runtimeUsage in memory,
 * and rewrite relative `require(...)` & runtime sentinel references before any disk write.
 */
export function finalizeChunksInMemory({
  chunks,
  stage,
  chunkPrefix,
  normalSubRoots = [],
  reservedRoutes = new Set(),
  runtimeSentinel,
  runtimeFile,
}) {
  const moveMap = new Map();

  if (normalSubRoots.length) {
    const deps = new Map();
    const jsRels = [];
    for (const chunk of chunks) {
      const rel = chunk.fileName;
      jsRels.push(rel);
      const outDeps = new Set();
      for (const imp of [...(chunk.imports ?? []), ...(chunk.dynamicImports ?? [])]) {
        if (imp !== runtimeSentinel && imp.endsWith('.js')) outDeps.add(imp);
      }
      deps.set(rel, outDeps);
    }

    const normalSubRootOf = rel => normalSubRoots.find(sr => rel.startsWith(`${sr}/`));
    const owners = new Map();
    for (const rel of jsRels) {
      if (rel.startsWith(chunkPrefix)) continue;
      const owner = rel === 'app.js' ? '__main__' : (normalSubRootOf(rel) ?? '__main__');
      const visited = new Set([rel]);
      const stack = [rel];
      while (stack.length) {
        const cur = stack.pop();
        for (const next of deps.get(cur) ?? []) {
          if (visited.has(next)) continue;
          visited.add(next);
          if (next.startsWith(chunkPrefix)) {
            let set = owners.get(next);
            if (!set) { set = new Set(); owners.set(next, set); }
            set.add(owner);
          }
          stack.push(next);
        }
      }
    }

    for (const rel of jsRels) {
      if (!rel.startsWith(chunkPrefix)) continue;
      const chunkOwners = owners.get(rel);
      if (!chunkOwners || chunkOwners.size !== 1) continue;
      const [soleOwner] = chunkOwners;
      if (soleOwner === '__main__') continue;
      const newRel = `${soleOwner}/chunks/${path.posix.basename(rel)}`;
      if (reservedRoutes.has(newRel.replace(/\.js$/, ''))) continue;
      moveMap.set(rel, newRel);
    }
  }

  function extractExportedToEsmProps(code, filename) {
    const props = new Set(['__toESM']);
    let program;
    try {
      const parsed = parseSync(filename, code, { lang: 'js', sourceType: 'script' });
      if (parsed.errors.length) return props;
      program = parsed.program;
    } catch { return props; }
    const toEsmNames = new Set();
    const isToEsmFn = fn => {
      if (!fn || (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression' && fn.type !== 'FunctionDeclaration')) return false;
      if (fn.params.length < 2 || fn.params.length > 3) return false;
      const src = code.slice(fn.start, fn.end);
      return src.includes('__esModule') && (src.includes('"default"') || src.includes("'default'") || src.includes('`default`'));
    };
    const scanFn = node => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'VariableDeclarator' && node.id?.type === 'Identifier' && isToEsmFn(node.init)) {
        toEsmNames.add(node.id.name);
      } else if (node.type === 'FunctionDeclaration' && node.id?.type === 'Identifier' && isToEsmFn(node)) {
        toEsmNames.add(node.id.name);
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end') continue;
        const val = node[key];
        if (Array.isArray(val)) { for (const item of val) scanFn(item); }
        else if (val && typeof val === 'object' && typeof val.type === 'string') scanFn(val);
      }
    };
    scanFn(program);
    if (!toEsmNames.size) return props;
    const returnsToEsm = fn => {
      if (!fn) return false;
      if (fn.type === 'ArrowFunctionExpression' && fn.body?.type === 'Identifier' && toEsmNames.has(fn.body.name)) return true;
      if ((fn.type === 'ArrowFunctionExpression' || fn.type === 'FunctionExpression') && fn.body?.type === 'BlockStatement') {
        const ret = fn.body.body.find(st => st.type === 'ReturnStatement');
        if (ret?.argument?.type === 'Identifier' && toEsmNames.has(ret.argument.name)) return true;
      }
      return false;
    };
    const scanExports = node => {
      if (!node || typeof node !== 'object') return;
      // exports.t = __toESM  or  exports["t"] = __toESM
      if (node.type === 'AssignmentExpression' && node.operator === '='
        && node.left?.type === 'MemberExpression'
        && node.left.object?.type === 'Identifier' && node.left.object.name === 'exports'
        && node.right?.type === 'Identifier' && toEsmNames.has(node.right.name)) {
        const prop = node.left.computed ? staticStringValue(node.left.property) : (node.left.property?.type === 'Identifier' ? node.left.property.name : undefined);
        if (prop) props.add(prop);
      }
      // Object.defineProperty(exports, "t", { get: () => __toESM })
      if (node.type === 'CallExpression'
        && node.callee?.type === 'MemberExpression' && !node.callee.computed
        && node.callee.object?.type === 'Identifier' && node.callee.object.name === 'Object'
        && node.callee.property?.type === 'Identifier' && node.callee.property.name === 'defineProperty'
        && node.arguments?.length >= 3
        && node.arguments[0]?.type === 'Identifier' && node.arguments[0].name === 'exports') {
        const prop = staticStringValue(node.arguments[1]);
        const desc = node.arguments[2];
        if (prop && desc?.type === 'ObjectExpression') {
          for (const p of desc.properties ?? []) {
            if (p.type !== 'Property') continue;
            const k = p.computed ? staticStringValue(p.key) : (p.key?.type === 'Identifier' ? p.key.name : undefined);
            if (k === 'get' && returnsToEsm(p.value)) props.add(prop);
            if (k === 'value' && p.value?.type === 'Identifier' && toEsmNames.has(p.value.name)) props.add(prop);
          }
        }
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end') continue;
        const val = node[key];
        if (Array.isArray(val)) { for (const item of val) scanExports(item); }
        else if (val && typeof val === 'object' && typeof val.type === 'string') scanExports(val);
      }
    };
    scanExports(program);
    return props;
  }

  const rolldownRuntimeExports = new Map();
  for (const c of chunks) {
    if (c.moduleIds?.includes(ROLLDOWN_RUNTIME_ID)) {
      rolldownRuntimeExports.set(c.fileName, extractExportedToEsmProps(c.code, c.fileName));
    }
  }

  function rewriteRequiresAst(code, filename, rewriteSpec) {
    let program;
    try {
      const parsed = parseSync(filename, code, { lang: 'js', sourceType: 'script' });
      if (parsed.errors.length) return code;
      program = parsed.program;
    } catch {
      return code;
    }
    const patternBindsRequire = pat => {
      const idents = [];
      collectPatternIdents(pat, idents);
      return idents.some(id => id.name === 'require');
    };
    const blockBindsRequire = body => {
      if (!Array.isArray(body)) return false;
      for (const st of body) {
        if (st.type === 'VariableDeclaration') {
          for (const d of st.declarations ?? []) if (patternBindsRequire(d.id)) return true;
        } else if ((st.type === 'FunctionDeclaration' || st.type === 'ClassDeclaration') && st.id?.name === 'require') {
          return true;
        }
      }
      return false;
    };
    const edits = [];
    const visit = (node, shadowed) => {
      if (!node || typeof node !== 'object') return;
      let nextShadowed = shadowed;
      if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
        if ((node.id?.name === 'require') || (node.params ?? []).some(patternBindsRequire)) nextShadowed = true;
      } else if (node.type === 'ClassExpression' && node.id?.name === 'require') {
        nextShadowed = true;
      } else if (node.type === 'CatchClause' && node.param && patternBindsRequire(node.param)) {
        nextShadowed = true;
      } else if (node.type === 'ForStatement' && node.init?.type === 'VariableDeclaration'
        && (node.init.declarations ?? []).some(d => patternBindsRequire(d.id))) {
        nextShadowed = true;
      } else if ((node.type === 'ForInStatement' || node.type === 'ForOfStatement') && node.left?.type === 'VariableDeclaration'
        && (node.left.declarations ?? []).some(d => patternBindsRequire(d.id))) {
        nextShadowed = true;
      } else if (node.type === 'SwitchStatement' && (node.cases ?? []).some(c => blockBindsRequire(c.consequent))) {
        nextShadowed = true;
      } else if (node.type === 'BlockStatement' && blockBindsRequire(node.body)) {
        nextShadowed = true;
      } else if (node.type === 'Program' && blockBindsRequire(node.body)) {
        nextShadowed = true;
      }
      if (!nextShadowed && node.type === 'CallExpression'
        && node.callee?.type === 'Identifier' && node.callee.name === 'require'
        && node.arguments?.length === 1) {
        const arg = node.arguments[0];
        const spec = staticStringValue(arg);
        if (spec !== undefined) {
          const nextSpec = rewriteSpec(spec);
          if (nextSpec !== null && nextSpec !== undefined && nextSpec !== spec) {
            edits.push({ start: arg.start, end: arg.end, text: JSON.stringify(nextSpec) });
          }
        }
      }
      for (const key of Object.keys(node)) {
        if (key === 'type' || key === 'start' || key === 'end') continue;
        const val = node[key];
        if (Array.isArray(val)) { for (const item of val) visit(item, nextShadowed); }
        else if (val && typeof val === 'object' && typeof val.type === 'string') visit(val, nextShadowed);
      }
    };
    visit(program, false);
    if (!edits.length) return code;
    edits.sort((a, b) => b.start - a.start);
    let out = code;
    for (const edit of edits) {
      out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    }
    return out;
  }

  function rebaseSourceMap(rawMap, stageDir, oldRel, newRel) {
    if (!rawMap) return null;
    const text = typeof rawMap === 'string' ? rawMap : rawMap.toString();
    if (oldRel === newRel) return text;
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed.sources)) {
        const oldDir = path.dirname(path.join(stageDir, oldRel));
        const newDir = path.dirname(path.join(stageDir, newRel));
        parsed.sources = parsed.sources.map(src => {
          if (typeof src !== 'string' || !src || src.startsWith('\0') || path.isAbsolute(src) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(src)) {
            return src;
          }
          const resolved = path.resolve(oldDir, src);
          return path.relative(newDir, resolved).split(path.sep).join('/');
        });
      }
      return JSON.stringify(parsed);
    } catch {
      return text;
    }
  }

  const finalized = chunks.map(chunk => {
    const oldRel = chunk.fileName;
    const newRel = moveMap.get(oldRel) ?? oldRel;
    const absPath = path.join(stage, newRel);
    let code = chunk.code;
    const hasRolldownRuntime = chunk.moduleIds?.includes(ROLLDOWN_RUNTIME_ID) ?? false;

    let runtimeHelperSpecs = null;
    if (!hasRolldownRuntime && rolldownRuntimeExports.size && chunk.imports?.length) {
      for (const imp of chunk.imports) {
        const expProps = rolldownRuntimeExports.get(imp);
        if (expProps) {
          let spec = path.posix.relative(path.posix.dirname(oldRel), imp);
          if (!spec.startsWith('.')) spec = `./${spec}`;
          if (!runtimeHelperSpecs) runtimeHelperSpecs = new Map();
          runtimeHelperSpecs.set(spec, expProps);
        }
      }
    }

    const runtimeUsageNames = runtimeSentinel && chunk.imports?.includes(runtimeSentinel)
      ? collectRuntimeUsageFromCode(code, runtimeSentinel, { hasRolldownRuntime, runtimeHelperSpecs, filename: oldRel })
      : ['flush'];

    let relRuntime = null;
    if (runtimeSentinel && code.includes(runtimeSentinel)) {
      relRuntime = path.relative(path.dirname(absPath), runtimeFile).split(path.sep).join('/');
      if (!relRuntime.startsWith('.')) relRuntime = `./${relRuntime}`;
    }

    if (moveMap.size || relRuntime) {
      code = rewriteRequiresAst(code, oldRel, spec => {
        if (runtimeSentinel && spec === runtimeSentinel && relRuntime) return relRuntime;
        if (moveMap.size && spec.startsWith('.')) {
          const origTarget = path.posix.normalize(path.posix.join(path.posix.dirname(oldRel), spec));
          const finalTarget = moveMap.get(origTarget) ?? origTarget;
          if (oldRel === newRel && finalTarget === origTarget) return null;
          let nextSpec = path.posix.relative(path.posix.dirname(newRel), finalTarget);
          if (!nextSpec.startsWith('.')) nextSpec = `./${nextSpec}`;
          return nextSpec;
        }
        return null;
      });
    }

    return {
      rel: newRel,
      oldRel,
      absPath,
      code,
      map: rebaseSourceMap(chunk.map, stage, oldRel, newRel),
      isChunk: !chunk.isEntry,
      runtimeUsageNames,
    };
  });

  return { finalized, moveMap };
}

/** Write all finalized in-memory JS chunks (+ optional sourcemaps) to disk in one parallel pass. */
export async function writeJsOutputs(items) {
  const dirs = new Set(items.map(item => path.dirname(item.absPath)));
  await Promise.all([...dirs].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all(items.map(async item => {
    const writes = [writeFile(item.absPath, item.code)];
    if (item.map) writes.push(writeFile(item.absPath + '.map', item.map));
    await Promise.all(writes);
  }));
}

export function createRuntimeSentinel() {
  return `__sm_rt_${randomBytes(8).toString('hex')}__`;
}

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const runtimeExportCache = new Map();

async function getValidRuntimeExports(packageRoot, conditions) {
  const key = `${packageRoot}|${conditions.join(',')}`;
  if (runtimeExportCache.has(key)) return runtimeExportCache.get(key);
  let bundle;
  try {
    bundle = await rolldown({
      input: path.join(packageRoot, 'compiler/runtime-entry.ts'),
      cwd: packageRoot,
      platform: 'neutral',
      resolve: { conditionNames: conditions },
      transform: { target: 'es2020', define: { __SM_OBSERVE__: 'false' } },
    });
    const out = await bundle.generate({ format: 'esm' });
    const exportsSet = new Set(out.output[0]?.exports ?? []);
    runtimeExportCache.set(key, exportsSet);
    return exportsSet;
  } finally {
    if (bundle) await bundle.close();
  }
}

/** Bundle `vendor/solid-mini.js` using Rolldown with exact conditionNames and postBanner polyfills. */
export async function bundleRuntime({
  outfile,
  packageRoot,
  conditions,
  banner,
  minify = false,
  development = false,
  observe = false,
  exports: names,
}) {
  await mkdir(path.dirname(outfile), { recursive: true });
  let filteredNames = names;
  if (Array.isArray(names)) {
    const validExports = await getValidRuntimeExports(packageRoot, conditions);
    const keep = new Set(['flush']);
    for (const name of names) {
      if (typeof name === 'string' && VALID_IDENT_RE.test(name) && validExports.has(name)) {
        keep.add(name);
      }
    }
    filteredNames = [...keep].sort();
  }
  const virtualId = '\0solid-mini-runtime-entry.ts';
  const entryCode = `export ${filteredNames ? `{${filteredNames.join(',')}}` : '*'} from './compiler/runtime-entry.ts';`;

  let bundle;
  try {
    bundle = await rolldown({
      input: virtualId,
      cwd: packageRoot,
      platform: 'neutral',
      resolve: { conditionNames: conditions },
      transform: {
        target: 'es2020',
        define: { __SM_OBSERVE__: String(Boolean(development || observe)) },
      },
      plugins: [{
        name: 'solid-mini-runtime-entry',
        resolveId(id) { return id === virtualId ? id : null; },
        load(id) { return id === virtualId ? { code: entryCode, moduleType: 'ts' } : null; },
      }],
    });

    const out = await bundle.generate({
      format: 'cjs',
      minify: minify ? rolldownMinifyConfig(true) : (!development && !observe ? 'dce-only' : false),
      comments: minify ? false : undefined,
      esModule: false,
      externalLiveBindings: false,
      postBanner: banner + '\n',
    });

    const watchFiles = (await bundle.watchFiles)
      .filter(file => !file.startsWith('\0'))
      .map(file => path.resolve(file));

    await writeFile(outfile, out.output[0].code);
    return { file: path.resolve(outfile), inputs: watchFiles };
  } finally {
    if (bundle) await bundle.close();
  }
}

