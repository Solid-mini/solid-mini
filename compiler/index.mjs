import ts from 'typescript-compiler';
import { createHash } from 'node:crypto';
import { mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  bundleEntries, bundleRuntime, collectRuntimeUsageFromCode, createBuildContext, writeJsOutputs,
} from './bundler.mjs';
import { assertSafeConfigKeys, extractPageSwitches, validateComponentNativeOptions, validateDefine, validatePageSwitches } from './config.mjs';
import { analyzeRecursion, extractModuleRecursion } from './recursion.mjs';
import { minifyWxml, optimizeSingleEntryWxml, parseTemplateDef } from './wxml-optimize.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Solid 2.0.5 development/observe builds call performance.now while marking flights.
// The WeChat logic layer and the guest VM have no performance global.
export const RUNTIME_BANNER = 'var queueMicrotask = typeof queueMicrotask === "function" ? queueMicrotask : function(fn) { Promise.resolve().then(fn); };\nvar performance = typeof performance === "undefined" ? { now: function() { return Date.now(); } } : performance;';
export const runtimeModules = /^(solid-js(?:\/(?:attribution|refresh))?|@solidjs\/signals(?:\/attribution)?|@solid-mini\/solid-mini(?:\/renderer)?)$/;
export const blockedRuntimeModules = /^solid-js\/internal(?:\/|$)/;
export const blockedRuntimeError = 'Importing solid-js/internal is not supported in Mini Program entries; use solid-js or @solid-mini/solid-mini so all entries share one runtime.';
export function runtimeConditions({ development = false, observe = false } = {}) {
  if (development && observe) throw new Error('Choose development or observe, not both');
  return ['browser', ...(development ? ['development'] : observe ? ['observe'] : [])];
}
const nativeTags = new Set([
  'view', 'text', 'button', 'input', 'textarea', 'image', 'scroll-view', 'block',
  'form', 'picker', 'picker-view', 'picker-view-column', 'swiper', 'swiper-item',
  'navigator', 'switch', 'checkbox', 'checkbox-group', 'radio', 'radio-group',
  'slider', 'progress', 'label', 'rich-text', 'canvas', 'video', 'web-view',
  'cover-view', 'cover-image', 'movable-area', 'movable-view', 'page-container', 'root-portal',
]);
const nativeEventList = [
  'Tap', 'LongPress', 'Input', 'Change', 'Confirm', 'Focus', 'Blur',
  'TouchStart', 'TouchMove', 'TouchEnd', 'TouchCancel', 'Scroll', 'ScrollToUpper', 'ScrollToLower',
  'Submit', 'Reset', 'Cancel', 'Load', 'Error', 'AnimationFinish', 'Transition', 'Changing',
  'Play', 'Pause', 'Ended', 'TimeUpdate', 'Message', 'Success', 'Fail', 'Complete',
  'Enter', 'Leave', 'AfterEnter', 'AfterLeave',
  'GetPhoneNumber', 'AgreePrivacyAuthorization', 'GetRealtimePhoneNumber',
  'GetUserInfo', 'Contact', 'OpenSetting', 'LaunchApp', 'ChooseAvatar',
];
const eventNames = new Map(nativeEventList.map(name => [`on${name}`, name.toLowerCase()]));
const catchEventNames = new Map(nativeEventList.map(name => [`catch${name}`, name.toLowerCase()]));
const customBindEvent = /^on[A-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/;
const customCatchEvent = /^catch[A-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*$/;
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const invocation = (slot, extra = '') => `<template is="{{${slot}.t}}" data="{{...${slot}${extra ? `, ${extra}` : ''}}}"/>`;
const textTemplate = '<template name="sm_text">{{v}}</template>';
const listTemplate = extra => `<template name="sm_list"><block wx:for="{{items}}" wx:key="k">${invocation('item.node', extra)}</block></template>`;
const recursiveTag = 'sm-internal-node';
const scopedBody = (body, scope, properties = []) => body.replace(/\{\{([\s\S]*?)\}\}/g, (_, value) => {
  let expression = value.replace(/(^|[^\w$.]|\.\.\.)([vcen]\d+)\b/g,
    (_, prefix, slot) => `${prefix}${scope}.${slot}`);
  for (const key of properties) expression = expression.replace(
    new RegExp(`(?<![\\w$.])__sm_p_${key.replaceAll('$', '\\$')}(?![\\w$]|\\s*:)`, 'g'), () => key);
  return `{{${expression}}}`;
});

export class CompileError extends Error {
  constructor(file, node, message) {
    const { line, character } = file.getLineAndCharacterOfPosition(node.getStart(file));
    super(`${file.fileName}:${line + 1}:${character + 1}: ${message}`);
    this.name = 'CompileError';
    this.location = { file: file.fileName, line: line + 1, column: character,
      lineText: file.text.split(/\r?\n/)[line] };
  }
}

/** Compile one module. Imported TSX modules are assembled by buildPage. */
export function compileModule(source, { filename = 'page.tsx', sourcePath = filename, page = false, component = false,
  allowSlots = component, nativeContext = component, nativeComponents = {}, componentOptions = '{}', pageOptions = '', nativeProperties = [],
  diagnostics = false, sourcemap = true, inlineSourceMap = true } = {}) {
  let file;
  const fail = (node, message) => { throw new CompileError(file, node, message); };
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  const decodeEntities = (text, node) => text.replace(/&(#x[\da-f]+|#\d+|[a-z][\da-z]*);/gi, (raw, name) => {
    if (!name.startsWith('#')) {
      if (Object.hasOwn(entities, name)) return entities[name];
      return fail(node, `Unsupported JSX entity ${raw}; use a JavaScript string expression`);
    }
    const value = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    if (value > 0x10ffff || value === 0 || value >= 0xd800 && value <= 0xdfff) fail(node, 'Invalid JSX character entity');
    return String.fromCodePoint(value);
  });
  const literal = node => decodeEntities(node.text, node);
  const specialImports = {
    For: new Set(['solid-js', '@solid-mini/solid-mini']),
    Repeat: new Set(['solid-js', '@solid-mini/solid-mini']),
    Show: new Set(['solid-js', '@solid-mini/solid-mini']),
    Switch: new Set(['solid-js', '@solid-mini/solid-mini']),
    Match: new Set(['solid-js', '@solid-mini/solid-mini']),
    Loading: new Set(['solid-js', '@solid-mini/solid-mini']),
    Errored: new Set(['solid-js', '@solid-mini/solid-mini']),
    Reveal: new Set(['solid-js', '@solid-mini/solid-mini']),
    VirtualFor: new Set(['@solid-mini/solid-mini']),
    createSignal: new Set(['solid-js', '@solid-mini/solid-mini', '@solidjs/signals']),
  };
  const namedImports = new Map();
  const namespaceImports = new Map();
  const bindsName = (name, node) => {
    if (!node) return false;
    if (ts.isIdentifier(node)) return node.text === name;
    if (ts.isObjectBindingPattern(node) || ts.isArrayBindingPattern(node)) {
      return node.elements.some(element => ts.isBindingElement(element) && bindsName(name, element.name));
    }
    return false;
  };
  const isAmbient = node => ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.DeclareKeyword);
  const isExported = node => ts.canHaveModifiers(node) && ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
  const isInstantiatedNamespace = (node, nested = false) => {
    if ((!nested && isAmbient(node)) || !node.body) return false;
    if (ts.isModuleDeclaration(node.body)) return isInstantiatedNamespace(node.body, true);
    if (!ts.isModuleBlock(node.body)) return false;
    return node.body.statements.some(statement => {
      if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)
        || ts.isEmptyStatement(statement)) return false;
      if (ts.isModuleDeclaration(statement)) return isInstantiatedNamespace(statement, true);
      if (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) return false;
      if (ts.isExportDeclaration(statement) && statement.isTypeOnly) return false;
      if (ts.isImportEqualsDeclaration(statement) && !isExported(statement)) return false;
      return true;
    });
  };
  const hasVarBinding = (root, name) => {
    let found = false;
    const walk = node => {
      if (found || isAmbient(node)) return;
      if (node !== root && (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)
        || ts.isClassStaticBlockDeclaration(node) || ts.isTypeNode(node)
        || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node))) return;
      if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) {
        if (node.declarations.some(d => bindsName(name, d.name))) { found = true; return; }
      }
      ts.forEachChild(node, walk);
    };
    walk(root);
    return found;
  };
  const statementBinds = (statement, name, includeImports = false) => {
    if (isAmbient(statement)) return false;
    if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement))
      && statement.name && statement.name.text === name) return true;
    if (ts.isModuleDeclaration(statement) && ts.isIdentifier(statement.name)
      && statement.name.text === name && isInstantiatedNamespace(statement)) return true;
    if (includeImports && ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) {
      const clause = statement.importClause;
      if (clause?.name?.text === name) return true;
      const nb = clause?.namedBindings;
      if (nb && ts.isNamespaceImport(nb) && nb.name.text === name) return true;
      if (nb && ts.isNamedImports(nb) && nb.elements.some(el => !el.isTypeOnly && el.name.text === name)) return true;
    }
    if (ts.isImportEqualsDeclaration(statement) && !statement.isTypeOnly && statement.name.text === name) return true;
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some(d => bindsName(name, d.name));
    }
    return false;
  };
  const findMergedBlocks = (container, segments, index, out) => {
    if (!container?.statements) return;
    for (const statement of container.statements) {
      if (!ts.isModuleDeclaration(statement) || isAmbient(statement)) continue;
      if (index > 0 && !isExported(statement)) continue;
      let cur = statement, pos = index;
      while (cur && ts.isModuleDeclaration(cur) && ts.isIdentifier(cur.name) && cur.name.text === segments[pos]) {
        pos++;
        if (pos === segments.length) {
          if (cur.body && ts.isModuleBlock(cur.body)) out.push(cur.body);
          break;
        }
        if (cur.body && ts.isModuleDeclaration(cur.body)) { cur = cur.body; continue; }
        if (cur.body && ts.isModuleBlock(cur.body)) findMergedBlocks(cur.body, segments, pos, out);
        break;
      }
    }
  };
  const mergedNamespaceExports = (moduleBlock, name) => {
    const segments = [];
    let top = moduleBlock.parent;
    while (top && ts.isModuleDeclaration(top) && ts.isIdentifier(top.name)) {
      segments.unshift(top.name.text);
      const next = top.parent;
      if (next && ts.isModuleBlock(next) && next.parent && ts.isModuleDeclaration(next.parent) && isExported(top)) {
        top = next.parent;
      } else {
        top = next;
      }
    }
    if (!segments.length || !top) return false;
    const blocks = [];
    findMergedBlocks(top, segments, 0, blocks);
    return blocks.some(block => block !== moduleBlock
      && block.statements.some(statement => isExported(statement) && statementBinds(statement, name)));
  };
  const isShadowed = (ident, includeImports = false, stopAtSourceFile = false) => {
    const name = ident.text;
    let child = ident;
    let scope = ident.parent;
    while (scope) {
      if (ts.isFunctionLike(scope)) {
        if (scope.parameters.some(param => bindsName(name, param.name))) return true;
        if ((ts.isFunctionExpression(scope) || ts.isFunctionDeclaration(scope)) && scope.name?.text === name) return true;
        if (scope.body && child === scope.body && hasVarBinding(scope.body, name)) return true;
      }
      if (ts.isClassLike(scope) && scope.name?.text === name) return true;
      if (ts.isClassStaticBlockDeclaration(scope) && hasVarBinding(scope.body, name)) return true;
      if (ts.isCatchClause(scope) && scope.variableDeclaration && bindsName(name, scope.variableDeclaration.name)) return true;
      if ((ts.isForStatement(scope) || ts.isForInStatement(scope) || ts.isForOfStatement(scope))
        && scope.initializer && ts.isVariableDeclarationList(scope.initializer)
        && scope.initializer.declarations.some(d => bindsName(name, d.name))) return true;
      if (ts.isCaseBlock(scope)
        && scope.clauses.some(clause => clause.statements.some(statement => statementBinds(statement, name)))) return true;
      if (stopAtSourceFile && ts.isSourceFile(scope)) break;
      if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)) {
        if (scope.statements.some(statement => statementBinds(statement, name, includeImports))) return true;
        if ((ts.isSourceFile(scope) || ts.isModuleBlock(scope)) && hasVarBinding(scope, name)) return true;
        if (ts.isModuleBlock(scope) && mergedNamespaceExports(scope, name)) return true;
      }
      child = scope;
      scope = scope.parent;
    }
    return false;
  };
  const isSpecial = (node, symbol) => {
    if (!node) return false;
    if (ts.isIdentifier(node)) {
      const entry = namedImports.get(node.text);
      return !!entry && entry.imported === symbol && !isShadowed(node);
    }
    if (ts.isPropertyAccessExpression(node) && !node.questionDotToken && ts.isIdentifier(node.expression)) {
      const mod = namespaceImports.get(node.expression.text);
      return !!mod && node.name.text === symbol && specialImports[symbol].has(mod) && !isShadowed(node.expression);
    }
    return false;
  };
  const unwrapExpr = node => {
    let cur = node;
    while (cur && (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur) || ts.isNonNullExpression(cur)
      || ts.isTypeAssertionExpression(cur))) cur = cur.expression;
    return cur;
  };
  const isStaticTrueAttr = attr => ts.isJsxAttribute(attr) && (
    !attr.initializer
    || (ts.isJsxExpression(attr.initializer) && !!attr.initializer.expression
      && unwrapExpr(attr.initializer.expression).kind === ts.SyntaxKind.TrueKeyword)
  );
  /** Syntactically guaranteed string or number expression: never a Template, Array, accessor, boolean, null, or undefined. */
  const isGuaranteedStringOrNumber = node => {
    const n = unwrapExpr(node);
    if (!n) return false;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)
      || ts.isNumericLiteral(n) || ts.isTemplateExpression(n)
      || ts.isTypeOfExpression(n)) return true;
    if (ts.isPrefixUnaryExpression(n) && (
      n.operator === ts.SyntaxKind.PlusToken
      || n.operator === ts.SyntaxKind.MinusToken
      || n.operator === ts.SyntaxKind.TildeToken
    )) return true;
    if (ts.isConditionalExpression(n)) {
      return isGuaranteedStringOrNumber(n.whenTrue) && isGuaranteedStringOrNumber(n.whenFalse);
    }
    if (ts.isBinaryExpression(n)) {
      const op = n.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken
        || op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.SlashToken
        || op === ts.SyntaxKind.PercentToken || op === ts.SyntaxKind.AsteriskAsteriskToken
        || op === ts.SyntaxKind.LessThanLessThanToken || op === ts.SyntaxKind.GreaterThanGreaterThanToken
        || op === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken
        || op === ts.SyntaxKind.AmpersandToken || op === ts.SyntaxKind.CaretToken
        || op === ts.SyntaxKind.BarToken) return true;
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        return isGuaranteedStringOrNumber(n.left) && isGuaranteedStringOrNumber(n.right);
      }
    }
    if (ts.isCallExpression(n) && !n.questionDotToken && ts.isIdentifier(n.expression)
      && (n.expression.text === 'String' || n.expression.text === 'Number')
      && !isShadowed(n.expression, true)) return true;
    return false;
  };
  const inspect = node => {
    if (ts.isIdentifier(node) && node.text.startsWith('__sm_')) fail(node, 'The __sm_ prefix is reserved for generated code');
    ts.forEachChild(node, inspect);
  };
  // A native component's single returned element is its fixed root. There, WXML can
  // evaluate simple expressions over properties and literal-initialised signals itself.
  let rootJsx;
  const stateSignals = new Map(), stateSignalIndex = new Map(), nativeState = {};
  let eager = false;
  function initSourceFile(sourceFile) {
    file = sourceFile;
    if (file.parseDiagnostics?.length) {
      const diagnostic = file.parseDiagnostics[0];
      throw new CompileError(file, { getStart: () => diagnostic.start ?? 0 },
        ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    }
    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly) continue;
      const mod = statement.moduleSpecifier.text;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings) continue;
      if (ts.isNamedImports(bindings)) {
        for (const specifier of bindings.elements) {
          if (specifier.isTypeOnly) continue;
          const imported = (specifier.propertyName ?? specifier.name).text;
          if (Object.hasOwn(specialImports, imported) && specialImports[imported].has(mod)) {
            namedImports.set(specifier.name.text, { mod, imported });
          }
        }
      } else if (ts.isNamespaceImport(bindings)) {
        if (['solid-js', '@solid-mini/solid-mini', '@solidjs/signals'].includes(mod)) {
          namespaceImports.set(bindings.name.text, mod);
        }
      }
    }
    inspect(file);
    if (component) {
      let entryScope;
      for (const statement of file.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) entryScope = statement;
        if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
          let value = statement.expression;
          while (ts.isParenthesizedExpression(value)) value = value.expression;
          if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) entryScope = value;
        }
      }
      let value = entryScope?.body;
      if (value && ts.isBlock(value)) {
        const returns = [];
        const collect = node => {
          if (ts.isFunctionLike(node)) return;
          if (ts.isReturnStatement(node)) returns.push(node);
          ts.forEachChild(node, collect);
        };
        collect(value);
        const declared = new Map();
        const count = node => {
          if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || isAmbient(node)) return;
          if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)
            || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
            || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node))
            && ts.isIdentifier(node.name ?? {})) {
            declared.set(node.name.text, (declared.get(node.name.text) ?? 0) + 1);
          }
          ts.forEachChild(node, count);
        };
        count(entryScope);
        for (const statement of value.statements) {
          if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue;
          for (const declaration of statement.declarationList.declarations) {
            const accessor = ts.isArrayBindingPattern(declaration.name) && declaration.name.elements[0];
            const call = declaration.initializer;
            if (!accessor || !ts.isBindingElement(accessor) || accessor.dotDotDotToken || !ts.isIdentifier(accessor.name)
              || !call || !ts.isCallExpression(call) || !isSpecial(call.expression, 'createSignal')
              || call.arguments.length !== 1 || declared.get(accessor.name.text) !== 1) continue;
            const initial = call.arguments[0];
            const known = initial.kind === ts.SyntaxKind.TrueKeyword ? true : initial.kind === ts.SyntaxKind.FalseKeyword ? false
              : initial.kind === ts.SyntaxKind.NullKeyword ? null
              : ts.isStringLiteral(initial) || ts.isNoSubstitutionTemplateLiteral(initial) ? initial.text
              : ts.isNumericLiteral(initial) && Number.isFinite(Number(initial.text)) ? Number(initial.text) : undefined;
            if (known !== undefined) { if (!stateSignalIndex.has(accessor.name.text)) stateSignalIndex.set(accessor.name.text, stateSignalIndex.size); stateSignals.set(accessor.name.text, known); }
          }
        }
        value = returns.length === 1 && returns[0] === value.statements.at(-1) ? returns[0].expression : undefined;
      }
      while (value && ts.isParenthesizedExpression(value)) value = value.expression;
      if (value && (ts.isJsxElement(value) || ts.isJsxSelfClosingElement(value))) {
        // A spread wraps the template call, which no longer identifies a fixed root.
        let spread = false;
        const find = node => {
          if (ts.isJsxSpreadAttribute(node)) { spread = true; return; }
          if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && isSpecial(node.tagName, 'VirtualFor')) {
            spread = true;
            return;
          }
          ts.forEachChild(node, find);
        };
        find(value);
        if (!spread) rootJsx = value;
      }
    }
  }
  const prefix = `sm_${createHash('sha256').update(filename).digest('hex').slice(0, 12)}`;
  const templates = [], templateDefs = [], templateIndexByName = new Map();
  let needsVirtual = false;
  let needsIndexed = false;
  const typeInputs = new Set();
  const loweredLists = new Set();
  const loweredMultiChildren = new Set();
  const isRenderSubtreeTag = tag =>
    isSpecial(tag, 'Show') || isSpecial(tag, 'Match')
    || isSpecial(tag, 'Loading') || isSpecial(tag, 'Errored')
    || isSpecial(tag, 'Reveal');
  const hasDirectFallbackTag = tag =>
    isSpecial(tag, 'Show') || isSpecial(tag, 'Switch')
    || isSpecial(tag, 'Loading') || isSpecial(tag, 'Errored')
    || isSpecial(tag, 'For') || isSpecial(tag, 'Repeat');
  const usedNativeComponents = new Set();
  let spreadTypes;
  function nativeSpreadKeys(node) {
    if (!spreadTypes) {
      const target = path.resolve(sourcePath);
      const readDependency = name => {
        const content = path.resolve(name) === target ? source : ts.sys.readFile(name);
        if (content !== undefined) typeInputs.add(path.resolve(name));
        return content;
      };
      const configFile = ts.findConfigFile(path.dirname(target), ts.sys.fileExists);
      const project = configFile ? ts.parseJsonConfigFileContent(
        ts.readConfigFile(configFile, readDependency).config, { ...ts.sys, readFile: readDependency }, path.dirname(configFile)) : undefined;
      const options = { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext, jsx: ts.JsxEmit.Preserve,
        strict: true, skipLibCheck: true, types: [], ...project?.options };
      const host = ts.createCompilerHost(options);
      host.readFile = readDependency;
      const program = ts.createProgram([target], options, host), checker = program.getTypeChecker();
      spreadTypes = new Map();
      const collect = value => {
        if (ts.isJsxSpreadAttribute(value)) {
          const keys = new Set();
          const inspectType = type => {
            if (type.isUnion()) return type.types.every(inspectType);
            if (type.flags & (ts.TypeFlags.Null | ts.TypeFlags.Undefined | ts.TypeFlags.BooleanLiteral | ts.TypeFlags.Never)) return true;
            if (!(type.flags & ts.TypeFlags.Object || type.isIntersection())
              || checker.getIndexInfosOfType(type).length || checker.getSignaturesOfType(type, ts.SignatureKind.Call).length) return false;
            for (const property of checker.getPropertiesOfType(type)) keys.add(property.name);
            return true;
          };
          const valid = inspectType(checker.getTypeAtLocation(value.expression));
          spreadTypes.set(value.getStart(), valid ? [...keys] : null);
        }
        ts.forEachChild(value, collect);
      };
      collect(program.getSourceFile(target));
    }
    const keys = spreadTypes.get(node.getStart());
    if (!keys) fail(node, 'Native spread needs a finite typed property set; any, unknown and index signatures cannot define WXML attributes');
    return keys;
  }
  const f = ts.factory;
  const id = name => f.createIdentifier(name);
  const str = text => f.createStringLiteral(text);
  const arrow = body => f.createArrowFunction(undefined, undefined, [], undefined,
    f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), body);
  const object = entries => f.createObjectLiteralExpression(entries.map(([name, value]) =>
    f.createPropertyAssignment(name, value)), true);
  const getters = entries => f.createObjectLiteralExpression(entries.map(([name, value]) =>
    f.createGetAccessorDeclaration(undefined, str(name), [], undefined,
      f.createBlock([f.createReturnStatement(value)], true))), true);
  const nativeNames = new Set(nativeProperties);
  const nativeAliases = nativeProperties.map(key => `__sm_p_${key}: __sm_p_${key}`).join(', ');
  const forwardNative = slot => invocation(slot, nativeContext ? nativeAliases : '');
  function nativeTextPath(node) {
    if (!component || !nativeNames.size) return;
    const parts = [];
    let base = node;
    while (ts.isPropertyAccessExpression(base) && !base.questionDotToken) {
      if (!/^[A-Za-z_$][\w$]*$/.test(base.name.text)
        || ['__proto__', 'prototype', 'constructor'].includes(base.name.text)) return;
      parts.unshift(base.name.text); base = base.expression;
    }
    if (!ts.isIdentifier(base) || !nativeNames.has(parts[0])) return;
    let scope = node.parent;
    while (scope && !ts.isFunctionLike(scope)) scope = scope.parent;
    if (!scope || scope.parameters.length !== 1 || scope.parameters[0].dotDotDotToken || !ts.isIdentifier(scope.parameters[0].name)
      || scope.parameters[0].name.text !== base.text) return;
    const entry = ts.isFunctionDeclaration(scope)
      ? scope.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)
      : (ts.isArrowFunction(scope) || ts.isFunctionExpression(scope)) && ts.isExportAssignment(scope.parent);
    if (!entry) return;
    // A local shadow or reassignment invalidates the link to the native property.
    let safe = true;
    const writesProps = target => {
      if (ts.isIdentifier(target) && target.text === base.text) safe = false;
      ts.forEachChild(target, writesProps);
    };
    const inspectScope = value => {
      if (scope.name && ts.isIdentifier(value) && value.text === scope.name.text) safe = false;
      if (ts.isVariableDeclaration(value) || ts.isParameter(value) || ts.isBindingElement(value)
        || ts.isFunctionDeclaration(value) || ts.isClassDeclaration(value)) {
        if (value !== scope && value !== scope.parameters[0] && value.name?.getText(file) === base.text) safe = false;
      }
      if (ts.isBinaryExpression(value) && ts.isAssignmentOperator(value.operatorToken.kind)) {
        writesProps(value.left);
      }
      if ((ts.isPrefixUnaryExpression(value) || ts.isPostfixUnaryExpression(value))
        && [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(value.operator)) writesProps(value.operand);
      if (ts.isForOfStatement(value) || ts.isForInStatement(value)) writesProps(value.initializer);
      if (ts.isDeleteExpression(value)) writesProps(value.expression);
      ts.forEachChild(value, inspectScope);
    };
    inspectScope(scope.body);
    return safe ? `__sm_p_${parts.join('.')}` : undefined;
  }
  const wxmlText = text => /^[^'"\\{}<>&`\r\n]*$/.test(text) && !/(^|[^\w$.])[vcen]\d+\b/.test(text) && !text.includes('__sm')
    ? `'${text}'` : undefined;
  /** JavaScript whose WXML reading is identical: literals, operators, native property paths and root state. */
  function wxmlExpression(node, root) {
    const pending = root ? new Map() : undefined;
    const visitExpr = current => {
      if (ts.isParenthesizedExpression(current)) { const inner = visitExpr(current.expression); return inner && `(${inner})`; }
      if (ts.isStringLiteral(current) || ts.isNoSubstitutionTemplateLiteral(current)) return wxmlText(current.text);
      if (ts.isNumericLiteral(current)) return /^\d+(\.\d+)?$/.test(current.text) ? current.text : undefined;
      if (current.kind === ts.SyntaxKind.TrueKeyword) return 'true';
      if (current.kind === ts.SyntaxKind.FalseKeyword) return 'false';
      if (current.kind === ts.SyntaxKind.NullKeyword) return 'null';
      if (ts.isTemplateExpression(current)) {
        const parts = [wxmlText(current.head.text)];
        for (const span of current.templateSpans) parts.push(visitExpr(span.expression), wxmlText(span.literal.text));
        // A leading string keeps every + a concatenation, as in the template literal.
        return parts.every(Boolean) ? `(${parts.map((value, index) => index % 2 ? `(${value})` : value)
          .filter((value, index) => !index || value !== "''").join(' + ')})` : undefined;
      }
      if (ts.isConditionalExpression(current)) {
        const parts = [visitExpr(current.condition), visitExpr(current.whenTrue), visitExpr(current.whenFalse)];
        return parts.every(Boolean) ? `((${parts[0]}) ? (${parts[1]}) : (${parts[2]}))` : undefined;
      }
      if (ts.isPrefixUnaryExpression(current) && current.operator === ts.SyntaxKind.ExclamationToken) {
        const operand = visitExpr(current.operand); return operand && `!(${operand})`;
      }
      if (ts.isBinaryExpression(current)) {
        const operator = { [ts.SyntaxKind.EqualsEqualsEqualsToken]: '===', [ts.SyntaxKind.ExclamationEqualsEqualsToken]: '!==',
          [ts.SyntaxKind.AmpersandAmpersandToken]: '&&', [ts.SyntaxKind.BarBarToken]: '||', [ts.SyntaxKind.PlusToken]: '+',
          [ts.SyntaxKind.MinusToken]: '-', [ts.SyntaxKind.AsteriskToken]: '*' }[current.operatorToken.kind];
        const left = operator && visitExpr(current.left), right = left && visitExpr(current.right);
        return right ? `((${left}) ${operator} (${right}))` : undefined;
      }
      if (pending && ts.isCallExpression(current) && !current.arguments.length && !current.questionDotToken
        && ts.isIdentifier(current.expression) && stateSignals.has(current.expression.text)) {
        const key = `__sm_s${stateSignalIndex.get(current.expression.text)}`;
        pending.set(key, current.expression.text);
        return `__sm_p_${key}`;
      }
      return nativeTextPath(current);
    };
    const result = visitExpr(node);
    if (result && pending) {
      for (const [key, name] of pending) {
        nativeState[key] = stateSignals.get(name);
        root.set(key, name);
      }
    }
    return result;
  }
  /** Safe pure expression over the row parameter: no JSX, assignments, functions or side effects. */
  function analyzeRowExpression(node, param) {
    let uses = false, external = false, valid = true;
    const visit = value => {
      if (!valid || !value) return;
      if (value.kind === ts.SyntaxKind.ThisKeyword || value.kind === ts.SyntaxKind.SuperKeyword) { valid = false; return; }
      if (ts.isJsxElement(value) || ts.isJsxSelfClosingElement(value) || ts.isJsxFragment(value)
        || ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isFunctionDeclaration(value)
        || ts.isClassExpression(value) || ts.isClassDeclaration(value) || ts.isNewExpression(value)
        || ts.isDeleteExpression(value) || ts.isAwaitExpression(value) || ts.isYieldExpression(value)
        || ts.isPostfixUnaryExpression(value) || ts.isArrayLiteralExpression(value)
        || ts.isObjectLiteralExpression(value) || ts.isSpreadElement(value) || ts.isTaggedTemplateExpression(value)) {
        valid = false; return;
      }
      if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value)
        || ts.isNonNullExpression(value) || ts.isTypeAssertionExpression(value)) { visit(value.expression); return; }
      if (ts.isIdentifier(value)) {
        if (value.text === param) uses = true;
        else if (value.text === 'arguments' || value.text === 'eval') valid = false;
        else external = true;
        return;
      }
      if (ts.isStringLiteral(value) || ts.isNumericLiteral(value) || ts.isNoSubstitutionTemplateLiteral(value)
        || value.kind === ts.SyntaxKind.TrueKeyword || value.kind === ts.SyntaxKind.FalseKeyword
        || value.kind === ts.SyntaxKind.NullKeyword) return;
      if (ts.isTemplateExpression(value)) {
        for (const span of value.templateSpans) visit(span.expression);
        return;
      }
      if (ts.isConditionalExpression(value)) { visit(value.condition); visit(value.whenTrue); visit(value.whenFalse); return; }
      if (ts.isBinaryExpression(value)) {
        const kind = value.operatorToken.kind;
        if (kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment) { valid = false; return; }
        if (kind === ts.SyntaxKind.CommaToken) { valid = false; return; }
        visit(value.left); visit(value.right); return;
      }
      if (ts.isPrefixUnaryExpression(value)) {
        if (value.operator === ts.SyntaxKind.PlusPlusToken || value.operator === ts.SyntaxKind.MinusMinusToken) { valid = false; return; }
        visit(value.operand); return;
      }
      if (ts.isTypeOfExpression(value)) { visit(value.expression); return; }
      if (ts.isPropertyAccessExpression(value)) {
        if (value.questionDotToken) { valid = false; return; }
        if (ts.isIdentifier(value.expression) && value.expression.text === param
          && ['__proto__', 'prototype', 'constructor'].includes(value.name.text)) { valid = false; return; }
        visit(value.expression);
        return;
      }
      if (ts.isCallExpression(value)) {
        if (value.questionDotToken) { valid = false; return; }
        visit(value.expression);
        for (const argument of value.arguments) {
          if (ts.isSpreadElement(argument)) { valid = false; return; }
          visit(argument);
        }
        return;
      }
      valid = false;
    };
    visit(node);
    if (!valid || !uses) return undefined;
    let root = node;
    while (ts.isParenthesizedExpression(root) || ts.isAsExpression(root) || ts.isSatisfiesExpression(root)
      || ts.isNonNullExpression(root) || ts.isTypeAssertionExpression(root)) root = root.expression;
    if (ts.isIdentifier(root) && root.text === param) return undefined;
    return { external };
  }
  const SAFE_SCALAR_CALLS = new Set(['String', 'Number', 'Boolean', 'parseInt', 'parseFloat', 'encodeURIComponent', 'decodeURIComponent']);
  const SAFE_SCALAR_METHODS = new Set([
    'toFixed', 'toPrecision', 'toExponential', 'toString', 'toLocaleString',
    'trim', 'trimStart', 'trimEnd', 'toUpperCase', 'toLowerCase',
    'substring', 'substr', 'replace', 'replaceAll', 'padStart', 'padEnd', 'repeat', 'charAt',
    'join', 'includes', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf',
  ]);
  const SAFE_SCALAR_RECEIVERS = new Set(['Math', 'Number', 'String', 'Date']);
  let localTopFns, reassignedTopNames;
  function ensureLocalTopFns() {
    if (localTopFns) return;
    localTopFns = new Map();
    reassignedTopNames = new Set();
    if (!file) return;
    for (const stmt of file.statements) {
      if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
        localTopFns.set(stmt.name.text, stmt);
      } else if (ts.isVariableStatement(stmt) && (stmt.declarationList.flags & ts.NodeFlags.Const)) {
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const init = unwrapExpr(decl.initializer);
            if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
              localTopFns.set(decl.name.text, init);
            }
          }
        }
      }
    }
    const collectReassignments = node => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
        const left = unwrapExpr(node.left);
        if (left && ts.isIdentifier(left) && localTopFns.has(left.text)) reassignedTopNames.add(left.text);
      }
      ts.forEachChild(node, collectReassignments);
    };
    if (localTopFns.size) collectReassignments(file);
  }
  const pureLocalScalarCache = new Map();
  function isSafeCallExpr(u, visiting) {
    const callee = unwrapExpr(u.expression);
    if (ts.isIdentifier(callee)) {
      if (SAFE_SCALAR_CALLS.has(callee.text) && !isShadowed(callee, true)) return true;
      if (!isShadowed(callee, false, true) && isPureLocalScalarFn(callee.text, visiting)) return true;
    } else if (ts.isPropertyAccessExpression(callee) && !callee.questionDotToken) {
      const recv = unwrapExpr(callee.expression);
      if (ts.isIdentifier(recv) && SAFE_SCALAR_RECEIVERS.has(recv.text) && !isShadowed(recv, true)) return true;
      if (ts.isIdentifier(recv) && recv.text === 'JSON' && callee.name.text === 'stringify' && !isShadowed(recv, true)) return true;
      if (SAFE_SCALAR_METHODS.has(callee.name.text)) return true;
    }
    return false;
  }
  function isProvablyScalarReturn(expr, visiting) {
    const u = unwrapExpr(expr);
    if (!u) return false;
    if (isGuaranteedStringOrNumber(u)) return true;
    if (u.kind === ts.SyntaxKind.TrueKeyword || u.kind === ts.SyntaxKind.FalseKeyword
      || u.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(u) && u.text === 'undefined' && !isShadowed(u, true))
      ) return true;
    if (ts.isPrefixUnaryExpression(u)) {
      return u.operator === ts.SyntaxKind.ExclamationToken || u.operator === ts.SyntaxKind.PlusToken
        || u.operator === ts.SyntaxKind.MinusToken || u.operator === ts.SyntaxKind.TildeToken;
    }
    if (ts.isTypeOfExpression(u)) return true;
    if (ts.isBinaryExpression(u)) {
      const op = u.operatorToken.kind;
      if (op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken || op === ts.SyntaxKind.AsteriskToken
        || op === ts.SyntaxKind.SlashToken || op === ts.SyntaxKind.PercentToken || op === ts.SyntaxKind.AsteriskAsteriskToken
        || op === ts.SyntaxKind.LessThanToken || op === ts.SyntaxKind.LessThanEqualsToken
        || op === ts.SyntaxKind.GreaterThanToken || op === ts.SyntaxKind.GreaterThanEqualsToken
        || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken
        || op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
        return true;
      }
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        return isProvablyScalarReturn(u.left, visiting) && isProvablyScalarReturn(u.right, visiting);
      }
      return false;
    }
    if (ts.isConditionalExpression(u)) {
      return isProvablyScalarReturn(u.whenTrue, visiting) && isProvablyScalarReturn(u.whenFalse, visiting);
    }
    if (ts.isCallExpression(u)) return isSafeCallExpr(u, visiting);
    return false;
  }
  function isPureLocalScalarFn(name, visiting = new Set()) {
    ensureLocalTopFns();
    if (pureLocalScalarCache.has(name)) return pureLocalScalarCache.get(name);
    if (!localTopFns.has(name) || reassignedTopNames.has(name) || visiting.has(name)) return false;
    const fn = localTopFns.get(name);
    if (fn.asteriskToken || fn.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) {
      pureLocalScalarCache.set(name, false);
      return false;
    }
    visiting.add(name);
    let pure = true;
    const returns = [];
    const scan = value => {
      if (!pure || !value) return;
      if (ts.isTypeNode(value)) return;
      if (ts.isFunctionLike(value) && value !== fn) { pure = false; return; }
      if (ts.isNewExpression(value)) { pure = false; return; }
      if (ts.isJsxElement(value) || ts.isJsxSelfClosingElement(value) || ts.isJsxFragment(value)) { pure = false; return; }
      if (ts.isObjectLiteralExpression(value) || ts.isArrayLiteralExpression(value)) { pure = false; return; }
      if (ts.isCallExpression(value) && !isSafeCallExpr(value, visiting)) { pure = false; return; }
      if (ts.isReturnStatement(value)) returns.push(value.expression);
      ts.forEachChild(value, scan);
    };
    scan(fn.body);
    if (pure) {
      if (!ts.isBlock(fn.body)) {
        if (!isProvablyScalarReturn(fn.body, visiting)) pure = false;
      } else {
        for (const ret of returns) {
          if (ret && !isProvablyScalarReturn(ret, visiting)) { pure = false; break; }
        }
      }
    }
    visiting.delete(name);
    pureLocalScalarCache.set(name, pure);
    return pure;
  }
  function hasUnsafeTextCall(node) {
    let unsafe = false;
    const walk = value => {
      if (unsafe || !value) return;
      const u = unwrapExpr(value);
      if (!u) return;
      if (ts.isCallExpression(u) && !isSafeCallExpr(u, new Set())) {
        unsafe = true;
        return;
      }
      ts.forEachChild(u, walk);
    };
    walk(node);
    return unsafe;
  }
  function isSafeScalarTextExpr(node, param) {
    const analysis = analyzeRowExpression(node, param);
    if (!analysis) return false;
    if (isGuaranteedStringOrNumber(node)) return true;
    return !hasUnsafeTextCall(node);
  }
  function directRowId(node, param) {
    const n = unwrapExpr(node);
    return !!n && ts.isPropertyAccessExpression(n) && !n.questionDotToken
      && ts.isIdentifier(n.expression) && n.expression.text === param && n.name.text === 'id';
  }
  let defaultName, nativeRoot, entryTemplate;
  function rootTemplate(body) {
    let value = body;
    if (ts.isBlock(body)) {
      const returns = [];
      const collect = node => {
        if (ts.isFunctionLike(node)) return;
        if (ts.isReturnStatement(node)) returns.push(node);
        ts.forEachChild(node, collect);
      };
      collect(body);
      if (returns.length !== 1 || returns[0] !== body.statements.at(-1)) return;
      value = returns[0].expression;
    }
    while (value && ts.isParenthesizedExpression(value)) value = value.expression;
    if (value && ts.isCallExpression(value) && ts.isIdentifier(value.expression)
      && value.expression.text === '__sm_template' && ts.isStringLiteral(value.arguments[0])) return value.arguments[0].text;
  }
  const transformer = context => {
    const visit = node => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) return compileElement(node);
      if ((page || component) && ts.isFunctionDeclaration(node) && node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) {
        defaultName = node.name?.text ?? '__sm_Page';
        const body = ts.visitNode(node.body, visit);
        entryTemplate = rootTemplate(body);
        if (component) nativeRoot = entryTemplate;
        return f.updateFunctionDeclaration(node, node.modifiers, node.asteriskToken, id(defaultName),
          node.typeParameters, node.parameters, node.type, body);
      }
      if ((page || component) && ts.isExportAssignment(node) && !node.isExportEquals) {
        defaultName = '__sm_Page';
        const value = ts.visitNode(node.expression, visit);
        let entry = value;
        while (ts.isParenthesizedExpression(entry)) entry = entry.expression;
        if (ts.isArrowFunction(entry) || ts.isFunctionExpression(entry)) {
          entryTemplate = rootTemplate(entry.body);
          if (component) nativeRoot = entryTemplate;
        }
        return [f.createVariableStatement(undefined, f.createVariableDeclarationList([
          f.createVariableDeclaration(defaultName, undefined, undefined, value),
        ], ts.NodeFlags.Const)), f.updateExportAssignment(node, node.modifiers, id(defaultName))];
      }
      return ts.visitEachChild(node, visit, context);
    };
    const expression = node => ts.visitNode(node, visit);
    const childrenOf = node => ts.isJsxElement(node) || ts.isJsxFragment(node) ? node.children : [];
    function attributeValue(attr) {
      if (!attr.initializer) return f.createTrue();
      if (ts.isStringLiteral(attr.initializer)) return str(literal(attr.initializer));
      if (!ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) fail(attr, 'Expected an attribute expression');
      return expression(attr.initializer.expression);
    }
    function logicalComponent(node) {
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const sources = [], entries = [];
      const append = () => { if (entries.length) sources.push(getters(entries.splice(0))); };
      const names = new Set();
      for (const attr of opening.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) {
          append();
          sources.push(arrow(expression(attr.expression)));
          continue;
        }
        const name = attr.name.getText(file);
        if (names.has(name)) fail(attr, `Duplicate prop: ${name}`);
        names.add(name);
        const directFragment = ((name === 'fallback' && hasDirectFallbackTag(opening.tagName))
          || (name === 'children' && isRenderSubtreeTag(opening.tagName)))
          && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression
          ? unwrapExpr(attr.initializer.expression) : undefined;
        if (directFragment && ts.isJsxFragment(directFragment) && flattenedMeaningfulCount(directFragment.children) >= 2) {
          entries.push([name, compileTemplate([directFragment])]);
        } else {
          entries.push([name, attributeValue(attr)]);
        }
      }
      const children = meaningfulChildren(node);
      if (children.length) {
        if (names.has('children')) fail(node, 'children cannot be provided both as a prop and nested content');
        if (isRenderSubtreeTag(opening.tagName) && flattenedMeaningfulCount(children) >= 2) {
          loweredMultiChildren.add(node);
          entries.push(['children', compileTemplate(children)]);
        } else {
          entries.push(['children', componentChildren(children)]);
        }
      }
      const diagArgs = diagnostics ? (() => {
        const pos = file.getLineAndCharacterOfPosition(opening.getStart(file));
        return [str(opening.tagName.getText(file)), str(`${filename}:${pos.line + 1}:${pos.character + 1}`)];
      })() : [];
      if (!sources.length) return f.createCallExpression(id('__sm_createComponent'), undefined, [opening.tagName, getters(entries), ...diagArgs]);
      append();
      return f.createCallExpression(id('__sm_createComponent'), undefined, [opening.tagName,
        f.createCallExpression(id('__sm_merge'), undefined, sources), ...diagArgs]);
    }
    function meaningfulChildren(node) {
      return childrenOf(node).filter(child => ts.isJsxText(child) ? !!jsxText(child)
        : !ts.isJsxExpression(child) || !!child.expression);
    }
    function flattenedMeaningfulCount(nodes) {
      let count = 0;
      for (const child of nodes) {
        if (ts.isJsxFragment(child)) count += flattenedMeaningfulCount(child.children);
        else if (ts.isJsxText(child) ? !!jsxText(child) : !ts.isJsxExpression(child) || !!child.expression) count++;
      }
      return count;
    }
    function jsxText(node) {
      const normalized = node.text.replaceAll('\r', '').split('\n').map((line, i, lines) => {
        let text = line.replaceAll('\t', ' ');
        if (i) text = text.trimStart();
        if (i < lines.length - 1) text = text.trimEnd();
        return text;
      }).filter(Boolean).join(' ');
      return decodeEntities(normalized, node);
    }
    function componentChildren(nodes, lazy = false) {
      const values = nodes.map(node => ts.isJsxExpression(node) ? lazy ? arrow(expression(node.expression)) : expression(node.expression)
        : ts.isJsxText(node) ? str(jsxText(node)) : compileElement(node));
      if (!values.length) return f.createNull();
      return values.length === 1 ? values[0] : f.createArrayLiteralExpression(values);
    }
    function isComponent(tag) {
      return ts.isPropertyAccessExpression(tag) || ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text);
    }
    function compileElement(node) {
      if (ts.isJsxFragment(node)) return componentChildren(meaningfulChildren(node), true);
      else {
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        if (isComponent(opening.tagName)) {
          if (isSpecial(opening.tagName, 'VirtualFor')) return compileTemplate([node]);
          return logicalComponent(node);
        }
      }
      return compileTemplate([node]);
    }
    function compileTemplate(nodes) {
      const name = `${prefix}_${templates.length}`;
      const position = templates.length;
      templates.push('');
      templateDefs.push(null);
      templateIndexByName.set(name, position);
      const bindings = [], events = [], children = [], nativeText = [], nativeLists = [], nativeAttrs = [], keyedRows = [], scalarLists = [], tupleLists = [], tupleEvents = [];
      const state = rootJsx && nodes.length === 1 && nodes[0].pos === rootJsx.pos && nodes[0].end === rootJsx.end ? new Map() : undefined;
      const child = (value, inline) => {
        const slot = `c${children.length}`;
        children.push([slot, arrow(value)]);
        if (inline !== undefined) {
          nativeLists.push([slot, str(inline.name)]);
          return `<block wx:for="{{${slot}.items}}" wx:key="k">${scopedBody(inline.body, 'item')}</block>`;
        }
        return forwardNative(slot);
      };
      function nativeForBody(node, value) {
        const opening = node.openingElement;
        if (!opening || !isSpecial(opening.tagName, 'For')
          || !ts.isObjectLiteralExpression(value.arguments[1])
          || opening.attributes.properties.some(attr => attr.name?.getText(file) === 'fallback')) return;
        const content = node.children.filter(child => !ts.isJsxText(child) || child.text.trim());
        const callback = content.length === 1 && ts.isJsxExpression(content[0]) && content[0].expression;
        if (!callback || !ts.isArrowFunction(callback) || !ts.isJsxSelfClosingElement(callback.body)
          || /^[A-Z]/.test(callback.body.tagName.getText(file))) return;
        const getter = value.arguments[1].properties.find(prop => prop.name.text === 'children');
        const row = getter.body.statements[0].expression.body;
        if (!ts.isCallExpression(row) || row.expression.text !== '__sm_template' || !ts.isStringLiteral(row.arguments[0])) return;
        const defIdx = templateIndexByName.get(row.arguments[0].text);
        const def = defIdx !== undefined ? templateDefs[defIdx] : undefined;
        return def && { name: def.name, ...nativeRowKey(opening, callback), body: def.body };
      }
      /** `keyed={row => row.id}` with a row that only passes `row()` to one attribute: the field WXML can key by. */
      function nativeRowKey(opening, callback) {
        const attributes = opening.attributes.properties;
        const keyed = attributes.find(attr => attr.name?.getText(file) === 'keyed');
        const each = attributes.find(attr => attr.name?.getText(file) === 'each');
        if (attributes.length !== 2 || !each || !each.initializer || !ts.isJsxExpression(each.initializer) || !each.initializer.expression) return;
        const key = keyed?.initializer && ts.isJsxExpression(keyed.initializer) && keyed.initializer.expression;
        if (!key || !ts.isArrowFunction(key) || key.parameters.length !== 1 || !ts.isIdentifier(key.parameters[0].name)
          || !ts.isPropertyAccessExpression(key.body) || key.body.questionDotToken || !ts.isIdentifier(key.body.expression)
          || key.body.expression.text !== key.parameters[0].name.text || !/^[A-Za-z_][\w]*$/.test(key.body.name.text)
          || ['__proto__', 'prototype', 'constructor'].includes(key.body.name.text)) return;
        const row = callback.parameters[0]?.name, attrs = callback.body.attributes.properties;
        const value = attrs.length === 1 && ts.isJsxAttribute(attrs[0]) && attrs[0].initializer
          && ts.isJsxExpression(attrs[0].initializer) && attrs[0].initializer.expression;
        const name = value && attrs[0].name.getText(file);
        if (!row || !ts.isIdentifier(row) || !value || !ts.isCallExpression(value) || value.arguments.length || value.questionDotToken
          || !ts.isIdentifier(value.expression) || value.expression.text !== row.text
          || eventNames.has(name) || catchEventNames.has(name)
          || /^(?:on|catch)[A-Z]/.test(name) || /^(?:bind|catch|capture-)/.test(name)) return;
        return { key: key.body.name.text, each };
      }
      const isValidFastAttr = name => !eventNames.has(name) && !catchEventNames.has(name)
        && !name.startsWith('on') && !name.startsWith('wx-') && !name.startsWith('wx:')
        && !name.startsWith('data-sm-') && !/^(bind|catch|capture-)/.test(name)
        && !['ref', 'children', 'key'].includes(name) && /^[a-z][a-z0-9-]*$/.test(name);
      /** `<For each={rows}>{row => <text>{row.amount}</text>}</For>` is one text column, not a component per row. */
      function textColumn(node) {
        if (!ts.isJsxElement(node)) return;
        const opening = node.openingElement;
        if (!isSpecial(opening.tagName, 'For')) return;
        let each;
        const seenProps = new Set();
        for (const attr of opening.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) return;
          const name = attr.name.getText(file);
          if (seenProps.has(name)) return;
          seenProps.add(name);
          if (name === 'each') {
            if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return;
            each = attr.initializer.expression;
          } else if (name === 'keyed') {
            const value = attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression;
            if (!value || value.kind !== ts.SyntaxKind.TrueKeyword) return;
          } else return;
        }
        if (!each) return;
        const content = meaningfulChildren(node);
        const callback = content.length === 1 && ts.isJsxExpression(content[0]) && content[0].expression;
        if (!callback || !ts.isArrowFunction(callback) || callback.parameters.length !== 1
          || callback.parameters[0].dotDotDotToken || !ts.isIdentifier(callback.parameters[0].name)) return;
        let body = callback.body;
        while (ts.isParenthesizedExpression(body)) body = body.expression;
        if (!ts.isJsxElement(body) || body.openingElement.tagName.getText(file) !== 'text') return;
        const attrs = [], seenAttrs = new Set();
        for (const attr of body.openingElement.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || !attr.initializer || !ts.isStringLiteral(attr.initializer)) return;
          const name = attr.name.getText(file);
          if (seenAttrs.has(name) || !isValidFastAttr(name)) return;
          seenAttrs.add(name);
          const value = literal(attr.initializer);
          if (value.includes('{{')) return;
          attrs.push(`${name}="${xml(value)}"`);
        }
        const inner = meaningfulChildren(body);
        if (inner.length !== 1 || !ts.isJsxExpression(inner[0]) || !inner[0].expression) return;
        const paramName = callback.parameters[0].name.text;
        if (!isSafeScalarTextExpr(inner[0].expression, paramName)) return;
        return { each, param: paramName, expr: inner[0].expression, attrs };
      }
      /** A fixed native row of pure row expressions becomes parallel columns, not a component per row. */
      function tupleFor(node) {
        if (!ts.isJsxElement(node)) return;
        const opening = node.openingElement;
        if (!isSpecial(opening.tagName, 'For')) return;
        let each;
        const seenProps = new Set();
        for (const attr of opening.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) return;
          const name = attr.name.getText(file);
          if (name !== 'each' || seenProps.has(name)) return;
          seenProps.add(name);
          if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return;
          each = attr.initializer.expression;
        }
        if (!each) return;
        const content = meaningfulChildren(node);
        const callback = content.length === 1 && ts.isJsxExpression(content[0]) && content[0].expression;
        if (!callback || !ts.isArrowFunction(callback) || callback.parameters.length !== 1
          || callback.parameters[0].dotDotDotToken || !ts.isIdentifier(callback.parameters[0].name)) return;
        const param = callback.parameters[0].name.text;
        let body = callback.body;
        while (ts.isParenthesizedExpression(body)) body = body.expression;
        if (!ts.isJsxElement(body) && !ts.isJsxSelfClosingElement(body)) return;
        const columns = [];
        const columnAt = new Map();
        const pendingEvents = [];
        let external = false;
        let failed = false;
        const columnOf = (expr, kind) => {
          if (failed || !expr) { failed = true; return undefined; }
          const analysis = analyzeRowExpression(expr, param);
          if (!analysis) { failed = true; return undefined; }
          if (kind === 'text' && !isGuaranteedStringOrNumber(expr) && hasUnsafeTextCall(expr)) {
            failed = true;
            return undefined;
          }
          const key = expr.getText(file);
          let column = columnAt.get(key);
          if (!column) {
            column = { id: columns.length, expr, text: false, attr: false, directId: directRowId(expr, param) };
            columnAt.set(key, column);
            columns.push(column);
          }
          if (kind === 'text') column.text = true; else column.attr = true;
          if (analysis.external) external = true;
          return column;
        };
        const emitTuple = child => {
          if (ts.isJsxText(child)) {
            const value = jsxText(child);
            if (value.includes('{{')) { failed = true; return undefined; }
            return xml(value);
          }
          if (ts.isJsxExpression(child)) {
            if (!child.expression) return '';
            const column = columnOf(child.expression, 'text');
            if (!column) return undefined;
            return `{{__smt${column.id}}}`;
          }
          if (!ts.isJsxElement(child) && !ts.isJsxSelfClosingElement(child)) { failed = true; return undefined; }
          const childOpening = ts.isJsxElement(child) ? child.openingElement : child;
          const tag = childOpening.tagName.getText(file);
          if (!nativeTags.has(tag) || isComponent(childOpening.tagName)) { failed = true; return undefined; }
          const attrs = [], seenAttrs = new Set();
          const boundEventTypes = new Set();
          let hasRowIdx = false;
          for (const attr of childOpening.attributes.properties) {
            if (!ts.isJsxAttribute(attr)) { failed = true; return undefined; }
            const key = attr.name.getText(file);
            if (seenAttrs.has(key)) { failed = true; return undefined; }
            seenAttrs.add(key);
            if (eventNames.has(key) || catchEventNames.has(key)) {
              const source = attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression;
              if (!source) { failed = true; return undefined; }
              const isCatch = catchEventNames.has(key);
              const type = isCatch ? catchEventNames.get(key) : eventNames.get(key);
              if (boundEventTypes.has(type)) { failed = true; return undefined; }
              boundEventTypes.add(type);
              const slot = `e${events.length + pendingEvents.length}`;
              pendingEvents.push([slot, source]);
              attrs.push(`data-sm-${type}="{{${slot}}}"`);
              if (!hasRowIdx) { attrs.push('data-sm-idx="{{index}}"'); hasRowIdx = true; }
              attrs.push(`${isCatch ? 'catch' : 'bind'}${type}="__sm_event"`);
              continue;
            }
            if (!isValidFastAttr(key)) { failed = true; return undefined; }
            if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
              const value = literal(attr.initializer);
              if (value.includes('{{')) { failed = true; return undefined; }
              attrs.push(`${key}="${xml(value)}"`);
            } else if (isStaticTrueAttr(attr)) {
              attrs.push(key);
            } else {
              const source = attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression;
              const column = columnOf(source, 'attr');
              if (!column) return undefined;
              attrs.push(`${key}="{{__smc${column.id}}}"`);
            }
          }
          const inner = ts.isJsxElement(child) ? child.children.map(emitTuple) : [];
          if (inner.some(part => part === undefined)) return undefined;
          let bodyOut = '';
          for (const part of inner) {
            if (!part) continue;
            if (bodyOut.endsWith('{') && part.startsWith('{')) { failed = true; return undefined; }
            bodyOut += part;
          }
          const open = `<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`;
          return ts.isJsxSelfClosingElement(child) ? open.replace(/>$/, '/>') : `${open}${bodyOut}</${tag}>`;
        };
        const markup = emitTuple(body);
        if (failed || !markup || !columns.length) return;
        const localEvents = pendingEvents.map(([slot, source]) => {
          const ev = id('__sm_ev'), handler = id('__sm_h');
          const check = f.createBinaryExpression(
            f.createBinaryExpression(handler, f.createToken(ts.SyntaxKind.ExclamationEqualsToken), f.createNull()),
            f.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
            f.createBinaryExpression(f.createTypeOfExpression(handler),
              f.createToken(ts.SyntaxKind.ExclamationEqualsEqualsToken), str('function')));
          const factory = f.createArrowFunction(undefined, undefined, [
            f.createParameterDeclaration(undefined, undefined, id(param)),
            f.createParameterDeclaration(undefined, undefined, ev),
          ], undefined, f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), f.createBlock([
            f.createVariableStatement(undefined, f.createVariableDeclarationList([
              f.createVariableDeclaration(handler, undefined, undefined, expression(source)),
            ], ts.NodeFlags.Const)),
            f.createIfStatement(check, f.createThrowStatement(f.createNewExpression(id('TypeError'), undefined,
              [str('TSX event handlers must be functions')]))),
            f.createReturnStatement(f.createConditionalExpression(
              f.createBinaryExpression(handler, f.createToken(ts.SyntaxKind.EqualsEqualsToken), f.createNull()),
              f.createToken(ts.SyntaxKind.QuestionToken), id('undefined'),
              f.createToken(ts.SyntaxKind.ColonToken), f.createCallExpression(handler, undefined, [ev]))),
          ], true));
          return [slot, arrow(factory)];
        });
        return { each, param, columns, markup, localEvents, external };
      }
      /** `<Show>` whose branches are literal native trees is wx:if / wx:else. No template dispatch. */
      function staticMarkup(node) {
        if (ts.isJsxText(node)) {
          const value = jsxText(node);
          if (value.includes('{{')) return;
          return xml(value);
        }
        if (ts.isJsxExpression(node)) return node.expression ? undefined : '';
        if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) return;
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tag = opening.tagName.getText(file);
        if (!nativeTags.has(tag) || isComponent(opening.tagName)) return;
        const attrs = [], seenAttrs = new Set();
        for (const attr of opening.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) return;
          const name = attr.name.getText(file);
          if (seenAttrs.has(name) || !isValidFastAttr(name)) return;
          seenAttrs.add(name);
          if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
            const value = literal(attr.initializer);
            if (value.includes('{{')) return;
            attrs.push(`${name}="${xml(value)}"`);
          } else if (isStaticTrueAttr(attr)) {
            attrs.push(name);
          } else return;
        }
        const inner = ts.isJsxElement(node) ? node.children.map(staticMarkup) : [];
        if (inner.some(part => part === undefined)) return;
        let bodyOut = '';
        for (const part of inner) {
          if (!part) continue;
          if (bodyOut.endsWith('{') && part.startsWith('{')) return;
          bodyOut += part;
        }
        const open = `<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`;
        return ts.isJsxSelfClosingElement(node) ? open.replace(/>$/, '/>') : `${open}${bodyOut}</${tag}>`;
      }
      function staticShow(node) {
        if (!ts.isJsxElement(node) || !isSpecial(node.openingElement.tagName, 'Show')) return;
        let when, fallback;
        const seenProps = new Set();
        for (const attr of node.openingElement.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) return;
          const name = attr.name.getText(file);
          if (seenProps.has(name)) return;
          seenProps.add(name);
          if (name === 'when') {
            if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) return;
            when = attr.initializer.expression;
          } else if (name === 'fallback') {
            const init = attr.initializer;
            if (!init || !ts.isJsxExpression(init) || !init.expression) return;
            let expr = init.expression;
            while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
            fallback = staticMarkup(expr);
            if (fallback === undefined) return;
          } else return;
        }
        if (!when) return;
        const parts = meaningfulChildren(node).map(staticMarkup);
        if (!parts.length || parts.some(part => !part)) return;
        let truthBody = '';
        for (const part of parts) {
          if (truthBody.endsWith('{') && part.startsWith('{')) return;
          truthBody += part;
        }
        const slot = `v${bindings.length}`;
        bindings.push([slot, arrow(f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, f.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, expression(when))))]);
        const truth = `<block wx:if="{{${slot}}}">${truthBody}</block>`;
        return fallback === undefined ? truth : `${truth}<block wx:else>${fallback}</block>`;
      }
      function emitVirtualFor(node) {
        needsVirtual = true;
        if (!ts.isJsxElement(node)) fail(node, 'VirtualFor needs a row body');
        const opening = node.openingElement;
        let each, itemHeight, viewport, overscan = 3;
        const numberOf = attr => {
          const init = attr.initializer;
          if (!init || !ts.isJsxExpression(init) || !init.expression || !ts.isNumericLiteral(init.expression)) return;
          const value = Number(init.expression.text);
          return Number.isFinite(value) ? value : undefined;
        };
        const seenProps = new Set();
        for (const attr of opening.attributes.properties) {
          if (!ts.isJsxAttribute(attr)) fail(attr, 'VirtualFor does not take a spread');
          const name = attr.name.getText(file);
          if (seenProps.has(name)) fail(attr, `Duplicate prop: ${name}`);
          seenProps.add(name);
          if (name === 'each') {
            if (!attr.initializer || !ts.isJsxExpression(attr.initializer) || !attr.initializer.expression) {
              fail(attr, 'VirtualFor each needs an expression');
            }
            each = attr.initializer.expression;
          } else if (name === 'itemHeight') {
            itemHeight = numberOf(attr);
            if (!(itemHeight > 0)) fail(attr, 'VirtualFor itemHeight must be a positive numeric literal');
          } else if (name === 'height') {
            viewport = numberOf(attr);
            if (!(viewport > 0)) fail(attr, 'VirtualFor height must be a positive numeric literal');
          } else if (name === 'overscan') {
            overscan = numberOf(attr);
            if (!(overscan >= 0)) fail(attr, 'VirtualFor overscan must be a non-negative numeric literal');
          } else fail(attr, `Unsupported VirtualFor prop: ${name}`);
        }
        if (!each || itemHeight === undefined || viewport === undefined) fail(opening, 'VirtualFor needs each, itemHeight and height');
        const content = meaningfulChildren(node);
        const callback = content.length === 1 && ts.isJsxExpression(content[0]) && content[0].expression;
        if (!callback || !ts.isArrowFunction(callback) || callback.parameters.length !== 1
          || callback.parameters[0].dotDotDotToken || !ts.isIdentifier(callback.parameters[0].name)) {
          fail(node, 'VirtualFor needs one row arrow');
        }
        const param = callback.parameters[0].name.text;
        let body = callback.body;
        while (ts.isParenthesizedExpression(body)) body = body.expression;
        const columns = [];
        const columnAt = new Map();
        let external = false;
        let failed = false;
        const columnOf = (expr, kind) => {
          if (failed || !expr) { failed = true; return undefined; }
          const analysis = analyzeRowExpression(expr, param);
          if (!analysis) { failed = true; return undefined; }
          if (analysis.external) external = true;
          const key = expr.getText(file);
          let column = columnAt.get(key);
          if (!column) {
            column = { id: columns.length, expr, text: false, attr: false, directId: directRowId(expr, param) };
            columnAt.set(key, column);
            columns.push(column);
          }
          if (kind === 'text') column.text = true; else column.attr = true;
          return column;
        };
        const emitRow = child => {
          if (ts.isJsxText(child)) {
            const value = jsxText(child);
            if (value.includes('{{')) { failed = true; return undefined; }
            return xml(value);
          }
          if (ts.isJsxExpression(child)) {
            if (!child.expression) return '';
            const column = columnOf(child.expression, 'text');
            if (!column) return undefined;
            return `{{__smvt${column.id}}}`;
          }
          if (!ts.isJsxElement(child) && !ts.isJsxSelfClosingElement(child)) { failed = true; return undefined; }
          const childOpening = ts.isJsxElement(child) ? child.openingElement : child;
          const childTag = childOpening.tagName.getText(file);
          if (!nativeTags.has(childTag) || isComponent(childOpening.tagName)) { failed = true; return undefined; }
          const attrs = [], seenAttrs = new Set();
          for (const attr of childOpening.attributes.properties) {
            if (!ts.isJsxAttribute(attr)) { failed = true; return undefined; }
            const key = attr.name.getText(file);
            if (seenAttrs.has(key)) fail(attr, `Duplicate attribute: ${key}`);
            seenAttrs.add(key);
            if (['ref', 'children', 'key'].includes(key)) fail(attr, `Unsupported attribute: ${key}`);
            if (!isValidFastAttr(key)) { failed = true; return undefined; }
            if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
              const value = literal(attr.initializer);
              if (value.includes('{{')) { failed = true; return undefined; }
              attrs.push(`${key}="${xml(value)}"`);
            } else if (isStaticTrueAttr(attr)) {
              attrs.push(key);
            } else {
              const source = attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression;
              const column = columnOf(source, 'attr');
              if (!column) return undefined;
              attrs.push(`${key}="{{__smva${column.id}}}"`);
            }
          }
          const inner = ts.isJsxElement(child) ? child.children.map(emitRow) : [];
          if (inner.some(part => part === undefined)) return undefined;
          let bodyOut = '';
          for (const part of inner) {
            if (!part) continue;
            if (bodyOut.endsWith('{') && part.startsWith('{')) {
              const braceSlot = `v${bindings.length}`;
              bindings.push([braceSlot, arrow(str('{'))]);
              bodyOut = bodyOut.slice(0, -1) + `{{${braceSlot}}}`;
            }
            bodyOut += part;
          }
          const open = `<${childTag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>`;
          return ts.isJsxSelfClosingElement(child) ? open.replace(/>$/, '/>') : `${open}${bodyOut}</${childTag}>`;
        };
        const rawMarkup = emitRow(body);
        if (failed || !rawMarkup || !columns.length) fail(node, 'VirtualFor row must be a fixed native tree of row expressions');
        const itemSlot = column => `item[${columns.indexOf(column) + 1}]`;
        const markup = rawMarkup
          .replace(/__smvt(\d+)/g, (_, index) => {
            const column = columns[Number(index)];
            const slot = itemSlot(column);
            return column.attr
              ? `(${slot} === true || ${slot} === false || ${slot} == null ? '' : ${slot})`
              : slot;
          })
          .replace(/__smva(\d+)/g, (_, index) => itemSlot(columns[Number(index)]));
        const keyColumn = columns.find(column => column.directId) ?? columns[0];
        let source = each;
        while (ts.isParenthesizedExpression(source)) source = source.expression;
        const listSource = ts.isCallExpression(source) && !source.arguments.length && !source.questionDotToken
          && ts.isPropertyAccessExpression(source.expression) && !source.expression.questionDotToken
          && source.expression.name.text === 'rows' ? source.expression.expression : undefined;
        const serial = bindings.length;
        const scroll = id(`__sm_scroll_${serial}`);
        const setScroll = id(`__sm_setScroll_${serial}`);
        const win = id(`__sm_win_${serial}`);
        const row = id(param);
        const arrowToken = f.createToken(ts.SyntaxKind.EqualsGreaterThanToken);
        const fn = body => f.createArrowFunction(undefined, undefined, [], undefined, arrowToken, body);
        const textCell = expr => {
          const value = id('__sm_v');
          const blank = f.createArrowFunction(undefined, undefined,
            [f.createParameterDeclaration(undefined, undefined, value)], undefined, arrowToken,
            f.createConditionalExpression(
              f.createBinaryExpression(
                f.createBinaryExpression(f.createTypeOfExpression(value),
                  f.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), str('boolean')),
                f.createToken(ts.SyntaxKind.BarBarToken),
                f.createBinaryExpression(value, f.createToken(ts.SyntaxKind.EqualsEqualsToken), id('null'))),
              f.createToken(ts.SyntaxKind.QuestionToken), str(''),
              f.createToken(ts.SyntaxKind.ColonToken), value));
          return f.createCallExpression(blank, undefined, [expr]);
        };
        const cells = [keyColumn.expr, ...columns.map(column =>
          column.text && !column.attr ? textCell(column.expr) : column.expr)];
        const useListChanges = Boolean(listSource);
        const sourceHolder = useListChanges ? id(`__sm_vsrc_${serial}`) : undefined;
        const readItems = fn(useListChanges
          ? f.createCallExpression(id('__sm_listRows'), undefined, [sourceHolder])
          : listSource
            ? f.createCallExpression(id('__sm_listRows'), undefined, [expression(listSource)])
            : expression(each));
        const readChanges = useListChanges
          ? f.createCallExpression(id('__sm_listChanges'), undefined, [
            fn(f.createBinaryExpression(sourceHolder, f.createToken(ts.SyntaxKind.EqualsToken), expression(listSource))),
          ])
          : f.createVoidExpression(f.createNumericLiteral('0'));
        if (sourceHolder) {
          propDeclarations.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([
            f.createVariableDeclaration(sourceHolder, undefined, undefined, undefined),
          ], ts.NodeFlags.Let)));
        }
        propDeclarations.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([
          f.createVariableDeclaration(f.createArrayBindingPattern([
            f.createBindingElement(undefined, undefined, scroll),
            f.createBindingElement(undefined, undefined, setScroll),
          ]), undefined, undefined, f.createCallExpression(id('__sm_createSignal'), undefined, [f.createNumericLiteral('0')])),
        ], ts.NodeFlags.Const)));
        propDeclarations.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([
          f.createVariableDeclaration(win, undefined, undefined, f.createCallExpression(id('__sm_bindVirtualWindow'), undefined, [
            readItems, readChanges, scroll,
            f.createObjectLiteralExpression([
              f.createPropertyAssignment('itemHeight', f.createNumericLiteral(String(itemHeight))),
              f.createPropertyAssignment('viewport', f.createNumericLiteral(String(viewport))),
              f.createPropertyAssignment('overscan', f.createNumericLiteral(String(overscan))),
              ...(external ? [f.createPropertyAssignment('external', f.createTrue())] : []),
            ], true),
            f.createArrowFunction(undefined, undefined, [f.createParameterDeclaration(undefined, undefined, row)], undefined, arrowToken,
              f.createArrayLiteralExpression(cells)),
          ])),
        ], ts.NodeFlags.Const)));
        const rowsSlot = `v${bindings.length}`;
        bindings.push([rowsSlot, fn(f.createCallExpression(f.createPropertyAccessExpression(win, 'rows'), undefined, []))]);
        tupleLists.push([rowsSlot, f.createTrue()]);
        const padTop = `v${bindings.length}`;
        bindings.push([padTop, fn(f.createCallExpression(f.createPropertyAccessExpression(win, 'padTop'), undefined, []))]);
        const padBottom = `v${bindings.length}`;
        bindings.push([padBottom, fn(f.createCallExpression(f.createPropertyAccessExpression(win, 'padBottom'), undefined, []))]);
        const eventSlot = `e${events.length}`;
        events.push([eventSlot, fn(f.createArrowFunction(undefined, undefined, [
          f.createParameterDeclaration(undefined, undefined, id('event')),
        ], undefined, arrowToken, f.createCallExpression(setScroll, undefined, [
          f.createBinaryExpression(
            f.createPrefixUnaryExpression(ts.SyntaxKind.PlusToken,
              f.createPropertyAccessExpression(f.createPropertyAccessExpression(id('event'), 'detail'), 'scrollTop')),
            f.createToken(ts.SyntaxKind.BarBarToken), f.createNumericLiteral('0')),
        ])))]);
        return `<scroll-view scroll-y="true" style="height: ${viewport}px" data-sm-scroll="{{${eventSlot}}}" bindscroll="__sm_event"><view style="padding-top: {{${padTop}}}px; padding-bottom: {{${padBottom}}}px"><block wx:for="{{${rowsSlot}}}" wx:for-item="item" wx:key="0">${markup}</block></view></scroll-view>`;
      }
      const flattenChildren = list => {
        const flat = [];
        for (const item of list) {
          if (ts.isJsxFragment(item)) {
            loweredMultiChildren.add(item);
            flat.push(...flattenChildren(item.children));
          } else flat.push(item);
        }
        return flat;
      };
      const emitChildren = list => {
        let out = '';
        for (const item of flattenChildren(list)) {
          const part = emit(item);
          if (!part) continue;
          if (out.endsWith('{') && part.startsWith('{')) {
            const braceSlot = `v${bindings.length}`;
            bindings.push([braceSlot, arrow(str('{'))]);
            out = out.slice(0, -1) + `{{${braceSlot}}}`;
          }
          out += part;
        }
        return out;
      };
      function emit(node) {
        if (ts.isJsxText(node)) {
          // JSX's newline indentation is formatting; same-line spaces survive.
          const value = jsxText(node);
          if (value.includes('{{')) fail(node, 'Literal WXML delimiters must be passed through a text expression');
          return xml(value);
        }
        if (ts.isJsxExpression(node)) {
          if (!node.expression) return '';
          const nativePath = nativeTextPath(node.expression);
          if (nativePath) {
            const slot = `n${nativeText.length + nativeAttrs.length}`;
            nativeText.push([slot, arrow(expression(node.expression))]);
            // False/null/undefined already fall through to blank; preserve numeric zero.
            return `{{${slot} ? ${slot}.v : (${nativePath} === true ? '' : (${nativePath} || (${nativePath} === 0 ? 0 : '')))}}`;
          }
          const unwrapped = unwrapExpr(node.expression);
          if ((ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped))
            && !unwrapped.text.includes('{{')) {
            return xml(unwrapped.text);
          }
          if (ts.isNumericLiteral(unwrapped) && Number.isFinite(Number(unwrapped.text))) {
            return xml(String(Number(unwrapped.text)));
          }
          if (isGuaranteedStringOrNumber(node.expression)) {
            const slot = `v${bindings.length}`;
            bindings.push([slot, arrow(expression(node.expression))]);
            return `{{${slot}}}`;
          }
          return child(arrow(expression(node.expression)));
        }
        if (ts.isJsxFragment(node)) { loweredMultiChildren.add(node); return emitChildren(node.children); }
        if (!ts.isJsxElement(node) && !ts.isJsxSelfClosingElement(node)) fail(node, 'Unsupported JSX child');
        const opening = ts.isJsxElement(node) ? node.openingElement : node;
        const tag = opening.tagName.getText(file);
        if (isComponent(opening.tagName)) {
          if (isSpecial(opening.tagName, 'VirtualFor')) { loweredLists.add(node); return emitVirtualFor(node); }
          const loweredShow = staticShow(node);
          if (loweredShow) { loweredMultiChildren.add(node); return loweredShow; }
          const column = textColumn(node);
          if (column) {
            loweredLists.add(node);
            const slot = `v${bindings.length}`;
            const list = id('__sm_list');
            const mapped = f.createCallExpression(f.createPropertyAccessExpression(list, 'map'), undefined, [
              f.createArrowFunction(undefined, undefined, [
                f.createParameterDeclaration(undefined, undefined, id(column.param)),
              ], undefined, f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), expression(column.expr)),
            ]);
            bindings.push([slot, f.createArrowFunction(undefined, undefined, [], undefined,
              f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), f.createBlock([
                f.createVariableStatement(undefined, f.createVariableDeclarationList([
                  f.createVariableDeclaration(list, undefined, undefined, expression(column.each)),
                ], ts.NodeFlags.Const)),
                f.createReturnStatement(f.createConditionalExpression(
                  f.createCallExpression(f.createPropertyAccessExpression(id('Array'), 'isArray'), undefined, [list]),
                  f.createToken(ts.SyntaxKind.QuestionToken), mapped,
                  f.createToken(ts.SyntaxKind.ColonToken), f.createArrayLiteralExpression())),
              ], true))]);
            scalarLists.push([slot, f.createTrue()]);
            const attrs = column.attrs.length ? ` ${column.attrs.join(' ')}` : '';
            return `<text wx:for="{{${slot}}}" wx:for-item="item"${attrs}>{{item}}</text>`;
          }
          const tuples = tupleFor(node);
          if (tuples) {
            loweredLists.add(node);
            needsIndexed = true;
            const idColumn = tuples.columns.find(column => column.directId);
            const ordered = idColumn ? [idColumn, ...tuples.columns.filter(column => column !== idColumn)] : tuples.columns.slice();
            const base = bindings.length;
            const slots = ordered.map((_, index) => `v${base + index}`);
            const slotOf = new Map(ordered.map((column, index) => [column, slots[index]]));
            const markup = tuples.markup
              .replace(/__smt(\d+)/g, (_, index) => {
                const column = tuples.columns[Number(index)];
                const slot = slotOf.get(column);
                return column.attr
                  ? `(${slot}[index] === true || ${slot}[index] === false || ${slot}[index] == null ? '' : ${slot}[index])`
                  : `${slot}[index]`;
              })
              .replace(/__smc(\d+)/g, (_, index) => `${slotOf.get(tuples.columns[Number(index)])}[index]`);
            let textMaskExpr;
            if (ordered.length <= 31) {
              let textMask = 0;
              ordered.forEach((column, index) => {
                if (column.text && !column.attr) textMask |= 1 << index;
              });
              textMaskExpr = f.createNumericLiteral(String(textMask));
            } else {
              const words = new Array(Math.ceil(ordered.length / 32)).fill(0);
              ordered.forEach((column, index) => {
                if (column.text && !column.attr) words[index >>> 5] |= 1 << (index & 31);
              });
              textMaskExpr = f.createArrayLiteralExpression(words.map(word => f.createNumericLiteral(String(word >>> 0))));
            }
            const list = id('__sm_list');
            const row = id(tuples.param);
            const cells = f.createArrayLiteralExpression(ordered.map(column => column.expr));
            const mapper = f.createArrowFunction(undefined, undefined, [
              f.createParameterDeclaration(undefined, undefined, row),
            ], undefined, f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), cells);
            let each = tuples.each;
            while (ts.isParenthesizedExpression(each)) each = each.expression;
            const listSource = ts.isCallExpression(each) && !each.arguments.length && !each.questionDotToken
              && ts.isPropertyAccessExpression(each.expression) && !each.expression.questionDotToken
              && each.expression.name.text === 'rows' ? each.expression.expression : undefined;
            const packedCall = (dirty, rows) => f.createCallExpression(id('__sm_projectColumns'), undefined, [
              id('__sm_prev'), dirty, rows, mapper,
              f.createNumericLiteral(String(ordered.length)), textMaskExpr,
            ]);
            const read = listSource
              ? f.createCallExpression(f.createArrowFunction(undefined, undefined, [], undefined,
                f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), f.createBlock([
                  f.createVariableStatement(undefined, f.createVariableDeclarationList([
                    f.createVariableDeclaration(id('__sm_prev'), undefined, undefined, f.createArrayLiteralExpression()),
                    f.createVariableDeclaration(id('__sm_src'), undefined, undefined, undefined),
                    f.createVariableDeclaration(id('__sm_read'), undefined, undefined,
                      f.createCallExpression(id('__sm_listChanges'), undefined, [arrow(id('__sm_src'))])),
                  ], ts.NodeFlags.Let)),
                  f.createReturnStatement(f.createArrowFunction(undefined, undefined, [], undefined,
                    f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), f.createBlock([
                      f.createExpressionStatement(f.createBinaryExpression(id('__sm_src'),
                        f.createToken(ts.SyntaxKind.EqualsToken), expression(listSource))),
                      f.createVariableStatement(undefined, f.createVariableDeclarationList([
                        f.createVariableDeclaration(id('__sm_dirty'), undefined, undefined,
                          f.createCallExpression(id('__sm_read'), undefined, [])),
                      ], ts.NodeFlags.Const)),
                      f.createVariableStatement(undefined, f.createVariableDeclarationList([
                        f.createVariableDeclaration(id('__sm_packed'), undefined, undefined, packedCall(
                          tuples.external ? f.createNull() : id('__sm_dirty'),
                          f.createCallExpression(id('__sm_listRows'), undefined, [id('__sm_src')]),
                        )),
                      ], ts.NodeFlags.Const)),
                      f.createExpressionStatement(f.createBinaryExpression(id('__sm_prev'),
                        f.createToken(ts.SyntaxKind.EqualsToken),
                        f.createPropertyAccessExpression(id('__sm_packed'), 'columns'))),
                      f.createReturnStatement(id('__sm_packed')),
                    ], true))),
                ], true)), undefined, [])
              : f.createCallExpression(f.createArrowFunction(undefined, undefined, [], undefined,
                f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), f.createBlock([
                  f.createVariableStatement(undefined, f.createVariableDeclarationList([
                    f.createVariableDeclaration(id('__sm_prev'), undefined, undefined, f.createArrayLiteralExpression()),
                  ], ts.NodeFlags.Let)),
                  f.createReturnStatement(f.createArrowFunction(undefined, undefined, [], undefined,
                    f.createToken(ts.SyntaxKind.EqualsGreaterThanToken), f.createBlock([
                      f.createVariableStatement(undefined, f.createVariableDeclarationList([
                        f.createVariableDeclaration(list, undefined, undefined, expression(tuples.each)),
                        f.createVariableDeclaration(id('__sm_packed'), undefined, undefined, f.createConditionalExpression(
                          f.createCallExpression(f.createPropertyAccessExpression(id('Array'), 'isArray'), undefined, [list]),
                          f.createToken(ts.SyntaxKind.QuestionToken), packedCall(f.createNull(), list),
                          f.createToken(ts.SyntaxKind.ColonToken), packedCall(f.createNull(), f.createArrayLiteralExpression()))),
                      ], ts.NodeFlags.Const)),
                      f.createExpressionStatement(f.createBinaryExpression(id('__sm_prev'),
                        f.createToken(ts.SyntaxKind.EqualsToken),
                        f.createPropertyAccessExpression(id('__sm_packed'), 'columns'))),
                      f.createReturnStatement(id('__sm_packed')),
                    ], true))),
                ], true)), undefined, []);
            bindings.push([slots[0], read]);
            tupleLists.push([slots[0], f.createNumericLiteral(String(ordered.length))]);
            for (let index = 1; index < slots.length; index++) {
              bindings.push([slots[index], arrow(f.createNumericLiteral('0'))]);
              tupleLists.push([slots[index], f.createNumericLiteral('0')]);
            }
            for (const [eventSlot] of tuples.localEvents) tupleEvents.push([eventSlot, str(slots[0])]);
            events.push(...tuples.localEvents);
            const rowKey = idColumn ? '*this' : 'index';
            return `<block wx:for="{{${slots[0]}}}" wx:for-item="item" wx:for-index="index" wx:key="${rowKey}">${markup}</block>`;
          }
          const value = logicalComponent(node);
          const inline = nativeForBody(node, value);
          if (inline?.key !== undefined) {
            loweredLists.add(node);
            // Stateless keyed rows need no Solid row: the list is one binding whose
            // rows WXML keys by their own field and passes whole as `item`.
            const slot = `v${bindings.length}`;
            bindings.push([slot, arrow(attributeValue(inline.each))]);
            keyedRows.push([slot, str(inline.key)]);
            const clearIdx = templateIndexByName.get(inline.name);
            if (clearIdx !== undefined) { templates[clearIdx] = ''; templateDefs[clearIdx] = null; }
            return `<block wx:for="{{${slot}}}" wx:key="${inline.key}">${inline.body.replace('{{v0}}', '{{item}}')}</block>`;
          }
          if (inline !== undefined) loweredLists.add(node);
          return child(value, inline);
        }
        const custom = Object.hasOwn(nativeComponents, tag);
        if (custom) usedNativeComponents.add(tag);
        if (!nativeTags.has(tag) && !custom && !(allowSlots && tag === 'slot')) fail(opening, `Unsupported native tag: ${tag}`);
        const eventInfo = key => {
          if (eventNames.has(key)) return { isCatch: false, type: eventNames.get(key) };
          if (catchEventNames.has(key)) return { isCatch: true, type: catchEventNames.get(key) };
          if (custom && customBindEvent.test(key)) return { isCatch: false, type: key.slice(2).toLowerCase() };
          if (custom && customCatchEvent.test(key)) return { isCatch: true, type: key.slice(5).toLowerCase() };
          return undefined;
        };
        const attrs = [], names = new Set(), boundEventTypes = new Set();
        let attributes = opening.attributes.properties;
        const hasSpread = attributes.some(ts.isJsxSpreadAttribute);
        if (hasSpread) {
          const sources = [], entries = [], keys = new Set(), explicitEvents = new Map();
          const append = () => { if (entries.length) sources.push(getters(entries.splice(0))); };
          for (const attr of attributes) {
            if (ts.isJsxSpreadAttribute(attr)) {
              append();
              const spreadKeys = nativeSpreadKeys(attr);
              spreadKeys.forEach(key => keys.add(key));
              sources.push(f.createCallExpression(id('__sm_nativeProps'), undefined,
                [arrow(expression(attr.expression)), f.createArrayLiteralExpression(spreadKeys.map(str))]));
            } else {
              const key = attr.name.getText(file);
              if (names.has(key)) fail(attr, `Duplicate attribute: ${key}`);
              const info = eventInfo(key);
              if (info) {
                if (!attr.initializer || !ts.isJsxExpression(attr.initializer)) fail(attr, 'An event requires a function expression');
                if (explicitEvents.has(info.type)) fail(attr, `Duplicate event handler for ${info.type}`);
                explicitEvents.set(info.type, key);
                // A later explicit event attribute selects bind vs catch for this event type,
                // overriding any opposite-mode key introduced by earlier spreads.
                for (const existing of [...keys]) {
                  if (existing !== key && eventInfo(existing)?.type === info.type) keys.delete(existing);
                }
              }
              names.add(key); keys.add(key); entries.push([key, attributeValue(attr)]);
            }
          }
          append(); names.clear();
          const props = id(`__sm_props_${propDeclarations.length}`);
          // One lazy merged object is shared by every binding on this node.
          propDeclarations.push(f.createVariableStatement(undefined, f.createVariableDeclarationList([
            f.createVariableDeclaration(props, undefined, undefined,
              f.createCallExpression(id('__sm_merge'), undefined, sources)),
          ], ts.NodeFlags.Const)));
          attributes = [...keys].map(key => ts.setTextRange(f.createJsxAttribute(str(key), f.createJsxExpression(undefined,
            f.createElementAccessExpression(props, str(key)))), opening));
        }
        for (const attr of attributes) {
          const key = ts.isStringLiteral(attr.name) ? attr.name.text : attr.name.getText(file);
          if (names.has(key)) fail(attr, `Duplicate attribute: ${key}`);
          names.add(key);
          const info = eventInfo(key);
          if (!info?.isCatch && (key.startsWith('data-sm-') || key.startsWith('wx:') || /^(bind|catch|capture-)/.test(key))) {
            fail(attr, 'Use JSX events and Solid control flow; native directives/internal datasets are reserved');
          }
          if (info) {
            if (!attr.initializer || !ts.isJsxExpression(attr.initializer)) fail(attr, 'An event requires a function expression');
            const { isCatch, type } = info;
            if (boundEventTypes.has(type)) {
              fail(attr, hasSpread
                ? `Duplicate event handler for ${type}: WXML cannot mix on* and catch* for the same event in a native spread; narrow the spread type (for example Pick<ComponentProps<'${tag}'>, ...>)`
                : `Duplicate event handler for ${type}`);
            }
            boundEventTypes.add(type);
            const slot = `e${events.length}`;
            events.push([slot, arrow(attributeValue(attr))]);
            attrs.push(`data-sm-${type}="{{${slot}}}"`, `${isCatch ? 'catch' : 'bind'}${type}="__sm_event"`);
          } else {
            if (key.startsWith('on') || ['ref', 'children', 'key'].includes(key)) fail(attr, `Unsupported attribute: ${key}`);
            if (!/^[a-z][a-z0-9-]*$/.test(key)) fail(attr, 'Native attributes use lowercase names');
            if (attr.initializer && ts.isStringLiteral(attr.initializer)) {
              const value = literal(attr.initializer);
              if (value.includes('{{')) fail(attr, 'Literal WXML delimiters must use an expression');
              attrs.push(`${key}="${xml(value)}"`);
            } else if (isStaticTrueAttr(attr)) {
              attrs.push(key);
            } else {
              const source = attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression;
              const lowered = component && source && source.pos >= 0 && wxmlExpression(source, state);
              if (lowered) {
                // WXML evaluates the expression; the renderer only overrides a failed read.
                const slot = `n${nativeText.length + nativeAttrs.length}`;
                nativeAttrs.push([slot, arrow(attributeValue(attr))]);
                attrs.push(`${key}="{{${slot} ? ${slot}.v : (${lowered})}}"`);
              } else {
                const slot = `v${bindings.length}`;
                bindings.push([slot, arrow(attributeValue(attr))]);
                attrs.push(`${key}="{{${slot}}}"`);
              }
            }
          }
        }
        return `<${tag}${attrs.length ? ` ${attrs.join(' ')}` : ''}>${emitChildren(childrenOf(node))}</${tag}>`;
      }
      const propDeclarations = [];
      const body = emitChildren(nodes);
      templates[position] = `<template name="${name}">${body}</template>`;
      templateDefs[position] = { name, body };
      if (state) eager = !bindings.length && !children.length && !propDeclarations.length;
      const optional = [object(nativeText), object(nativeLists), object(nativeAttrs),
        object([...state ?? []].map(([key, accessor]) => [key, id(accessor)])), object(keyedRows), object(scalarLists), object(tupleLists),
        object(tupleEvents)];
      const used = [nativeText.length, nativeLists.length, nativeAttrs.length, state?.size, keyedRows.length, scalarLists.length, tupleLists.length, tupleEvents.length].findLastIndex(Boolean) + 1;
      const value = f.createCallExpression(id('__sm_template'), undefined,
        [str(name), object(bindings), object(events), object(children), ...optional.slice(0, used)]);
      return propDeclarations.length ? f.createCallExpression(arrow(f.createBlock([
        ...propDeclarations, f.createReturnStatement(value),
      ], true)), undefined, []) : value;
    }
    return sourceFile => {
      initSourceFile(sourceFile);
      return ts.visitNode(sourceFile, visit);
    };
  };
  {
    const emitted = ts.transpileModule(source, { fileName: filename, reportDiagnostics: true,
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, sourceMap: sourcemap, inlineSources: sourcemap },
      transformers: { before: [transformer] } });
    if (!file && emitted.diagnostics?.length) {
      const diagnostic = emitted.diagnostics[0];
      const fallbackFile = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      throw new CompileError(fallbackFile, { getStart: () => diagnostic.start ?? 0 },
        ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    }
    if ((page || component) && !defaultName) fail(file, 'A page/component must default-export a function component');
    const listHelpers = needsIndexed || needsVirtual ? ', listRows as __sm_listRows, listChanges as __sm_listChanges' : '';
    const header = `import { template as __sm_template, nativeProps as __sm_nativeProps${needsIndexed ? ', projectColumns as __sm_projectColumns' : ''}${needsVirtual ? ', bindVirtualWindow as __sm_bindVirtualWindow' : ''}${listHelpers}${page ? ', mountPage as __sm_mountPage' : ''}${component ? ', mountComponent as __sm_mountComponent' : ''} } from '@solid-mini/solid-mini/renderer';\n` +
      (needsVirtual ? `import { createSignal as __sm_createSignal } from '@solid-mini/solid-mini';\n` : '') +
      `import { createComponent as __sm_createComponent, merge as __sm_merge } from 'solid-js';\n`;
    let map;
    let mapFooter = '';
    if (sourcemap && emitted.sourceMapText) {
      const headerLines = (header.match(/\n/g) ?? []).length;
      map = JSON.parse(emitted.sourceMapText);
      map.mappings = ';'.repeat(headerLines) + map.mappings;
      map.sourcesContent = [source];
      if (inlineSourceMap) {
        mapFooter = `\n//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString('base64')}\n`;
      }
    }
    const code = header + emitted.outputText.replace(/\/\/# sourceMappingURL=.*\n?$/, '')
      + (page ? `\n__sm_mountPage(${defaultName}${pageOptions ? `, ${pageOptions}` : ''});\n` : '')
      + (component ? `\n__sm_mountComponent(${defaultName}, ${componentOptions}${nativeRoot ? `, ${JSON.stringify(nativeRoot)}, ${JSON.stringify({ data: nativeState, eager })}` : ''});\n` : '')
      + mapFooter;
    if (!nativeRoot && (eager || Object.keys(nativeState).length)) fail(file, 'Internal error: native state requires a fixed root');
    const kept = templates.filter(Boolean); // An inlined keyed row left no template behind.
    const keptDefs = templateDefs.filter(Boolean);
    const recursion = extractModuleRecursion(file, { loweredLists, loweredMultiChildren, nativeTags, nativeComponents, allowSlots });
    return { code, templates: kept, templateDefs: keptDefs, map, wxml: kept.join('\n'), nativeRoot, nativeState, eager: !!nativeRoot && eager,
      entryTemplate, typeInputs: [...typeInputs], recursion, usedNativeComponents: [...usedNativeComponents] };
  }
}

