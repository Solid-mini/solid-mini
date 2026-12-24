import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  blockedRuntimeError, blockedRuntimeModules, buildPage, buildRuntime,
  CompileError, compileModule, optionsSource, prepareEntryFiles, reachableFrom, runtimeConditions, runtimeModules,
} from './index.mjs';
import {
  bundleEntries, createBuildContext, createRuntimeSentinel, createSmartCodeSplitting, finalizeChunksInMemory, writeJsOutputs,
} from './bundler.mjs';
import {
  assertSafeConfigKeys, extractPageSwitches, isPlainObject,
  validateAssets, validateComponentNativeOptions, validateDefine, validateLoadedConfig, validatePageSwitches, validatePlugins,
} from './config.mjs';
import { optimizeEntryWxmlGroup } from './wxml-optimize.mjs';

const manifestName = '.solid-mini-build.json';
const recursiveTag = 'sm-internal-node';
const digest = value => createHash('sha256').update(value).digest('hex');
const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const toPosix = file => file.split(path.sep).join('/');
const routePattern = /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)+$/;

async function files(directory) {
  return (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(item => item.isFile()).map(item => path.relative(directory, path.join(item.parentPath, item.name)))
    .sort();
}

function resolveStageDestination(stage, rawRel, label) {
  if (typeof rawRel !== 'string' || !rawRel.trim() || rawRel.includes('\0')) {
    throw new Error(`Invalid output path in ${label}: ${String(rawRel)}`);
  }
  if (path.isAbsolute(rawRel) || /^[/\\]/.test(rawRel)) {
    throw new Error(`Output path in ${label} must be relative: ${rawRel}`);
  }
  if (rawRel.split(/[/\\]/).includes('..')) {
    throw new Error(`Output path in ${label} cannot traverse outside outdir: ${rawRel}`);
  }
  const dest = path.resolve(stage, rawRel);
  if (!inside(stage, dest) || dest === stage) {
    throw new Error(`Output path in ${label} escapes outdir: ${rawRel}`);
  }
  const relPosix = toPosix(path.relative(stage, dest));
  if (relPosix === manifestName || relPosix.startsWith(`${manifestName}/`)) {
    throw new Error(`Output path in ${label} cannot overwrite ${manifestName}`);
  }
  return { dest, relPosix };
}

async function copyAssets(assets, root, stage, inputs, ownedStageFiles = new Set()) {
  const copyOneFile = async (fileReal, relTarget, fromLabel) => {
    const { dest, relPosix } = resolveStageDestination(stage, relTarget, `assets("${fromLabel}")`);
    if (ownedStageFiles.has(relPosix)) {
      throw new Error(`Asset "${fromLabel}" cannot overwrite compiled output: ${relPosix}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(fileReal, dest);
    inputs.add(fileReal);
    ownedStageFiles.add(relPosix);
  };
  const walkAssetDir = async (dirReal, relBase, fromLabel, visited) => {
    if (visited.has(dirReal)) return;
    visited.add(dirReal);
    try {
      const dirEntries = (await readdir(dirReal, { withFileTypes: true }))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of dirEntries) {
        const entryFull = path.join(dirReal, entry.name);
        const entryReal = await realpath(entryFull);
        if (!inside(root, entryReal)) {
          throw new Error(`Asset source must stay inside project root: ${path.relative(root, entryFull)}`);
        }
        const entryStat = await stat(entryReal);
        const nextRel = path.join(relBase, entry.name);
        if (entryStat.isDirectory()) {
          await walkAssetDir(entryReal, nextRel, fromLabel, visited);
        } else if (entryStat.isFile()) {
          await copyOneFile(entryReal, nextRel, fromLabel);
        }
      }
    } finally {
      visited.delete(dirReal);
    }
  };
  for (const asset of assets) {
    const { from, to } = asset;
    if (from.includes('\0')) throw new Error(`Invalid asset source path: ${from}`);
    const resolvedFrom = path.resolve(root, from);
    let fromReal;
    try {
      fromReal = await realpath(resolvedFrom);
    } catch (error) {
      if (error && error.code === 'ENOENT') throw new Error(`Asset source not found: ${from}`);
      throw error;
    }
    if (!inside(root, fromReal) || fromReal === root) {
      throw new Error(`Asset source must stay inside project root: ${from}`);
    }
    const info = await stat(fromReal);
    if (info.isFile()) {
      await copyOneFile(fromReal, to, from);
    } else if (info.isDirectory()) {
      resolveStageDestination(stage, to, `assets("${from}")`);
      await walkAssetDir(fromReal, to, from, new Set());
    } else {
      throw new Error(`Unsupported asset type: ${from}`);
    }
  }
}

function validate(config) {
  validateLoadedConfig(config, { requirePlainObject: true });
  const define = validateDefine(config.define, 'config.define');
  const assets = validateAssets(config.assets, 'config.assets');
  const plugins = validatePlugins(config.plugins, 'config.plugins');
  const { pages = {}, components = {}, app = {} } = config;
  if (!Object.keys(pages).length) throw new Error('Declare at least one page');
  const routes = [...Object.keys(pages), ...Object.keys(components)];
  if (new Set(routes).size !== routes.length) throw new Error('Page and component routes must be distinct');
  for (const route of routes) {
    if (!routePattern.test(route) || route.startsWith('vendor/') || route.startsWith('chunks/')) {
      throw new Error(`Invalid route: ${route}`);
    }
  }
  const pageNames = Object.keys(pages);
  const known = new Set(pageNames);
  const listed = app.subPackages ?? app.subpackages;
  let published = { ...app };
  if (listed) {
    if (!Array.isArray(listed) || !listed.length) throw new Error('app.subPackages must list at least one package');
    const packed = new Set();
    const seenRoots = [];
    const subPackages = listed.map(group => {
      if (!group || typeof group !== 'object' || typeof group.root !== 'string'
        || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(group.root)) throw new Error('Invalid subpackage root');
      for (const prevRoot of seenRoots) {
        if (group.root === prevRoot || group.root.startsWith(`${prevRoot}/`) || prevRoot.startsWith(`${group.root}/`)) {
          throw new Error(`Overlapping subpackage roots: ${prevRoot} and ${group.root}`);
        }
      }
      seenRoots.push(group.root);
      if (!Array.isArray(group.pages) || !group.pages.length) throw new Error(`Subpackage ${group.root} needs pages`);
      const routes = group.pages.map(page => {
        if (typeof page !== 'string' || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(page)) {
          throw new Error(`Invalid subpackage page: ${page}`);
        }
        if (group.independent === true && (page.startsWith('vendor/') || page.startsWith('chunks/'))) {
          throw new Error(`Invalid independent subpackage page: ${group.root}/${page}`);
        }
        const route = `${group.root}/${page}`;
        if (!routePattern.test(route) || !known.has(route)) throw new Error(`Unknown subpackage page: ${route}`);
        if (packed.has(route)) throw new Error(`Duplicate subpackage page: ${route}`);
        packed.add(route);
        return page;
      });
      return { ...group, root: group.root, pages: routes };
    });
    const main = app.pages ?? pageNames.filter(route => !packed.has(route));
    if (!Array.isArray(main) || new Set(main).size !== main.length
      || main.some(route => typeof route !== 'string' || !known.has(route) || packed.has(route))
      || main.length + packed.size !== pageNames.length) {
      throw new Error('app.pages and subPackages must list every declared page once');
    }
    published = { ...app, pages: main, subPackages };
    delete published.subpackages;
  } else {
    const order = app.pages ?? pageNames;
    if (!Array.isArray(order) || new Set(order).size !== order.length || order.length !== pageNames.length
      || order.some(route => !known.has(route))) throw new Error('app.pages must list every declared page once');
    published = { ...app, pages: order };
  }
  for (const [route, entry] of Object.entries(pages)) {
    validatePageSwitches(entry, `pages[${JSON.stringify(route)}]`);
  }
  const indepSubRoots = (published.subPackages ?? [])
    .filter(group => group.independent === true)
    .map(group => group.root);
  for (const [route, entry] of Object.entries(components)) {
    for (const subRoot of indepSubRoots) {
      if (route.startsWith(`${subRoot}/vendor/`) || route.startsWith(`${subRoot}/chunks/`)) {
        throw new Error(`Invalid independent subpackage component: ${route}`);
      }
    }
    validateComponentNativeOptions(entry, `components[${JSON.stringify(route)}]`);
  }
  // Normalize app-level usingComponents relative to app root ('') so relative './components/...' works everywhere.
  let normalizedAppUsing;
  if (app.usingComponents !== undefined) {
    if (!isPlainObject(app.usingComponents)) throw new TypeError('app.usingComponents must be a plain object');
    normalizedAppUsing = {};
    for (const [tag, target] of Object.entries(app.usingComponents)) {
      if (typeof target !== 'string' || (!target.startsWith('/') && !target.startsWith('.'))) {
        throw new Error(`Only project-local usingComponents are supported: app/${tag}`);
      }
      const resolved = target.startsWith('/') ? path.posix.normalize(target.slice(1)) : path.posix.normalize(target);
      if (resolved.startsWith('..') || !Object.hasOwn(components, resolved)) {
        throw new Error(`Unknown native component: app -> ${target}`);
      }
      normalizedAppUsing[tag] = `/${resolved}`;
    }
    published = { ...published, usingComponents: normalizedAppUsing };
  }
  for (const [route, entry] of Object.entries({ ...pages, ...components })) {
    if (!entry || typeof entry.entry !== 'string') throw new Error(`Missing entry: ${route}`);
    const indepRoot = indepSubRoots.find(sr => route.startsWith(`${sr}/`));
    const localUsing = entry.config?.usingComponents;
    const placeholders = entry.config?.componentPlaceholder ?? {};
    const declarations = indepRoot ? { ...localUsing } : { ...normalizedAppUsing, ...localUsing };
    for (const [tag, target] of Object.entries(declarations)) {
      if (typeof target !== 'string' || (!target.startsWith('/') && !target.startsWith('.'))) {
        throw new Error(`Only project-local usingComponents are supported: ${route}/${tag}`);
      }
      const resolved = target.startsWith('/')
        ? path.posix.normalize(target.slice(1))
        : path.posix.normalize(path.posix.join(path.posix.dirname(route), target));
      if (!Object.hasOwn(components, resolved)) throw new Error(`Unknown native component: ${route} -> ${target}`);
      if (indepRoot && !resolved.startsWith(`${indepRoot}/`) && !Object.hasOwn(placeholders, tag)) {
        throw new Error(`Independent subpackage ${indepRoot} cannot reference component outside its package without componentPlaceholder: ${route} -> ${target}`);
      }
    }
  }
  return { pages, components, app: published, define, assets, plugins };
}

async function preparePageMeta(route, value, root, appUsingComponents, context) {
  const entry = await context.canonicalPath(path.resolve(root, value.entry));
  if (path.extname(entry) !== '.tsx') throw new Error('The page entry must be a .tsx file');
  const mergedUsing = { ...appUsingComponents, ...value.config?.usingComponents };
  const mergedConfig = { ...value.config, ...(Object.keys(mergedUsing).length ? { usingComponents: mergedUsing } : {}) };
  validatePageSwitches({ ...value, config: mergedConfig }, 'page');
  assertSafeConfigKeys(mergedConfig, 'page.config');
  const { flags: pageFlags, jsonConfig } = extractPageSwitches(value, mergedConfig);
  const pageOptions = Object.keys(pageFlags).length ? optionsSource(pageFlags) : '';
  const nativeComponents = jsonConfig.usingComponents ?? {};
  if (Object.hasOwn(nativeComponents, recursiveTag)) throw new TypeError(`${recursiveTag} is reserved for generated code`);
  for (const [tag, target] of Object.entries(nativeComponents)) {
    if (!/^[a-z][a-z0-9]*-[a-z0-9-]+$/.test(tag) || typeof target !== 'string' || !target) {
      throw new TypeError(`Invalid usingComponents entry: ${tag}`);
    }
  }
  const styleSource = value.style ? path.resolve(root, value.style) : undefined;
  return {
    route, kind: 'page', value, entry, pageOptions, componentOptions: '{}',
    properties: {}, nativeProperties: [], jsonConfig, nativeComponents, mergedConfig, styleSource,
  };
}

async function prepareComponentMeta(route, value, root, appUsingComponents, context) {
  const entry = await context.canonicalPath(path.resolve(root, value.entry));
  if (path.extname(entry) !== '.tsx') throw new Error('The page entry must be a .tsx file');
  const properties = value.properties ?? {};
  const options = value.options ?? {};
  const { behaviors, externalClasses, relations } = value;
  const mergedUsing = { ...appUsingComponents, ...value.config?.usingComponents };
  const mergedConfig = { ...value.config, ...(Object.keys(mergedUsing).length ? { usingComponents: mergedUsing } : {}) };
  validatePageSwitches({ ...value, config: mergedConfig }, 'component');
  assertSafeConfigKeys(mergedConfig, 'component.config');
  assertSafeConfigKeys(properties, 'component.properties');
  assertSafeConfigKeys(options, 'component.options');
  validateComponentNativeOptions({ behaviors, externalClasses, relations }, 'component');
  const { jsonConfig } = extractPageSwitches(value, mergedConfig);
  const componentOptions = optionsSource({
    properties,
    options,
    ...(behaviors !== undefined ? { behaviors } : {}),
    ...(externalClasses !== undefined ? { externalClasses } : {}),
    ...(relations !== undefined ? { relations } : {}),
  });
  const nativeComponents = jsonConfig.usingComponents ?? {};
  if (Object.hasOwn(nativeComponents, recursiveTag)) throw new TypeError(`${recursiveTag} is reserved for generated code`);
  for (const [tag, target] of Object.entries(nativeComponents)) {
    if (!/^[a-z][a-z0-9]*-[a-z0-9-]+$/.test(tag) || typeof target !== 'string' || !target) {
      throw new TypeError(`Invalid usingComponents entry: ${tag}`);
    }
  }
  const styleSource = value.style ? path.resolve(root, value.style) : undefined;
  return {
    route, kind: 'component', value, entry, pageOptions: '', componentOptions,
    properties, nativeProperties: Object.keys(properties), jsonConfig, nativeComponents, mergedConfig, styleSource,
  };
}

function mergeUsageLists(lists) {
  const combined = new Set(['flush']);
  for (const list of lists) {
    if (!list) return undefined;
    for (const name of list) combined.add(name);
  }
  return [...combined].sort();
}

/**
 * Compile a group of pages and native components (and optional appEntry) in a single-pass native CJS Rolldown build
 * completely in memory. Shared business modules are extracted under chunkPrefix so pages, components, and aliased
 * routes share one module instance; chunks exclusive to a single normal subpackage relocate into `<subRoot>/chunks/`.
 */
async function buildPageGroup({
  groupEntries, appEntry, root, stage, outdir, runtime, chunkPrefix,
  normalSubRoots = [], reservedRoutes = new Set(),
  minify, sourcemap, development, observe, define, inputs, entries, context,
}) {
  const jsItems = [];
  const chunks = [];
  const entrySpecs = [];

  if (groupEntries.length || appEntry) {
    const conditions = runtimeConditions({ development, observe });
    const runtimeSentinel = createRuntimeSentinel();
    const seenRealPaths = new Set();
    const virtualEntries = new Map();
    const componentScopes = new Map();
    const entryMetaByKey = new Map();
    const entryPoints = {};
    const entryKeys = new Map();

    for (const item of groupEntries) {
      let key;
      if (seenRealPaths.has(item.entry)) {
        key = `\0sm-entry:${item.route}.tsx`;
        virtualEntries.set(key, item.entry);
      } else {
        seenRealPaths.add(item.entry);
        key = item.entry;
      }
      entryPoints[item.route] = key;
      entryMetaByKey.set(key, item);
      entryKeys.set(item.route, key);
      if (item.kind === 'component') {
        componentScopes.set(key, { route: item.route, meta: item });
      }
    }
    if (appEntry) entryPoints.app = appEntry;

    const unionNativeComponents = Object.assign({}, ...groupEntries.map(item => item.nativeComponents));
    const unionNativeKey = JSON.stringify(unionNativeComponents);
    const entryRouteById = new Map(Object.entries(entryPoints).map(([route, id]) => [id, route]));
    const codeSplitting = entryRouteById.size >= 2
      ? createSmartCodeSplitting(entryRouteById, normalSubRoots)
      : false;

    const bundled = await bundleEntries({
      input: entryPoints,
      dir: stage,
      entryFileNames: '[name].js',
      chunkFileNames: `${chunkPrefix}[name]-[hash].js`,
      runtimeId: runtimeSentinel,
      compileModule,
      CompileError,
      blockedRuntimeModules,
      blockedRuntimeError,
      runtimeModules,
      conditions,
      minify,
      sourcemap,
      codeSplitting,
      define,
      virtualEntries: virtualEntries.size || componentScopes.size ? virtualEntries : null,
      componentScopes: componentScopes.size ? componentScopes : null,
      context,
      compileOptionsFor(entryKey, realPath) {
        const meta = entryMetaByKey.get(entryKey);
        const compScopeMeta = !meta ? componentScopes.get(entryKey)?.meta : undefined;
        const filename = path.relative(root, realPath).split(path.sep).join('/');
        const isCompEntry = meta?.kind === 'component';
        const inCompContext = isCompEntry || Boolean(compScopeMeta);
        const nativeComponents = meta ? meta.nativeComponents : (compScopeMeta ? compScopeMeta.nativeComponents : unionNativeComponents);
        const pageOptions = meta?.kind === 'page' ? meta.pageOptions : '';
        const componentOptions = isCompEntry ? meta.componentOptions : '{}';
        const nativeProperties = isCompEntry ? meta.nativeProperties : (compScopeMeta ? compScopeMeta.nativeProperties : []);
        const cacheKey = meta
          ? undefined
          : compScopeMeta
            ? `${realPath}|compHelper=1|diag=${development || observe}|map=${sourcemap}|np=${nativeProperties.join(',')}|nc=${JSON.stringify(nativeComponents)}`
            : `${realPath}|page=0|diag=${development || observe}|map=${sourcemap}|nc=${unionNativeKey}`;
        return {
          cacheKey,
          compileOpts: {
            filename,
            sourcePath: realPath,
            page: meta?.kind === 'page',
            component: isCompEntry,
            allowSlots: inCompContext,
            nativeContext: inCompContext,
            nativeComponents,
            componentOptions,
            pageOptions,
            nativeProperties,
            diagnostics: development || observe,
            sourcemap,
          },
        };
      },
    });

    const { finalized } = finalizeChunksInMemory({
      chunks: bundled.chunks,
      stage,
      chunkPrefix,
      normalSubRoots,
      reservedRoutes,
      runtimeSentinel,
      runtimeFile: runtime.file,
    });

    for (const item of finalized) {
      jsItems.push(item);
      if (item.isChunk) chunks.push(item.rel);
    }

    const { inputGraph, specifierMap, rendererImporters, modules } = bundled;
    const outRuntimePath = path.join(outdir, path.relative(stage, runtime.file));

    await Promise.all(groupEntries.map(async item => {
      const entryKey = entryKeys.get(item.route);
      const reachable = reachableFrom(entryKey, inputGraph);
      const pageModules = new Map();
      for (const file of reachable) {
        const compiled = modules.get(file);
        if (compiled) pageModules.set(file, compiled);
      }
      const nonTsxUsesRenderer = [...reachable].some(file =>
        !pageModules.has(file)
        && (rendererImporters.has(file) || [...(inputGraph.get(file) ?? [])].some(dep => pageModules.has(dep))));
      const spec = await prepareEntryFiles({
        entry: entryKey,
        outdir: path.join(stage, path.posix.dirname(item.route)),
        name: path.posix.basename(item.route),
        route: item.route,
        kind: item.kind,
        properties: item.properties,
        jsonConfig: item.jsonConfig,
        nativeComponents: item.nativeComponents,
        modules: pageModules,
        specifierMap,
        nonTsxUsesRenderer,
        minify,
      });
      entrySpecs.push(spec);
      if (item.styleSource) await cp(item.styleSource, path.join(stage, item.route + '.wxss'));
      const pageInputs = [...new Set([
        ...[...reachable].map(file => virtualEntries.get(file) ?? file),
        ...[...pageModules.values()].flatMap(module => module.typeInputs),
      ])];
      for (const file of pageInputs) inputs.add(file);
      if (item.styleSource) inputs.add(item.styleSource);
      entries[item.route] = {
        javascript: path.join(outdir, item.route + '.js'),
        wxml: path.join(outdir, item.route + '.wxml'),
        runtime: outRuntimePath,
        modules: [...pageModules.keys()].map(file => virtualEntries.get(file) ?? file),
        inputs: pageInputs,
        runtimeInputs: [],
      };
    }));

    if (appEntry) {
      for (const file of reachableFrom(appEntry, inputGraph)) inputs.add(file);
    }
  }

  return { jsItems, chunks, entrySpecs };
}

async function runTextHooks(transformers, hookName, code, ctx) {
  let current = code;
  for (const plugin of transformers) {
    const next = await plugin[hookName](current, ctx);
    if (next !== undefined && next !== null) {
      if (typeof next !== 'string') {
        throw new TypeError(`Plugin "${plugin.name ?? 'anonymous'}" ${hookName}() must return a string`);
      }
      current = next;
    }
  }
  return current;
}

/** Compile in isolation; compilation errors leave the last successful output intact. */
export async function buildApp(config) {
  const context = createBuildContext();
  const root = await realpath(path.resolve(config.root ?? '.'));
  const outdir = await context.canonicalPath(path.resolve(root, config.outdir ?? 'miniprogram'));
  if (inside(outdir, root)) throw new Error('Output cannot contain the source root');
  const { pages, components, app, define, assets, plugins } = validate(config);
  await mkdir(path.dirname(outdir), { recursive: true });
  const stage = await mkdtemp(path.join(path.dirname(outdir), '.solid-mini-build-'));
  const inputs = new Set();
  const minify = config.minify ?? false, sourcemap = config.sourcemap ?? !minify;
  const development = config.development ?? false, observe = config.observe ?? false;
  try {
    // Per-build opaque token so stateful plugins (like tailwind()) stay isolated across concurrent buildApp() calls.
    const buildToken = {};

    // Run plugin buildStart hooks before bundling so generated files & watchFiles are collected early.
    const pluginEmittedFiles = [];
    const buildStartCtx = { root, outdir, minify, development, build: buildToken };
    for (const plugin of plugins) {
      if (typeof plugin.buildStart !== 'function') continue;
      const result = await plugin.buildStart(buildStartCtx);
      if (result == null) continue;
      if (!isPlainObject(result)) {
        throw new TypeError(`Plugin "${plugin.name ?? 'anonymous'}" buildStart() must return void or a plain object`);
      }
      if (result.watchFiles !== undefined) {
        if (!Array.isArray(result.watchFiles) || result.watchFiles.some(item => typeof item !== 'string')) {
          throw new TypeError(`Plugin "${plugin.name ?? 'anonymous'}" watchFiles must be an array of strings`);
        }
        for (const wf of result.watchFiles) inputs.add(path.resolve(root, wf));
      }
      if (result.emitFiles !== undefined) {
        if (!isPlainObject(result.emitFiles)) {
          throw new TypeError(`Plugin "${plugin.name ?? 'anonymous'}" emitFiles must be a plain object`);
        }
        assertSafeConfigKeys(result.emitFiles, `plugin(${plugin.name ?? 'anonymous'}).emitFiles`);
        for (const [relFile, content] of Object.entries(result.emitFiles)) {
          if (typeof content !== 'string' && !(content instanceof Uint8Array)) {
            throw new TypeError(`Plugin "${plugin.name ?? 'anonymous'}" emitFiles[${JSON.stringify(relFile)}] must be a string or Uint8Array`);
          }
          const { dest, relPosix } = resolveStageDestination(stage, relFile, `plugin(${plugin.name ?? 'anonymous'}).emitFiles`);
          pluginEmittedFiles.push({ dest, relPosix, pluginName: plugin.name ?? 'anonymous', content });
        }
      }
    }

    const runtime = { file: path.join(stage, 'vendor/solid-mini.js'), inputs: [] };
    const independentRoots = (app.subPackages ?? [])
      .filter(group => group.independent === true)
      .map(group => group.root);
    const normalSubRoots = (app.subPackages ?? [])
      .filter(group => group.independent !== true)
      .map(group => group.root);
    const reservedRoutes = new Set([...Object.keys(pages), ...Object.keys(components)]);
    const independentRootOf = route => independentRoots.find(subRoot => route.startsWith(`${subRoot}/`));

    const mainEntriesList = [];
    const independentEntriesBySub = new Map(independentRoots.map(subRoot => [subRoot, []]));
    for (const [route, value] of Object.entries(pages)) {
      const subRoot = independentRootOf(route);
      const meta = await preparePageMeta(route, value, root, subRoot ? undefined : app.usingComponents, context);
      if (subRoot) independentEntriesBySub.get(subRoot).push(meta);
      else mainEntriesList.push(meta);
    }
    for (const [route, value] of Object.entries(components)) {
      const subRoot = independentRootOf(route);
      const meta = await prepareComponentMeta(route, value, root, subRoot ? undefined : app.usingComponents, context);
      if (subRoot) independentEntriesBySub.get(subRoot).push(meta);
      else mainEntriesList.push(meta);
    }

    const independentRuntimes = new Map(independentRoots.map(subRoot => [
      subRoot, { file: path.join(stage, subRoot, 'vendor/solid-mini.js'), inputs: [] },
    ]));
    const independentJsItems = new Map(independentRoots.map(subRoot => [subRoot, []]));
    const independentEntries = new Map(independentRoots.map(subRoot => [subRoot, []]));
    const independentSpecs = new Map(independentRoots.map(subRoot => [subRoot, []]));

    const entries = {};
    const mainJsItems = [];
    const mainSpecs = [];
    const emittedChunks = [];
    const appEntry = config.appEntry ? await context.canonicalPath(path.resolve(root, config.appEntry)) : undefined;

    // Build main + normal subpackage pages & native components (plus appEntry) in one shared Rolldown splitting group.
    const mainGroup = await buildPageGroup({
      groupEntries: mainEntriesList,
      appEntry,
      root,
      stage,
      outdir,
      runtime,
      chunkPrefix: 'chunks/',
      normalSubRoots,
      reservedRoutes,
      minify,
      sourcemap,
      development,
      observe,
      define,
      inputs,
      entries,
      context,
    });
    mainJsItems.push(...mainGroup.jsItems);
    mainSpecs.push(...mainGroup.entrySpecs);
    emittedChunks.push(...mainGroup.chunks);
    if (!appEntry) await writeFile(path.join(stage, 'app.js'), 'App({});\n');

    // Build each independent subpackage (pages + its components) in isolation.
    for (const [subRoot, subEntries] of independentEntriesBySub) {
      const subRuntime = independentRuntimes.get(subRoot);
      const subGroup = await buildPageGroup({
        groupEntries: subEntries,
        appEntry: undefined,
        root,
        stage,
        outdir,
        runtime: subRuntime,
        chunkPrefix: `${subRoot}/chunks/`,
        normalSubRoots: [],
        reservedRoutes,
        minify,
        sourcemap,
        development,
        observe,
        define,
        inputs,
        entries,
        context,
      });
      independentJsItems.get(subRoot).push(...subGroup.jsItems);
      independentSpecs.get(subRoot).push(...subGroup.entrySpecs);
      emittedChunks.push(...subGroup.chunks);
      for (const item of subEntries) independentEntries.get(subRoot).push(item.route);
    }

    // Optimize WXML per splitting group: dedup, short production IDs, in-memory JS template ID rewrite, shared <import>s.
    const mainWxmlOpt = await optimizeEntryWxmlGroup({
      entries: mainSpecs,
      jsItems: mainJsItems,
      stage,
      chunkPrefix: 'chunks/',
      normalSubRoots,
      reservedRoutes,
      minify,
      development: development || observe,
    });
    emittedChunks.push(...mainWxmlOpt.emittedWxmlChunks);
    for (const subRoot of independentRoots) {
      const subWxmlOpt = await optimizeEntryWxmlGroup({
        entries: independentSpecs.get(subRoot),
        jsItems: independentJsItems.get(subRoot),
        stage,
        chunkPrefix: `${subRoot}/chunks/`,
        normalSubRoots: [],
        reservedRoutes,
        minify,
        development: development || observe,
      });
      emittedChunks.push(...subWxmlOpt.emittedWxmlChunks);
    }

    // Run plugin transformJs hooks in memory on all JS items before writing once to disk (zero extra read/write pass).
    const jsTransformers = plugins.filter(plugin => typeof plugin.transformJs === 'function');
    const wxmlTransformers = plugins.filter(plugin => typeof plugin.transformWxml === 'function');
    const styleTransformers = plugins.filter(plugin => typeof plugin.transformStyle === 'function');
    const allJsItems = [...mainJsItems, ...[...independentJsItems.values()].flat()];
    const transformedJsRels = new Set();
    if (jsTransformers.length) {
      await Promise.all(allJsItems.map(async item => {
        const relPosix = toPosix(item.rel);
        transformedJsRels.add(relPosix);
        item.code = await runTextHooks(jsTransformers, 'transformJs', item.code, {
          file: relPosix, isRuntime: false, minify, root, build: buildToken,
        });
      }));
    }

    // Single parallel disk write of all finalized JS chunks & sourcemaps.
    await writeJsOutputs(allJsItems);

    // Build each runtime bundle with the exact union of used runtime exports (collected in memory, no re-read).
    const runtimeRels = new Set(['vendor/solid-mini.js']);
    const mainUsage = mergeUsageLists(mainJsItems.map(item => item.runtimeUsageNames));
    const builtMainRuntime = await buildRuntime({
      outfile: runtime.file, minify, development, observe, exports: mainUsage,
    });
    runtime.inputs = builtMainRuntime.inputs;
    for (const [route, item] of Object.entries(entries)) {
      if (!independentRootOf(route)) item.runtimeInputs = runtime.inputs;
    }
    for (const subRoot of independentRoots) {
      runtimeRels.add(`${subRoot}/vendor/solid-mini.js`);
      const subRuntime = independentRuntimes.get(subRoot);
      const subUsage = mergeUsageLists(independentJsItems.get(subRoot).map(item => item.runtimeUsageNames));
      const builtSub = await buildRuntime({
        outfile: subRuntime.file, minify, development, observe, exports: subUsage,
      });
      subRuntime.inputs = builtSub.inputs;
      for (const route of independentEntries.get(subRoot)) entries[route].runtimeInputs = subRuntime.inputs;
    }

    await writeFile(path.join(stage, 'app.json'), minify ? JSON.stringify(app) : JSON.stringify(app, null, 2) + '\n');
    if (config.style) {
      const source = path.resolve(root, config.style); inputs.add(source);
      await cp(source, path.join(stage, 'app.wxss'));
    }

    // Track compiler-owned stage files so plugin emitFiles and assets cannot silently clobber compiled outputs.
    const ownedStageFiles = new Set((await files(stage)).map(toPosix));

    // Write files emitted by plugin buildStart hooks into stage.
    if (pluginEmittedFiles.length) {
      for (const { relPosix, pluginName } of pluginEmittedFiles) {
        if (relPosix === 'app.wxss' && config.style) {
          throw new Error(`Plugin "${pluginName}" cannot emit "app.wxss" when config.style is also set`);
        }
        if (ownedStageFiles.has(relPosix)) {
          throw new Error(`Plugin "${pluginName}" emitFiles cannot overwrite compiled output: ${relPosix}`);
        }
        ownedStageFiles.add(relPosix);
      }
      await Promise.all(pluginEmittedFiles.map(async ({ dest, content }) => {
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, content);
      }));
    }

    // Run plugin transform hooks on remaining stage files (.js not yet transformed, .wxml, .wxss) before hashing.
    if (jsTransformers.length || wxmlTransformers.length || styleTransformers.length) {
      const stageFiles = await files(stage);
      const transformJobs = [];
      for (const rel of stageFiles) {
        const relPosix = toPosix(rel);
        const abs = path.join(stage, rel);
        if (wxmlTransformers.length && relPosix.endsWith('.wxml')) {
          transformJobs.push((async () => {
            const original = await readFile(abs, 'utf8');
            const updated = await runTextHooks(wxmlTransformers, 'transformWxml', original, {
              file: relPosix, minify, root, build: buildToken,
            });
            if (updated !== original) await writeFile(abs, updated);
          })());
        } else if (jsTransformers.length && relPosix.endsWith('.js') && !transformedJsRels.has(relPosix)) {
          transformJobs.push((async () => {
            const original = await readFile(abs, 'utf8');
            const updated = await runTextHooks(jsTransformers, 'transformJs', original, {
              file: relPosix, isRuntime: runtimeRels.has(relPosix), minify, root, build: buildToken,
            });
            if (updated !== original) await writeFile(abs, updated);
          })());
        } else if (styleTransformers.length && relPosix.endsWith('.wxss')) {
          transformJobs.push((async () => {
            const original = await readFile(abs, 'utf8');
            const updated = await runTextHooks(styleTransformers, 'transformStyle', original, {
              file: relPosix, minify, root, build: buildToken,
            });
            if (updated !== original) await writeFile(abs, updated);
          })());
        }
      }
      if (transformJobs.length) await Promise.all(transformJobs);
    }

    // Copy static assets into stage before manifest hashing so they are tracked & pruned cleanly.
    if (assets.length) {
      await copyAssets(assets, root, stage, inputs, ownedStageFiles);
    }

    const hashes = Object.fromEntries(await Promise.all((await files(stage)).map(async file =>
      [file, digest(await readFile(path.join(stage, file)))])));
    let prior = {};
    try { prior = JSON.parse(await readFile(path.join(outdir, manifestName), 'utf8')).files; }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!isPlainObject(prior)) throw new Error('Invalid build manifest');
    assertSafeConfigKeys(prior, 'build manifest');

    // Verify ownership across all prior & target paths, supporting safe file<->directory transitions.
    const priorKeys = Object.keys(prior);
    const hasPriorUnder = relDir => {
      const prefix = `${relDir}${path.sep}`;
      return priorKeys.some(k => k.startsWith(prefix));
    };
    const checkOwnedSubtree = async (dirPath, relDir) => {
      if (!hasPriorUnder(relDir)) throw new Error(`Output was modified outside the builder: ${relDir}`);
      const entriesInDir = await readdir(dirPath, { withFileTypes: true });
      for (const entry of entriesInDir) {
        const childAbs = path.join(dirPath, entry.name);
        const childRel = path.join(relDir, entry.name);
        if (entry.isSymbolicLink()) {
          throw new Error(`Output was modified outside the builder: ${childRel}`);
        }
        if (entry.isDirectory()) {
          await checkOwnedSubtree(childAbs, childRel);
        } else {
          if (!Object.hasOwn(prior, childRel)) throw new Error(`Output was modified outside the builder: ${childRel}`);
          const existing = digest(await readFile(childAbs));
          if (existing !== prior[childRel]) throw new Error(`Output was modified outside the builder: ${childRel}`);
        }
      }
    };

    for (const file of new Set([...Object.keys(prior), ...Object.keys(hashes)])) {
      const destination = path.resolve(outdir, file);
      if (!inside(outdir, destination) || destination === outdir) throw new Error('Invalid manifest path');
      let info;
      try {
        info = await lstat(destination);
      } catch (error) {
        if (error && error.code === 'ENOENT') continue;
        if (error && error.code === 'ENOTDIR') {
          // An ancestor is a file on disk (file -> directory transition). Allow only if that ancestor is an unmodified prior file slated for removal.
          let cur = path.dirname(destination);
          let verifiedAncestor = false;
          while (cur !== outdir && inside(outdir, cur)) {
            try {
              const ancInfo = await lstat(cur);
              if (ancInfo.isSymbolicLink()) {
                const ancRel = path.relative(outdir, cur);
                throw new Error(`Output was modified outside the builder: ${ancRel}`);
              }
              if (!ancInfo.isDirectory()) {
                const ancRel = path.relative(outdir, cur);
                if (!Object.hasOwn(prior, ancRel) || Object.hasOwn(hashes, ancRel)) {
                  throw new Error(`Output was modified outside the builder: ${ancRel}`);
                }
                const existing = digest(await readFile(cur));
                if (existing !== prior[ancRel]) throw new Error(`Output was modified outside the builder: ${ancRel}`);
                verifiedAncestor = true;
                break;
              }
            } catch (ancErr) {
              if (!ancErr || (ancErr.code !== 'ENOENT' && ancErr.code !== 'ENOTDIR')) throw ancErr;
            }
            cur = path.dirname(cur);
          }
          if (!verifiedAncestor) throw error;
          continue;
        }
        throw error;
      }
      if (info.isSymbolicLink()) {
        throw new Error(`Output was modified outside the builder: ${file}`);
      }
      if (info.isDirectory()) {
        // Directory -> file transition: allow only if every file inside is an unmodified prior file being replaced.
        await checkOwnedSubtree(destination, file);
        continue;
      }
      const existing = digest(await readFile(destination));
      if (!Object.hasOwn(prior, file) || existing !== prior[file]) {
        throw new Error(`Output was modified outside the builder: ${file}`);
      }
    }

    await mkdir(outdir, { recursive: true });
    // Commit phase: delete obsolete prior files and prune empty directories FIRST so file<->directory transitions succeed cleanly.
    const removedFiles = Object.keys(prior).filter(file => !Object.hasOwn(hashes, file));
    const committed = { ...prior };
    const pruneEmptyAncestors = async startDir => {
      let cur = startDir;
      while (cur !== outdir && inside(outdir, cur)) {
        try {
          await rmdir(cur);
        } catch (error) {
          if (error && (error.code === 'ENOTEMPTY' || error.code === 'ENOENT' || error.code === 'ENOTDIR')) break;
          break;
        }
        cur = path.dirname(cur);
      }
    };
    const writeManifestAtomic = async manifestFiles => {
      const tmpManifest = path.join(outdir, `${manifestName}.tmp-${process.pid}-${Date.now()}`);
      await writeFile(tmpManifest, JSON.stringify({ files: manifestFiles }, null, 2) + '\n');
      await rename(tmpManifest, path.join(outdir, manifestName));
    };

    try {
      await Promise.all(removedFiles.map(async file => {
        await rm(path.join(outdir, file), { force: true });
        delete committed[file];
      }));
      // Remove now-empty directories left behind by removed files (and before writing new files at those paths).
      const candidateDirs = [...new Set(removedFiles.map(file => path.dirname(path.join(outdir, file))))]
        .sort((a, b) => b.length - a.length);
      for (const dir of candidateDirs) {
        await pruneEmptyAncestors(dir);
      }
      // Also remove empty target directories in case a directory is transitioning into a file.
      for (const file of Object.keys(hashes)) {
        const dest = path.join(outdir, file);
        try {
          const st = await lstat(dest);
          if (st.isDirectory()) await rm(dest, { recursive: true, force: true });
        } catch (error) {
          if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
        }
      }
      let copySeq = 0;
      await Promise.all(Object.keys(hashes).map(async file => {
        const dest = path.join(outdir, file);
        const dir = path.dirname(dest);
        await mkdir(dir, { recursive: true });
        const tmpDest = path.join(dir, `.${path.basename(dest)}.tmp-${process.pid}-${Date.now()}-${copySeq++}`);
        try {
          await cp(path.join(stage, file), tmpDest);
          await rename(tmpDest, dest);
        } catch (error) {
          await rm(tmpDest, { force: true }).catch(() => {});
          throw error;
        }
        committed[file] = hashes[file];
      }));
      await writeManifestAtomic(hashes);
    } catch (commitError) {
      // Best-effort sync of manifest with whatever was already mutated on disk so subsequent builds are not wedged.
      try { await writeManifestAtomic(committed); } catch {}
      throw commitError;
    }

    return {
      outdir, entries, runtime: path.join(outdir, 'vendor/solid-mini.js'),
      chunks: emittedChunks.sort().map(file => path.join(outdir, file)),
      runtimeInputs: runtime.inputs, inputs: [...inputs].sort(), files: hashes,
    };
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** Poll file metadata fingerprints (path, mtime, size) so rename/save, CSS, assets, and plugin watchFiles are observed. */
export async function watchApp(configuration, { interval = 250, watchFiles = [], onBuild = () => {}, onError = console.error } = {}) {
  if (!Number.isFinite(interval) || interval < 25) throw new Error('Watch interval must be at least 25ms');
  const resolve = typeof configuration === 'function' ? configuration : () => configuration;
  const staticWatchFiles = (Array.isArray(watchFiles) ? watchFiles : [])
    .filter(item => typeof item === 'string' && item.trim())
    .map(item => path.resolve(item));
  let current = await resolve(), closed = false, running, dirty = false, previous, lastExtraInputs = [];
  const root = await realpath(path.resolve(current.root ?? '.'));
  const canon = async filename => {
    const resolved = path.resolve(filename);
    try { return await realpath(resolved); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return path.join(await canon(path.dirname(resolved)), path.basename(resolved));
    }
  };
  async function hashFileInto(hash, filename, outdir, seen) {
    if (inside(outdir, filename) || seen.has(filename)) return;
    seen.add(filename);
    try {
      const info = await stat(filename);
      hash.update(path.relative(root, filename));
      hash.update(String(info.mtimeMs));
      hash.update(String(info.size));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        hash.update(path.relative(root, filename));
        hash.update('MISSING');
      } else {
        throw error;
      }
    }
  }
  async function treeFingerprint() {
    const outdir = await canon(path.resolve(root, current.outdir ?? 'miniprogram'));
    const hash = createHash('sha256');
    const seen = new Set();
    async function scan(directory, allExtensions = false) {
      let dirEntries;
      try {
        dirEntries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error && error.code === 'ENOENT') return;
        throw error;
      }
      for (const item of dirEntries.sort((a, b) => a.name.localeCompare(b.name))) {
        const filename = path.join(directory, item.name);
        if (inside(outdir, filename) || ['node_modules', '.git', '.agents'].includes(item.name)
          || item.name.startsWith('.solid-mini-build-')) continue;
        if (item.isDirectory()) await scan(filename, allExtensions);
        else if (item.isFile() && (allExtensions || /\.(tsx?|[mc]?js|json|wxss|css)$/.test(item.name))) {
          await hashFileInto(hash, filename, outdir, seen);
        }
      }
    }
    await scan(root, false);
    for (const wf of staticWatchFiles) {
      await hashFileInto(hash, wf, outdir, seen);
    }
    if (Array.isArray(current.assets)) {
      for (const entry of current.assets) {
        const rawFrom = typeof entry === 'string' ? entry : entry?.from;
        if (typeof rawFrom !== 'string' || !rawFrom.trim()) continue;
        const assetPath = path.resolve(root, rawFrom);
        try {
          const info = await stat(assetPath);
          if (info.isDirectory()) await scan(assetPath, true);
          else if (info.isFile()) await hashFileInto(hash, assetPath, outdir, seen);
        } catch (error) {
          if (error && error.code === 'ENOENT') hash.update(`asset:${rawFrom}:MISSING`);
        }
      }
    }
    return { digest: hash.digest('hex'), seen, outdir };
  }
  async function extraFingerprint(extraFiles, outdir) {
    const hash = createHash('sha256');
    const seen = new Set();
    for (const file of extraFiles) {
      await hashFileInto(hash, file, outdir, seen);
    }
    return hash.digest('hex');
  }
  async function tick(force = false) {
    if (closed) return;
    if (running) { dirty = true; return; }
    running = (async () => {
      try {
        const tree = await treeFingerprint();
        const extra = await extraFingerprint(lastExtraInputs, tree.outdir);
        const signature = `${tree.digest}:${extra}`;
        if (!force && signature === previous) return;
        previous = signature;
        const next = await resolve();
        if (await realpath(path.resolve(next.root ?? '.')) !== root || await canon(path.resolve(root, next.outdir ?? 'miniprogram'))
          !== await canon(path.resolve(root, current.outdir ?? 'miniprogram'))) throw new Error('Restart watch to change root/outdir');
        current = next;
        const preExtraMap = new Map();
        for (const f of lastExtraInputs) {
          try { const st = await stat(f); preExtraMap.set(f, `${st.mtimeMs}:${st.size}`); }
          catch { preExtraMap.set(f, 'MISSING'); }
        }
        const buildStartedAt = Date.now();
        const built = await buildApp(current);
        const nextExtraInputs = (built.inputs ?? []).filter(file => !tree.seen.has(file) && !inside(tree.outdir, file));
        // Detect if any extra input (known or newly discovered) changed while buildApp was running so we do not swallow mid-build saves.
        let extraChangedDuringBuild = false;
        for (const f of nextExtraInputs) {
          let after = 'MISSING';
          let mtimeMs = -1;
          try { const st = await stat(f); mtimeMs = st.mtimeMs; after = `${st.mtimeMs}:${st.size}`; } catch {}
          if (preExtraMap.has(f)) {
            if (after !== preExtraMap.get(f)) { extraChangedDuringBuild = true; break; }
          } else if (after === 'MISSING' || mtimeMs >= buildStartedAt) {
            extraChangedDuringBuild = true;
            break;
          }
        }
        lastExtraInputs = nextExtraInputs;
        if (extraChangedDuringBuild) {
          dirty = true;
        } else {
          previous = `${tree.digest}:${await extraFingerprint(lastExtraInputs, tree.outdir)}`;
        }
        await onBuild(built);
      } catch (error) {
        try { await onError(error); } catch {}
      }
    })();
    try { await running; } finally {
      running = undefined;
      if (dirty && !closed) {
        dirty = false;
        void tick();
      }
    }
  }
  await tick(true);
  const timer = setInterval(() => { void tick(); }, interval);
  let debounceTimer;
  const scheduleTick = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = undefined; void tick(); }, 30);
  };
  let watcher;
  const ignored = new Set(['node_modules', '.git', '.agents']);
  try {
    watcher = watch(root, { recursive: true }, (_event, filename) => {
      if (filename) {
        const relative = filename.toString();
        const top = relative.split(path.sep)[0];
        if (ignored.has(top) || top.startsWith('.solid-mini-build-')) return;
        const outdir = path.resolve(root, current.outdir ?? 'miniprogram');
        if (inside(outdir, path.resolve(root, relative))) return;
      }
      scheduleTick();
    });
    watcher.on('error', error => {
      watcher?.close();
      watcher = undefined;
      void onError(error);
    });
  }
  catch { watcher = undefined; }
  return {
    async close() {
      closed = true;
      clearInterval(timer);
      if (debounceTimer) clearTimeout(debounceTimer);
      watcher?.close();
      await running;
    },
  };
}