/** Bundle the shared client runtime (`vendor/solid-mini.js`) via Rolldown. */
export async function buildRuntime({ outfile, minify = false, development = false, observe = false, exports: names }) {
  return bundleRuntime({
    outfile,
    packageRoot: root,
    conditions: runtimeConditions({ development, observe }),
    banner: RUNTIME_BANNER,
    minify,
    development,
    observe,
    exports: names,
  });
}

export function optionsSource(value, seen = new Set()) {
  if ([String, Number, Boolean, Array, Object].includes(value)) return value.name;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Component declarations must contain only finite JSON numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Component declarations cannot contain circular references');
    seen.add(value);
    try { return `[${value.map(item => optionsSource(item, seen)).join(',')}]`; }
    finally { seen.delete(value); }
  }
  if (value && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    if (seen.has(value)) throw new TypeError('Component declarations cannot contain circular references');
    seen.add(value);
    try {
      return `{${Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `${JSON.stringify(key)}:${optionsSource(item, seen)}`).join(',')}}`;
    } finally { seen.delete(value); }
  }
  throw new TypeError('Component declarations accept JSON values and String/Number/Boolean/Array/Object constructors');
}

export function reachableFrom(entry, inputGraph) {
  const visited = new Set();
  const queue = [entry];
  while (queue.length) {
    const current = queue.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    const nexts = inputGraph.get(current);
    if (nexts) for (const next of nexts) if (!visited.has(next)) queue.push(next);
  }
  return visited;
}

export async function prepareEntryFiles({
  entry, outdir, name = 'index', route, kind = 'page', properties = {}, jsonConfig = {},
  nativeComponents = {}, modules, specifierMap, nonTsxUsesRenderer = false, minify = false,
}) {
  await mkdir(outdir, { recursive: true });
  for (const [modPath, compiled] of modules) {
    for (const tag of compiled.usedNativeComponents ?? []) {
      if (!Object.hasOwn(nativeComponents, tag)) {
        throw new Error(`${modPath}: Unsupported native tag: ${tag}`);
      }
    }
  }
  const formatJson = value => (minify ? JSON.stringify(value) : JSON.stringify(value, null, 2) + '\n');
  const nativeData = kind === 'component'
    ? Object.keys(properties).map(key => {
      if (!/^[A-Za-z_$][\w$]*$/.test(key) || key === '__sm' || key.startsWith('__sm_') || ['__proto__', 'prototype', 'constructor'].includes(key)) {
        throw new TypeError(`Invalid native property: ${key}`);
      }
      return `__sm_p_${key}:${key}`;
    }).join(',') : '';
  const aliases = kind === 'component' ? Object.keys(properties).map(key => `__sm_p_${key}: __sm_p_${key}`).join(', ') : '';
  const compiledEntry = modules.get(entry);
  const rootTemplateText = compiledEntry.nativeRoot && compiledEntry.templates.find(text => text.startsWith(`<template name="${compiledEntry.nativeRoot}">`));
  const rootBody = rootTemplateText?.slice(rootTemplateText.indexOf('>') + 1, -'</template>'.length);
  // The fixed root has one instance per host: its event slots name themselves.
  const fixedRoot = rootBody === undefined ? undefined
    : scopedBody(rootBody, '__sm', [...Object.keys(properties), ...Object.keys(compiledEntry.nativeState)])
      .replace(/="\{\{__sm\.(e\d+)\}\}"/g, '="$1"');
  const rootInvocation = fixedRoot === undefined ? invocation('__sm', nativeData)
    : compiledEntry.eager ? fixedRoot : `<block wx:if="{{__sm.r}}">${fixedRoot}</block>`;
  const sortedModules = [...modules].sort(([a], [b]) => a.localeCompare(b));
  const moduleTemplateDefs = sortedModules.flatMap(([, compiled]) =>
    compiled.templateDefs ?? compiled.templates.map(parseTemplateDef));
  // Dynamic child template slots may select sm_text or sm_list; emit sm_recursive and
  // the custom-component trampoline only when static analysis finds a possible re-entry.
  const dynamicTemplates = moduleTemplateDefs.some(({ body }) => body.includes('<template is="{{')) || !compiledEntry.entryTemplate;
  const needsRecursive = dynamicTemplates && analyzeRecursion(modules, specifierMap, nonTsxUsesRenderer);
  const recursiveData = kind === 'component' && Object.keys(properties).length
    ? ` native="{{ {${Object.keys(properties).map(key => `${key}: __sm_p_${key}`).join(',')}} }}"` : '';
  const recursiveTemplate = `<template name="sm_recursive"><${recursiveTag} node="{{node}}"${recursiveData} bindsmrelay="__sm_relay"/></template>`;
  const builtInTemplates = dynamicTemplates
    ? (needsRecursive ? [textTemplate, listTemplate(aliases), recursiveTemplate] : [textTemplate, listTemplate(aliases)])
    : [];
  const recursiveDirectory = path.join(outdir, `${name}.recursive`);
  let recursiveRootInvocation;
  if (needsRecursive) {
    await mkdir(recursiveDirectory, { recursive: true });
    const recursiveComponents = Object.fromEntries(Object.entries(nativeComponents).map(([tag, target]) => [tag,
      target.startsWith('.') ? path.posix.join('..', target) : target]));
    const recursiveAliases = Object.keys(properties).map(key => `__sm_p_${key}: native.${key}`).join(', ');
    recursiveRootInvocation = `<block wx:if="{{node}}">${invocation('node', recursiveAliases)}</block>`;
    await writeFile(path.join(recursiveDirectory, 'index.json'), formatJson({ component: true,
      usingComponents: { ...recursiveComponents, [recursiveTag]: './index' } }));
    await writeFile(path.join(recursiveDirectory, 'index.js'), minify
      ? `Component({options:{virtualHost:true,styleIsolation:'shared'},properties:{node:{type:Object,value:null},native:{type:Object,value:null}},methods:{__sm_event(e){this.triggerEvent('smrelay',e)},__sm_relay(e){this.triggerEvent('smrelay',e.detail)}}});`
      : `Component({
  options: { virtualHost: true, styleIsolation: 'shared' },
  properties: { node: { type: Object, value: null }, native: { type: Object, value: null } },
  methods: {
    __sm_event(event) { this.triggerEvent('smrelay', event); },
    __sm_relay(event) { this.triggerEvent('smrelay', event.detail); }
  }
});\n`);
  } else {
    await rm(recursiveDirectory, { recursive: true, force: true });
  }
  await writeFile(path.join(outdir, `${name}.json`), formatJson({ ...jsonConfig,
    usingComponents: { ...nativeComponents, ...(needsRecursive ? { [recursiveTag]: `./${name}.recursive/index` } : {}) },
    ...(kind === 'component' ? { component: true } : {}) }));
  return {
    route: route ?? name,
    outdir,
    name,
    wxml: path.join(outdir, `${name}.wxml`),
    needsRecursive,
    builtInTemplates,
    moduleTemplates: moduleTemplateDefs,
    rootInvocation,
    recursiveDirectory,
    recursiveRootInvocation,
  };
}

export async function emitEntryFiles(options) {
  const entrySpec = await prepareEntryFiles(options);
  const minify = options.minify ?? false;
  const defs = [
    ...entrySpec.builtInTemplates,
    ...entrySpec.moduleTemplates.map(({ name, body }) => `<template name="${name}">${body}</template>`),
  ];
  const join = parts => {
    const raw = parts.filter(Boolean).join(minify ? '' : '\n');
    return minify ? minifyWxml(raw) : raw + '\n';
  };
  await writeFile(entrySpec.wxml, join([...defs, entrySpec.rootInvocation]));
  if (entrySpec.needsRecursive) {
    await writeFile(path.join(entrySpec.recursiveDirectory, 'index.wxml'), join([...defs, entrySpec.recursiveRootInvocation]));
  }
  return { wxml: entrySpec.wxml, needsRecursive: entrySpec.needsRecursive };
}

export async function buildComponent(options) {
  return buildPage({ ...options, kind: 'component' });
}

export async function buildPage({ entry, outdir, minify = false, sourcemap = !minify, development = false, observe = false, runtime,
  kind = 'page', properties = {}, options = {}, behaviors, externalClasses, relations,
  listenPageScroll, canShareToOthers, canShareToTimeline, config = {}, name = 'index',
  route, root: projectRoot, define, deferWxmlOptimize = false, deferWrite = false, context }) {
  const buildCtx = context ?? createBuildContext();
  entry = await buildCtx.canonicalPath(entry);
  outdir = path.resolve(outdir);
  if (path.extname(entry) !== '.tsx') throw new Error('The page entry must be a .tsx file');
  const conditions = runtimeConditions({ development, observe });
  if (!['page', 'component'].includes(kind)) throw new Error('Unknown build kind');
  validatePageSwitches({ listenPageScroll, canShareToOthers, canShareToTimeline, config }, kind);
  assertSafeConfigKeys(config, `${kind}.config`);
  assertSafeConfigKeys(properties, `${kind}.properties`);
  assertSafeConfigKeys(options, `${kind}.options`);
  validateComponentNativeOptions({ behaviors, externalClasses, relations }, kind);
  const validatedDefine = validateDefine(define, `${kind}.define`);
  const { flags: pageFlags, jsonConfig } = extractPageSwitches(
    { listenPageScroll, canShareToOthers, canShareToTimeline },
    config,
  );
  const vendor = runtime ?? { file: path.join(outdir, 'vendor/solid-mini.js'), inputs: [] };
  const runtimeFile = vendor.file;
  const runtimeImport = path.relative(outdir, runtimeFile).split(path.sep).join('/');
  const externalRuntime = runtimeImport.startsWith('.') ? runtimeImport : `./${runtimeImport}`;
  const pageOptions = kind === 'page' && Object.keys(pageFlags).length ? optionsSource(pageFlags) : '';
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
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Invalid output name');
  const output = path.join(outdir, `${name}.js`);
  const nativePropKeys = Object.keys(properties);
  const nativeComponentsKey = JSON.stringify(nativeComponents);

  const bundled = await bundleEntries({
    input: { [name]: entry },
    dir: outdir,
    entryFileNames: '[name].js',
    chunkFileNames: 'chunks/[name]-[hash].js',
    runtimeId: externalRuntime,
    compileModule,
    CompileError,
    blockedRuntimeModules,
    blockedRuntimeError,
    runtimeModules,
    conditions,
    minify,
    sourcemap,
    codeSplitting: false,
    define: validatedDefine,
    context: buildCtx,
    compileOptionsFor(canonical) {
      const isEntry = canonical === entry;
      const filenameBase = projectRoot ?? path.dirname(entry);
      const cacheKey = isEntry
        ? undefined
        : `${canonical}|kind=${kind}|diag=${development || observe}|map=${sourcemap}|np=${nativePropKeys.join(',')}|nc=${nativeComponentsKey}|base=${filenameBase}`;
      return {
        cacheKey,
        compileOpts: {
          filename: path.relative(filenameBase, canonical).split(path.sep).join('/'),
          sourcePath: canonical,
          page: isEntry && kind === 'page',
          component: isEntry && kind === 'component',
          allowSlots: kind === 'component',
          nativeContext: kind === 'component',
          nativeComponents,
          componentOptions,
          pageOptions,
          nativeProperties: nativePropKeys,
          diagnostics: development || observe,
          sourcemap,
        },
      };
    },
  });

  const { chunks, modules, inputGraph, specifierMap, rendererImporters, allInputs } = bundled;
  const entryChunk = chunks[0];
  const hasRolldownRuntime = entryChunk.moduleIds?.includes('\0rolldown/runtime.js') ?? false;
  const runtimeUsageNames = entryChunk.imports?.includes(externalRuntime)
    ? collectRuntimeUsageFromCode(entryChunk.code, externalRuntime, { hasRolldownRuntime, filename: entryChunk.fileName })
    : ['flush'];

  const jsItem = {
    rel: `${name}.js`,
    absPath: output,
    code: entryChunk.code,
    map: entryChunk.map ? entryChunk.map.toString() : null,
    isChunk: false,
    runtimeUsageNames,
  };

  const nonTsxUsesRenderer = [...rendererImporters].some(file => !modules.has(file))
    || [...inputGraph.entries()].some(([file, deps]) => !modules.has(file) && [...deps].some(dep => modules.has(dep)));
  const entrySpec = await prepareEntryFiles({
    entry, outdir, name, route, kind, properties, jsonConfig, nativeComponents,
    modules, specifierMap, nonTsxUsesRenderer, minify,
  });
  if (!deferWxmlOptimize) {
    await optimizeSingleEntryWxml({ entrySpec, jsItem, minify });
  }
  if (!deferWrite) {
    const jobs = [writeJsOutputs([jsItem])];
    if (!runtime) {
      jobs.push(buildRuntime({
        outfile: runtimeFile, minify, development, observe, exports: runtimeUsageNames,
      }).then(built => Object.assign(vendor, built)));
    }
    await Promise.all(jobs);
  }
  return {
    javascript: output, wxml: path.join(outdir, `${name}.wxml`), runtime: runtimeFile,
    ...(deferWxmlOptimize ? { entrySpec } : {}),
    ...(deferWrite ? { pendingJs: jsItem } : {}),
    modules: [...modules.keys()],
    inputs: [...new Set([
      ...allInputs,
      ...[...modules.values()].flatMap(module => module.typeInputs),
    ])],
    runtimeInputs: vendor.inputs,
  };
}

export { buildApp, watchApp } from './app.mjs';

export { loadConfig } from './config.mjs';
