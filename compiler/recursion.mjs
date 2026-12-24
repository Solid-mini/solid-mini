import ts from 'typescript-compiler';

const SM_LIST = '__SM_LIST__';
const SOLID_MODULES = new Set(['solid-js', '@solid-mini/solid-mini', '@solidjs/signals']);
const TRANSPARENT_SOLID_COMPONENTS = new Set([
  'Show', 'Switch', 'Match', 'Loading', 'Errored', 'Reveal',
]);
const LIST_SOLID_COMPONENTS = new Set(['For', 'Repeat']);
const OPAQUE_SOLID_CALLS = new Set(['lazy', 'createComponent', 'Dynamic']);
const JSX_FACTORY_CALLS = new Set(['jsx', 'jsxs', 'jsxDEV', 'createElement']);
const ARRAY_PRODUCING_METHODS = new Set([
  'map', 'flatMap', 'filter', 'flat', 'concat', 'split', 'reverse', 'sort',
  'toReversed', 'toSorted', 'toSpliced', 'slice', 'splice', 'fill', 'copyWithin', 'with',
]);
const ARRAY_STATIC_METHODS = new Set(['from', 'of']);
const OBJECT_ARRAY_METHODS = new Set(['keys', 'values', 'entries']);

function unwrapExpr(node) {
  let cur = node;
  while (cur && (
    ts.isParenthesizedExpression(cur)
    || ts.isAsExpression(cur)
    || ts.isSatisfiesExpression(cur)
    || ts.isNonNullExpression(cur)
    || ts.isTypeAssertionExpression(cur)
  )) cur = cur.expression;
  return cur;
}

function isFunctionNode(node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node);
}

function containsJsx(root) {
  let found = false;
  const walk = node => {
    if (found) return;
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      found = true;
      return;
    }
    ts.forEachChild(node, walk);
  };
  if (root) walk(root);
  return found;
}

function isGuaranteedPrimitive(node) {
  const n = unwrapExpr(node);
  if (!n) return true;
  if (
    ts.isStringLiteral(n)
    || ts.isNoSubstitutionTemplateLiteral(n)
    || ts.isTemplateExpression(n)
    || ts.isNumericLiteral(n)
    || ts.isBigIntLiteral(n)
    || n.kind === ts.SyntaxKind.TrueKeyword
    || n.kind === ts.SyntaxKind.FalseKeyword
    || n.kind === ts.SyntaxKind.NullKeyword
    || (ts.isIdentifier(n) && n.text === 'undefined')
    || ts.isTypeOfExpression(n)
    || ts.isVoidExpression(n)
  ) return true;
  if (ts.isPrefixUnaryExpression(n) && (
    n.operator === ts.SyntaxKind.ExclamationToken
    || n.operator === ts.SyntaxKind.PlusToken
    || n.operator === ts.SyntaxKind.MinusToken
    || n.operator === ts.SyntaxKind.TildeToken
  )) return true;
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.kind;
    if (
      op === ts.SyntaxKind.PlusToken || op === ts.SyntaxKind.MinusToken
      || op === ts.SyntaxKind.AsteriskToken || op === ts.SyntaxKind.SlashToken
      || op === ts.SyntaxKind.PercentToken || op === ts.SyntaxKind.AsteriskAsteriskToken
      || op === ts.SyntaxKind.LessThanToken || op === ts.SyntaxKind.LessThanEqualsToken
      || op === ts.SyntaxKind.GreaterThanToken || op === ts.SyntaxKind.GreaterThanEqualsToken
      || op === ts.SyntaxKind.EqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken
      || op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
      || op === ts.SyntaxKind.InstanceOfKeyword || op === ts.SyntaxKind.InKeyword
      || op === ts.SyntaxKind.LessThanLessThanToken || op === ts.SyntaxKind.GreaterThanGreaterThanToken
      || op === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken
      || op === ts.SyntaxKind.AmpersandToken || op === ts.SyntaxKind.CaretToken
      || op === ts.SyntaxKind.BarToken
    ) return true;
  }
  return false;
}

function isAssignmentOperator(kind) {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function extractPropsInfo(fnNode) {
  const params = fnNode.parameters ?? [];
  let propsParam;
  const destructured = new Map();
  let opaqueProps = false;

  if (params.length > 0) {
    const param = params[0];
    if (param.dotDotDotToken) {
      opaqueProps = true;
    } else if (ts.isIdentifier(param.name)) {
      propsParam = param.name.text;
    } else if (ts.isObjectBindingPattern(param.name)) {
      for (const el of param.name.elements) {
        if (!ts.isBindingElement(el) || el.dotDotDotToken || !ts.isIdentifier(el.name)) {
          opaqueProps = true;
          continue;
        }
        const propName = el.propertyName
          ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : undefined)
          : el.name.text;
        if (!propName) {
          opaqueProps = true;
        } else {
          destructured.set(el.name.text, propName);
        }
      }
    } else {
      opaqueProps = true;
    }
  }
  return { propsParam, destructured, opaqueProps };
}

/**
 * Extract a strictly fail-closed static recursion graph for a single TSX module.
 * Used across a page's module graph by analyzeRecursion() to determine whether
 * any template (or sm_list) can possibly re-enter itself at runtime.
 * Any unsupported, dynamic, ambiguous, or escaping construct sets `opaque = true`
 * so analyzeRecursion() conservatively emits the `.recursive/` trampoline.
 */
export function extractModuleRecursion(file, { loweredLists = new Set(), loweredMultiChildren = new Set(), nativeTags = new Set(), nativeComponents = {}, allowSlots = false } = {}) {
  const imports = new Map(); // localName -> { specifier, imported }
  const exports = new Map(); // exportName -> localId
  const reexports = []; // { specifier, imported, exported }
  const starReexports = []; // specifier
  const contexts = new Set(); // top-level createContext bindings
  const specialControl = new Map(); // localName -> solid built-in name
  const namespaceSolid = new Map(); // localName -> module specifier
  const createContextNames = new Set();
  const opaqueSolidNames = new Set();
  const childrenHelperNames = new Set();
  let opaque = false;

  for (const stmt of file.statements) {
    if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
      const specifier = stmt.moduleSpecifier.text;
      const clause = stmt.importClause;
      if (clause?.name) {
        imports.set(clause.name.text, { specifier, imported: 'default' });
      }
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          const imported = (el.propertyName ?? el.name).text;
          const local = el.name.text;
          imports.set(local, { specifier, imported });
          if (SOLID_MODULES.has(specifier)) {
            if (TRANSPARENT_SOLID_COMPONENTS.has(imported) || LIST_SOLID_COMPONENTS.has(imported) || imported === 'VirtualFor') {
              specialControl.set(local, imported);
            }
            if (imported === 'createContext') createContextNames.add(local);
            if (OPAQUE_SOLID_CALLS.has(imported)) opaqueSolidNames.add(local);
            if (imported === 'children') childrenHelperNames.add(local);
          }
          if (JSX_FACTORY_CALLS.has(imported)) opaqueSolidNames.add(local);
        }
      } else if (bindings && ts.isNamespaceImport(bindings)) {
        imports.set(bindings.name.text, { specifier, imported: '*' });
        if (SOLID_MODULES.has(specifier)) namespaceSolid.set(bindings.name.text, specifier);
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
      const specifier = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : undefined;
      if (specifier) {
        if (!stmt.exportClause) {
          starReexports.push(specifier);
        } else if (ts.isNamedExports(stmt.exportClause)) {
          for (const el of stmt.exportClause.elements) {
            if (el.isTypeOnly) continue;
            const imported = (el.propertyName ?? el.name).text;
            const exported = el.name.text;
            reexports.push({ specifier, imported, exported });
          }
        }
      }
    }
  }

  // Register every named function (top-level and nested) plus anonymous default export.
  const fnNodes = new Map(); // astNode -> fnId
  const fnById = new Map(); // fnId -> record
  const topLevelByName = new Map(); // name -> fnId
  const scopes = new Map(); // astScopeNode -> Map<varName, fnId>
  const mutableFnIds = new Set(); // let/var functions that might be reassigned
  let fnSeq = 0;

  function registerFn(astNode, name, scopeNode, mutable = false) {
    const id = `${name || 'anon'}#${fnSeq++}`;
    const { propsParam, destructured, opaqueProps } = extractPropsInfo(astNode);
    const rec = {
      id,
      name: name || '',
      node: astNode,
      hasJsx: false,
      propsParam,
      destructured,
      propAliases: new Map(), // local const alias -> propName
      opaqueProps,
      opaquePropNames: new Set(),
      calls: [], // { fromList: boolean, target: Ref, isJsxTag: boolean }
      emitsList: false,
      nestedList: false,
      renderedProps: new Map(), // propName -> { inList: boolean }
      passedProps: [], // { target: Ref, prop: string, targets: { target: Ref, isJsxTag: boolean }[], emitsList: boolean, forwardsProps: string[] }
      spreadCalls: [], // Ref[]
    };
    fnNodes.set(astNode, id);
    fnById.set(id, rec);
    if (mutable) mutableFnIds.add(id);
    if (name && scopeNode) {
      let map = scopes.get(scopeNode);
      if (!map) { map = new Map(); scopes.set(scopeNode, map); }
      map.set(name, id);
      if (scopeNode === file) topLevelByName.set(name, id);
    }
    return id;
  }

  function isCreateContextCall(expr) {
    const u = unwrapExpr(expr);
    if (!u || !ts.isCallExpression(u)) return false;
    if (ts.isIdentifier(u.expression) && createContextNames.has(u.expression.text)) return true;
    if (ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression)
      && namespaceSolid.has(u.expression.expression.text) && u.expression.name.text === 'createContext') return true;
    return false;
  }

  function isOpaqueCall(expr) {
    const u = unwrapExpr(expr);
    if (!u) return false;
    if (ts.isCallExpression(u)) {
      // Dynamic import(...)
      if (u.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
      // eval(...)
      if (ts.isIdentifier(u.expression) && u.expression.text === 'eval') return true;
      // lazy / createComponent / jsx / jsxs / jsxDEV
      if (ts.isIdentifier(u.expression) && opaqueSolidNames.has(u.expression.text)) return true;
      if (ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression)
        && namespaceSolid.has(u.expression.expression.text) && OPAQUE_SOLID_CALLS.has(u.expression.name.text)) return true;
    }
    if (ts.isNewExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === 'Function') return true;
    return false;
  }

  function collectFunctions(node, scopeNode) {
    if (opaque) return;
    if (ts.isWithStatement(node) || isOpaqueCall(node)) {
      opaque = true;
      return;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      if (containsJsx(node)) { opaque = true; return; }
      return;
    }
    if (ts.isFunctionDeclaration(node)) {
      const isDefault = node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword);
      const isExport = node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      const id = registerFn(node, node.name?.text ?? (isDefault ? '__default__' : ''), scopeNode, false);
      if (scopeNode === file) {
        if (isDefault) exports.set('default', id);
        else if (isExport && node.name) exports.set(node.name.text, id);
      }
      if (node.body) collectFunctions(node.body, node);
      return;
    }
    if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const expr = unwrapExpr(node.expression);
      if (expr && (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))) {
        const id = registerFn(expr, '__default__', file, false);
        exports.set('default', id);
        if (expr.body) collectFunctions(expr.body, expr);
        return;
      }
    }
    if (ts.isVariableStatement(node)) {
      const isExport = scopeNode === file && node.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      const isConst = Boolean(node.declarationList.flags & ts.NodeFlags.Const);
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          if (scopeNode === file && isConst && isCreateContextCall(decl.initializer)) {
            contexts.add(decl.name.text);
          }
          if (isOpaqueCall(decl.initializer)) {
            opaque = true;
            return;
          }
          const init = unwrapExpr(decl.initializer);
          if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
            const id = registerFn(init, decl.name.text, scopeNode, !isConst);
            if (isExport) exports.set(decl.name.text, id);
            if (init.body) collectFunctions(init.body, init);
            continue;
          }
        }
        ts.forEachChild(decl, child => collectFunctions(child, scopeNode));
      }
      return;
    }
    const nextScope = ts.isBlock(node) || isFunctionNode(node) ? node : scopeNode;
    ts.forEachChild(node, child => collectFunctions(child, nextScope));
  }
  collectFunctions(file, file);

  // Resolve named exports (`export { Foo as Bar }` and `export default Foo`)
  for (const stmt of file.statements) {
    if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      const expr = unwrapExpr(stmt.expression);
      if (expr && ts.isIdentifier(expr)) {
        if (topLevelByName.has(expr.text)) exports.set('default', topLevelByName.get(expr.text));
        else if (imports.has(expr.text)) {
          const imp = imports.get(expr.text);
          reexports.push({ specifier: imp.specifier, imported: imp.imported, exported: 'default' });
        }
      } else if (expr && !fnNodes.has(expr)) {
        // `export default hoc(Comp)` or any other computed default export: fail closed!
        opaque = true;
      }
    } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const local = (el.propertyName ?? el.name).text;
        const exported = el.name.text;
        if (topLevelByName.has(local)) exports.set(exported, topLevelByName.get(local));
        else if (imports.has(local)) {
          const imp = imports.get(local);
          reexports.push({ specifier: imp.specifier, imported: imp.imported, exported });
        }
      }
    }
  }

  // Mark which registered functions directly contain JSX (excluding nested registered functions).
  for (const rec of fnById.values()) {
    let has = false;
    const scan = node => {
      if (has) return;
      if (node !== rec.node && fnNodes.has(node)) return;
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
        has = true;
        return;
      }
      ts.forEachChild(node, scan);
    };
    for (const p of rec.node.parameters ?? []) scan(p);
    if (rec.node.body) scan(rec.node.body);
    rec.hasJsx = has;
  }

  function resolveLocalFn(name, fromNode) {
    let cur = fromNode;
    while (cur) {
      const map = scopes.get(cur);
      if (map?.has(name)) return map.get(name);
      cur = cur.parent;
    }
    return undefined;
  }

  function resolveRef(name, fromNode) {
    const localId = resolveLocalFn(name, fromNode);
    if (localId) return { kind: 'local', id: localId };
    const imp = imports.get(name);
    if (imp) return { kind: 'import', specifier: imp.specifier, imported: imp.imported };
    return undefined;
  }

  function solidControlName(tagNode) {
    if (ts.isIdentifier(tagNode)) {
      if (resolveLocalFn(tagNode.text, tagNode)) return undefined;
      return specialControl.get(tagNode.text);
    }
    if (ts.isPropertyAccessExpression(tagNode) && ts.isIdentifier(tagNode.expression)) {
      if (namespaceSolid.has(tagNode.expression.text)) {
        const name = tagNode.name.text;
        if (TRANSPARENT_SOLID_COMPONENTS.has(name) || LIST_SOLID_COMPONENTS.has(name) || name === 'VirtualFor') {
          return name;
        }
      }
    }
    return undefined;
  }

  function isLocallyBound(name, fromNode) {
    if (resolveLocalFn(name, fromNode)) return true;
    let cur = fromNode.parent;
    while (cur && cur !== file) {
      if (isFunctionNode(cur)) {
        for (const p of cur.parameters ?? []) {
          if (ts.isIdentifier(p.name) && p.name.text === name) return true;
          if (ts.isObjectBindingPattern(p.name) || ts.isArrayBindingPattern(p.name)) {
            let hit = false;
            const scan = n => { if (ts.isBindingElement(n) && ts.isIdentifier(n.name) && n.name.text === name) hit = true; ts.forEachChild(n, scan); };
            scan(p.name);
            if (hit) return true;
          }
        }
      }
      if (ts.isBlock(cur)) {
        for (const stmt of cur.statements) {
          if (ts.isVariableStatement(stmt)) {
            for (const d of stmt.declarationList.declarations) {
              if (ts.isIdentifier(d.name) && d.name.text === name) return true;
            }
          }
        }
      }
      cur = cur.parent;
    }
    return false;
  }

  function isContextTag(tagNode) {
    if (ts.isIdentifier(tagNode) && contexts.has(tagNode.text) && !isLocallyBound(tagNode.text, tagNode)) return true;
    if (ts.isPropertyAccessExpression(tagNode) && ts.isIdentifier(tagNode.expression)
      && contexts.has(tagNode.expression.text) && tagNode.name.text === 'Provider'
      && !isLocallyBound(tagNode.expression.text, tagNode.expression)) return true;
    return false;
  }

  function unwrapSingleReturnArrow(fn) {
    if (!fn || (!ts.isArrowFunction(fn) && !ts.isFunctionExpression(fn))) return null;
    if (!ts.isBlock(fn.body)) return fn.body;
    const stmts = fn.body.statements;
    if (stmts.length === 1 && ts.isReturnStatement(stmts[0]) && stmts[0].expression) return stmts[0].expression;
    return null;
  }

  function isChildrenOrMemoHelperCall(expr) {
    const u = unwrapExpr(expr);
    if (!u || !ts.isCallExpression(u) || u.arguments.length < 1 || u.arguments.length > 2) return null;
    const isChildren = (ts.isIdentifier(u.expression) && childrenHelperNames.has(u.expression.text))
      || (ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression)
        && namespaceSolid.has(u.expression.expression.text) && u.expression.name.text === 'children');
    const isMemo = (ts.isIdentifier(u.expression) && imports.get(u.expression.text)?.imported === 'createMemo' && SOLID_MODULES.has(imports.get(u.expression.text).specifier))
      || (ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression)
        && namespaceSolid.has(u.expression.expression.text) && u.expression.name.text === 'createMemo');
    if (!isChildren && !isMemo) return null;
    return unwrapSingleReturnArrow(unwrapExpr(u.arguments[0]));
  }

  const trackedPropReadNodes = new WeakSet();
  function markTrackedPropRead(expr) {
    let cur = expr;
    while (cur) {
      trackedPropReadNodes.add(cur);
      const u = unwrapExpr(cur);
      if (u !== cur) { trackedPropReadNodes.add(u); cur = u; continue; }
      if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isCallExpression(cur)) {
        cur = cur.expression;
        continue;
      }
      break;
    }
  }

  function propNameOf(expr, rec) {
    const u = unwrapExpr(expr);
    if (!u || !rec) return undefined;
    if (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === rec.propsParam) {
      markTrackedPropRead(u);
      return u.name.text;
    }
    if (ts.isElementAccessExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === rec.propsParam
      && ts.isStringLiteral(u.argumentExpression)) {
      markTrackedPropRead(u);
      return u.argumentExpression.text;
    }
    if (ts.isIdentifier(u)) {
      if (rec.destructured.has(u.text)) { markTrackedPropRead(u); return rec.destructured.get(u.text); }
      if (rec.propAliases.has(u.text)) { markTrackedPropRead(u); return rec.propAliases.get(u.text); }
    }
    // children(() => props.children)(), alias(), or alias.toArray()
    if (ts.isCallExpression(u) && u.arguments.length === 0) {
      const inner = isChildrenOrMemoHelperCall(u.expression);
      if (inner) {
        const p = propNameOf(inner, rec);
        if (p) { markTrackedPropRead(u); return p; }
      }
      if (ts.isIdentifier(u.expression) && rec.propAliases.has(u.expression.text)) {
        markTrackedPropRead(u);
        return rec.propAliases.get(u.expression.text);
      }
      if (ts.isPropertyAccessExpression(u.expression) && u.expression.name.text === 'toArray'
        && ts.isIdentifier(u.expression.expression) && rec.propAliases.has(u.expression.expression.text)) {
        markTrackedPropRead(u);
        return rec.propAliases.get(u.expression.expression.text);
      }
    }
    return undefined;
  }

  // First pass: collect simple top-level const prop aliases for functions with propsParam or destructured props.
  for (const rec of fnById.values()) {
    if ((!rec.propsParam && !rec.destructured.size) || !rec.node.body) continue;
    const pName = rec.propsParam;
    if (ts.isBlock(rec.node.body)) {
      for (const stmt of rec.node.body.statements) {
        if (!ts.isVariableStatement(stmt) || !(stmt.declarationList.flags & ts.NodeFlags.Const)) continue;
        for (const decl of stmt.declarationList.declarations) {
          if (!decl.initializer) continue;
          const init = unwrapExpr(decl.initializer);
          if (ts.isIdentifier(decl.name)) {
            const direct = propNameOf(init, rec);
            if (direct) {
              rec.propAliases.set(decl.name.text, direct);
              continue;
            }
            const childInner = isChildrenOrMemoHelperCall(init);
            if (childInner) {
              const p = propNameOf(childInner, rec);
              if (p) rec.propAliases.set(decl.name.text, p);
            }
          } else if (pName && ts.isObjectBindingPattern(decl.name) && init && ts.isIdentifier(init) && init.text === pName) {
            trackedPropReadNodes.add(init);
            for (const el of decl.name.elements) {
              if (!ts.isBindingElement(el) || el.dotDotDotToken || !ts.isIdentifier(el.name)) {
                rec.opaqueProps = true;
                continue;
              }
              const propKey = el.propertyName
                ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : undefined)
                : el.name.text;
              if (!propKey) rec.opaqueProps = true;
              else rec.propAliases.set(el.name.text, propKey);
            }
          }
        }
      }
    }
  }

  // Record escaped local functions and escaped imports (any use outside decl/export/JSX-tag/direct-call/type/tracked-prop-or-list).
  const escapedLocalFns = new Set();
  const escapedImports = []; // { specifier, imported }
  const trackedRefNodes = new WeakSet(); // filled during analyzeFn for explicitly tracked prop/list refs

  // Also check if top-level JSX exists outside any registered function.
  for (const stmt of file.statements) {
    if (ts.isFunctionDeclaration(stmt) || (ts.isExportAssignment(stmt) && fnNodes.has(unwrapExpr(stmt.expression)))) continue;
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (decl.initializer && fnNodes.has(unwrapExpr(decl.initializer))) continue;
        if (decl.initializer && containsJsx(decl.initializer)) opaque = true;
      }
      continue;
    }
    if (containsJsx(stmt)) opaque = true;
  }

  // Analyze JSX and child/return expressions inside a function body.
  function analyzeFn(rec) {
    const emitEdge = (collector, target, inList, isJsxTag = false) => {
      if (collector) {
        collector.targets.push({ target, isJsxTag });
        if (inList) rec.calls.push({ fromList: true, target, isJsxTag });
      } else {
        rec.calls.push({ fromList: inList, target, isJsxTag });
      }
    };
    const emitList = (collector, inList) => {
      if (collector) {
        collector.emitsList = true;
        if (inList) rec.nestedList = true;
      } else if (inList) {
        rec.nestedList = true;
      } else {
        rec.emitsList = true;
      }
    };
    const emitPropRef = (collector, prop, inList) => {
      if (collector) {
        collector.forwardsProps.push({ prop, inList });
      } else {
        const prev = rec.renderedProps.get(prop);
        rec.renderedProps.set(prop, { inList: (prev?.inList ?? false) || inList });
      }
    };

    const walkFnBodyAsJsxChild = (fnNode, inList, collector) => {
      if (!fnNode.body) return;
      if (!ts.isBlock(fnNode.body)) {
        walkJsxChildExpr(fnNode.body, inList, collector);
        return;
      }
      const seenReturns = new WeakSet();
      const walkReturns = node => {
        if (opaque || !node || (node !== fnNode && isFunctionNode(node))) return;
        if (ts.isReturnStatement(node)) {
          seenReturns.add(node);
          if (node.expression) walkJsxChildExpr(node.expression, inList, collector);
          return;
        }
        ts.forEachChild(node, walkReturns);
      };
      walkReturns(fnNode.body);
      walkAnyNode(fnNode.body, inList, collector, seenReturns);
    };

    const walkJsxChildExpr = (expr, inList, collector) => {
      if (opaque) return;
      const u = unwrapExpr(expr);
      if (!u) return;
      if (ts.isJsxElement(u) || ts.isJsxSelfClosingElement(u) || ts.isJsxFragment(u)) {
        walkJsxNode(u, inList, collector);
        return;
      }
      if (isGuaranteedPrimitive(u)) return;
      if (ts.isConditionalExpression(u)) {
        walkJsxChildExpr(u.whenTrue, inList, collector);
        walkJsxChildExpr(u.whenFalse, inList, collector);
        return;
      }
      if (ts.isBinaryExpression(u)) {
        const op = u.operatorToken.kind;
        if (op === ts.SyntaxKind.AmpersandAmpersandToken
          || op === ts.SyntaxKind.BarBarToken
          || op === ts.SyntaxKind.QuestionQuestionToken) {
          walkJsxChildExpr(u.left, inList, collector);
          walkJsxChildExpr(u.right, inList, collector);
          return;
        }
        if (op === ts.SyntaxKind.CommaToken) {
          walkJsxChildExpr(u.right, inList, collector);
          return;
        }
        if (isAssignmentOperator(op)) {
          opaque = true;
          return;
        }
      }
      if (ts.isArrayLiteralExpression(u)) {
        if (u.elements.some(el => ts.isSpreadElement(el))) {
          opaque = true;
          return;
        }
        emitList(collector, inList);
        for (const el of u.elements) walkJsxChildExpr(el, true, collector);
        return;
      }
      const p = propNameOf(u, rec);
      if (p) {
        emitPropRef(collector, p, inList);
        return;
      }
      if (ts.isIdentifier(u)) {
        const ref = resolveRef(u.text, u);
        if (ref) {
          trackedRefNodes.add(u);
          emitEdge(collector, ref, inList, false);
        }
        return;
      }
      if (ts.isCallExpression(u)) {
        if (isOpaqueCall(u)) { opaque = true; return; }
        // Check props.render(...)
        const calleeProp = propNameOf(u.expression, rec);
        if (calleeProp) {
          emitPropRef(collector, calleeProp, inList);
          for (const arg of u.arguments) {
            if (containsJsx(arg)) opaque = true;
          }
          return;
        }
        // Check arr.map(cb), arr.flatMap(cb), Array.from(arr, cb), etc.
        if (ts.isPropertyAccessExpression(u.expression)) {
          const method = u.expression.name.text;
          const isArrayStatic = ts.isIdentifier(u.expression.expression)
            && u.expression.expression.text === 'Array' && ARRAY_STATIC_METHODS.has(method);
          const isObjectArray = ts.isIdentifier(u.expression.expression)
            && u.expression.expression.text === 'Object' && OBJECT_ARRAY_METHODS.has(method);

          if (method === 'map' || method === 'flatMap') {
            emitList(collector, inList);
            if (u.arguments.length >= 1) {
              const cb = unwrapExpr(u.arguments[0]);
              if (cb && isFunctionNode(cb)) {
                walkFnBodyAsJsxChild(cb, true, collector);
                return;
              }
              const cbProp = propNameOf(cb, rec);
              if (cbProp) {
                emitPropRef(collector, cbProp, true);
                return;
              }
              if (cb && ts.isIdentifier(cb)) {
                const ref = resolveRef(cb.text, cb);
                if (ref) {
                  trackedRefNodes.add(cb);
                  emitEdge(collector, ref, true, false);
                  return;
                }
              }
              opaque = true;
              return;
            }
            return;
          }
          if (isArrayStatic && method === 'from') {
            emitList(collector, inList);
            if (u.arguments.length >= 2) {
              const cb = unwrapExpr(u.arguments[1]);
              if (cb && isFunctionNode(cb)) {
                walkFnBodyAsJsxChild(cb, true, collector);
                return;
              }
              if (cb && ts.isIdentifier(cb)) {
                const ref = resolveRef(cb.text, cb);
                if (ref) {
                  trackedRefNodes.add(cb);
                  emitEdge(collector, ref, true, false);
                  return;
                }
              }
              opaque = true;
            }
            return;
          }
          if (ARRAY_PRODUCING_METHODS.has(method) || isArrayStatic || isObjectArray) {
            emitList(collector, inList);
            if (containsJsx(u)) opaque = true;
            return;
          }
          if (method === 'reduce' || method === 'reduceRight') {
            if (containsJsx(u)) { opaque = true; return; }
          }
          // Any other method call: fail closed if it contains JSX anywhere in arguments,
          // and walk receiver + arguments for calls to tracked JSX-producing functions.
          if (containsJsx(u)) { opaque = true; return; }
          walkAnyNode(u.expression.expression, inList, collector);
          for (const arg of u.arguments) walkAnyNode(arg, inList, collector);
          return;
        }
        // Computed / chained dynamic call like fns[i]() or getRenderer()() -> fail closed!
        if (ts.isElementAccessExpression(u.expression) || ts.isCallExpression(u.expression)) {
          opaque = true;
          return;
        }
        if (ts.isIdentifier(u.expression)) {
          const ref = resolveRef(u.expression.text, u.expression);
          if (ref) {
            emitEdge(collector, ref, inList, false);
          }
          for (const arg of u.arguments) {
            if (containsJsx(arg)) { opaque = true; return; }
            walkAnyNode(arg, inList, collector);
          }
          return;
        }
        if (containsJsx(u)) { opaque = true; return; }
        walkAnyNode(u, inList, collector);
        return;
      }
      if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
        walkFnBodyAsJsxChild(u, inList, collector);
        return;
      }
      if (containsJsx(u)) {
        opaque = true;
        return;
      }
      walkAnyNode(u, inList, collector);
    };

    // Matches compiler/index.mjs jsxText + meaningfulChildren exactly (preserving same-line spaces).
    const hasMeaningfulJsxText = raw => raw.replaceAll('\r', '').split('\n').some((line, i, lines) => {
      let text = line.replaceAll('\t', ' ');
      if (i) text = text.trimStart();
      if (i < lines.length - 1) text = text.trimEnd();
      return text.length > 0;
    });
    const countMeaningfulJsxChildren = children => {
      let count = 0;
      for (const child of children) {
        if (ts.isJsxText(child)) {
          if (hasMeaningfulJsxText(child.text)) count++;
        } else if (ts.isJsxExpression(child)) {
          if (child.expression) count++;
        } else {
          count++;
        }
      }
      return count;
    };

    const walkJsxNode = (node, inList, collector) => {
      if (opaque) return;
      if (ts.isJsxFragment(node)) {
        const multi = !loweredMultiChildren.has(node) && countMeaningfulJsxChildren(node.children) >= 2;
        if (multi) emitList(collector, inList);
        const childInList = multi ? true : inList;
        for (const child of node.children) {
          if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
            walkJsxNode(child, childInList, collector);
          } else if (ts.isJsxExpression(child) && child.expression) {
            walkJsxChildExpr(child.expression, childInList, collector);
          }
        }
        return;
      }
      const opening = ts.isJsxElement(node) ? node.openingElement : node;
      const tagNode = opening.tagName;
      const isComp = ts.isPropertyAccessExpression(tagNode) || (ts.isIdentifier(tagNode) && /^[A-Z]/.test(tagNode.text));

      if (!isComp) {
        // Native tag / registered native component / slot: fail closed if any attribute contains escaping JSX,
        // and walk attribute expressions so event handlers calling JSX-producing helpers record call edges.
        for (const attr of opening.attributes.properties) {
          if (containsJsx(attr)) { opaque = true; return; }
          walkAnyNode(attr, inList, collector);
        }
        if (ts.isJsxElement(node)) {
          for (const child of node.children) {
            if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
              walkJsxNode(child, inList, collector);
            } else if (ts.isJsxExpression(child) && child.expression) {
              walkJsxChildExpr(child.expression, inList, collector);
            }
          }
        }
        return;
      }

      // Check Solid control-flow & Context tags
      const ctrl = solidControlName(tagNode);
      if (ctrl === 'VirtualFor') return;
      if (ctrl && TRANSPARENT_SOLID_COMPONENTS.has(ctrl) || isContextTag(tagNode)) {
        for (const attr of opening.attributes.properties) {
          if (ts.isJsxSpreadAttribute(attr)) { opaque = true; return; }
          const attrName = attr.name.getText(file);
          if ((attrName === 'fallback' || attrName === 'children')
            && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            walkJsxChildExpr(attr.initializer.expression, inList, collector);
          } else if (containsJsx(attr)) {
            opaque = true;
            return;
          }
        }
        if (ts.isJsxElement(node)) {
          const multi = ctrl !== 'Switch' && !loweredMultiChildren.has(node) && countMeaningfulJsxChildren(node.children) >= 2;
          if (multi) emitList(collector, inList);
          const childInList = multi ? true : inList;
          for (const child of node.children) {
            if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
              walkJsxNode(child, childInList, collector);
            } else if (ts.isJsxExpression(child) && child.expression) {
              walkJsxChildExpr(child.expression, childInList, collector);
            }
          }
        }
        return;
      }
      if (ctrl && LIST_SOLID_COMPONENTS.has(ctrl)) {
        const producesSmList = ctrl === 'Repeat' || !loweredLists.has(node);
        if (producesSmList) emitList(collector, inList);
        const childInList = producesSmList ? true : inList;
        for (const attr of opening.attributes.properties) {
          if (ts.isJsxSpreadAttribute(attr)) { opaque = true; return; }
          const attrName = attr.name.getText(file);
          if (attrName === 'fallback'
            && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            walkJsxChildExpr(attr.initializer.expression, inList, collector);
          } else if (attrName === 'children'
            && attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
            walkJsxChildExpr(attr.initializer.expression, childInList, collector);
          } else if (containsJsx(attr)) {
            opaque = true;
            return;
          }
        }
        if (ts.isJsxElement(node)) {
          for (const child of node.children) {
            if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
              walkJsxNode(child, childInList, collector);
            } else if (ts.isJsxExpression(child) && child.expression) {
              walkJsxChildExpr(child.expression, childInList, collector);
            }
          }
        }
        return;
      }

      // User component
      if (!ts.isIdentifier(tagNode)) {
        opaque = true;
        return;
      }
      if (opaqueSolidNames.has(tagNode.text)) {
        opaque = true;
        return;
      }
      const target = resolveRef(tagNode.text, tagNode);
      if (!target) {
        opaque = true;
        return;
      }
      emitEdge(collector, target, inList, true);

      // Inspect props and children passed to this component
      for (const attr of opening.attributes.properties) {
        if (ts.isJsxSpreadAttribute(attr)) {
          rec.spreadCalls.push(target);
          if (containsJsx(attr)) opaque = true;
          continue;
        }
        const propName = attr.name.getText(file);
        if (attr.initializer && ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
          const propCol = { targets: [], emitsList: false, forwardsProps: [] };
          walkJsxChildExpr(attr.initializer.expression, false, propCol);
          if (propCol.targets.length || propCol.emitsList || propCol.forwardsProps.length) {
            rec.passedProps.push({ target, prop: propName, ...propCol });
          }
        }
      }
      if (ts.isJsxElement(node) && node.children.length) {
        const multi = countMeaningfulJsxChildren(node.children) >= 2;
        const childCol = { targets: [], emitsList: multi, forwardsProps: [] };
        for (const child of node.children) {
          if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) {
            walkJsxNode(child, multi, childCol);
          } else if (ts.isJsxExpression(child) && child.expression) {
            walkJsxChildExpr(child.expression, multi, childCol);
          }
        }
        if (childCol.targets.length || childCol.emitsList || childCol.forwardsProps.length) {
          rec.passedProps.push({ target, prop: 'children', ...childCol });
        }
      }
    };

    // Track direct calls and reject escaping JSX inside arbitrary statements/expressions.
    const walkAnyNode = (node, inList, collector, skipNodes) => {
      if (opaque || !node || skipNodes?.has(node) || (node !== rec.node && fnNodes.has(node))) return;
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
        walkJsxNode(node, inList, collector);
        return;
      }
      if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
        if (containsJsx(node.right)) { opaque = true; return; }
        if (ts.isIdentifier(node.left)) {
          const assignedId = resolveLocalFn(node.left.text, node.left);
          if (assignedId) { opaque = true; return; }
        }
      }
      if (ts.isCallExpression(node)) {
        if (isOpaqueCall(node)) { opaque = true; return; }
        for (const arg of node.arguments) {
          if (containsJsx(arg)) { opaque = true; return; }
        }
        if (ts.isIdentifier(node.expression)) {
          const ref = resolveRef(node.expression.text, node.expression);
          if (ref) emitEdge(collector, ref, inList, false);
        }
      }
      if (ts.isVariableDeclaration(node) && node.initializer && containsJsx(node.initializer)) {
        // Named local functions (e.g. `const renderCard = () => <view/>`) are already registered in `fnNodes`
        // and analyzed via analyzeFn / checkEscapes / mutableFnIds / cycle DFS.
        if (fnNodes.has(unwrapExpr(node.initializer))) return;
        // Raw JSX stored in a variable can escape into arbitrary later reads or signals -> fail closed.
        opaque = true;
        return;
      }
      ts.forEachChild(node, child => walkAnyNode(child, inList, collector, skipNodes));
    };

    // Walk parameter default initializers (e.g. `function Foo({ child = <Foo/> })`).
    for (const param of rec.node.parameters ?? []) {
      if (param.initializer && containsJsx(param.initializer)) { opaque = true; return; }
      if (ts.isObjectBindingPattern(param.name)) {
        for (const el of param.name.elements) {
          if (ts.isBindingElement(el) && el.initializer && containsJsx(el.initializer)) {
            opaque = true;
            return;
          }
        }
      }
    }

    if (rec.node.body) {
      if (!ts.isBlock(rec.node.body)) {
        walkJsxChildExpr(rec.node.body, false, null);
      } else {
        // Walk direct return statements as JSX child expressions (catches `return B(props)`, `return props.children`, etc.)
        const topReturns = new WeakSet();
        const walkTopReturns = node => {
          if (opaque || !node || (node !== rec.node && isFunctionNode(node))) return;
          if (ts.isReturnStatement(node)) {
            topReturns.add(node);
            if (node.expression) walkJsxChildExpr(node.expression, false, null);
            return;
          }
          ts.forEachChild(node, walkTopReturns);
        };
        walkTopReturns(rec.node.body);
        walkAnyNode(rec.node.body, false, null, topReturns);
      }
    }
  }

  for (const rec of fnById.values()) {
    if (opaque) break;
    analyzeFn(rec);
  }

  // Post-analyzeFn prop-dataflow audit (II-P0-3):
  // Any untracked read of `props.foo`, `props['foo']`, destructured prop, or prop alias
  // marks `rec.opaquePropNames.add(propName)` (fail-closed ONLY for props that callers pass JSX/lists into);
  // whole-object escapes of `props` mark `rec.opaqueProps = true`.
  for (const rec of fnById.values()) {
    if (opaque || (!rec.propsParam && !rec.destructured.size) || !rec.node.body) continue;
    const pName = rec.propsParam;
    const checkPropsEscape = node => {
      if (rec.opaqueProps) return;
      if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const isMeta = (
          (ts.isParameter(parent) && parent.name === node)
          || (ts.isVariableDeclaration(parent) && parent.name === node)
          || (ts.isBindingElement(parent) && parent.name === node)
          || (ts.isPropertyAssignment(parent) && parent.name === node)
          || (ts.isPropertyAccessExpression(parent) && parent.name === node)
        );
        if (!isMeta) {
          if (pName && node.text === pName) {
            if (trackedPropReadNodes.has(node)) {
              // Tracked read (direct JSX child, alias init, or spread)
            } else if (ts.isJsxSpreadAttribute(parent) && unwrapExpr(parent.expression) === node) {
              // Tracked by spreadCalls
            } else if (ts.isPropertyAccessExpression(parent) && parent.expression === node) {
              if (!trackedPropReadNodes.has(parent)) rec.opaquePropNames.add(parent.name.text);
            } else if (ts.isElementAccessExpression(parent) && parent.expression === node && ts.isStringLiteral(parent.argumentExpression)) {
              if (!trackedPropReadNodes.has(parent)) rec.opaquePropNames.add(parent.argumentExpression.text);
            } else {
              rec.opaqueProps = true;
              return;
            }
          } else {
            const propKey = rec.destructured.get(node.text) ?? rec.propAliases.get(node.text);
            if (propKey && !trackedPropReadNodes.has(node)) {
              rec.opaquePropNames.add(propKey);
            }
          }
        }
      }
      ts.forEachChild(node, checkPropsEscape);
    };
    const checkParamDefaults = param => {
      if (param.initializer) checkPropsEscape(param.initializer);
      const visitBinding = nameNode => {
        if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
          for (const el of nameNode.elements) {
            if (ts.isBindingElement(el)) {
              if (el.initializer) checkPropsEscape(el.initializer);
              visitBinding(el.name);
            }
          }
        }
      };
      visitBinding(param.name);
    };
    for (const param of rec.node.parameters ?? []) checkParamDefaults(param);
    checkPropsEscape(rec.node.body);
  }

  // Check if any local function or imported symbol escapes as a first-class value.
  const checkEscapes = node => {
    if (opaque) return;
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isIdentifier(node) && !trackedRefNodes.has(node)) {
      const parent = node.parent;
      const isDeclOrMeta = (
        (ts.isImportSpecifier(parent))
        || (ts.isImportClause(parent) && parent.name === node)
        || (ts.isNamespaceImport(parent) && parent.name === node)
        || (ts.isFunctionDeclaration(parent) && parent.name === node)
        || (ts.isVariableDeclaration(parent) && parent.name === node)
        || (ts.isParameter(parent) && parent.name === node)
        || (ts.isBindingElement(parent) && parent.name === node)
        || (ts.isPropertyAssignment(parent) && parent.name === node)
        || (ts.isPropertyAccessExpression(parent) && parent.name === node)
        || (ts.isExportSpecifier(parent))
        || (ts.isExportAssignment(parent) && parent.expression === node)
        || (ts.isJsxOpeningElement(parent) && parent.tagName === node)
        || (ts.isJsxSelfClosingElement(parent) && parent.tagName === node)
        || (ts.isJsxClosingElement(parent) && parent.tagName === node)
        || (ts.isCallExpression(parent) && parent.expression === node)
        || (ts.isTypeReferenceNode(parent))
        || (ts.isTypeQueryNode(parent))
      );
      if (!isDeclOrMeta) {
        const localId = resolveLocalFn(node.text, node);
        if (localId) {
          escapedLocalFns.add(localId);
        } else if (imports.has(node.text)) {
          const imp = imports.get(node.text);
          if (!SOLID_MODULES.has(imp.specifier)) {
            escapedImports.push(imp);
          } else if (LIST_SOLID_COMPONENTS.has(imp.imported) || OPAQUE_SOLID_CALLS.has(imp.imported)) {
            opaque = true;
            return;
          }
        }
      }
    }
    ts.forEachChild(node, checkEscapes);
  };
  if (!opaque) checkEscapes(file);

  // Any mutable (let/var) JSX-containing function is unsafe -> fail closed.
  for (const id of mutableFnIds) {
    if (fnById.get(id)?.hasJsx) opaque = true;
  }

  // Strip AST node references before returning serializable summary.
  const functions = new Map();
  for (const [id, rec] of fnById) {
    functions.set(id, {
      id: rec.id,
      name: rec.name,
      hasJsx: rec.hasJsx,
      opaqueProps: rec.opaqueProps,
      opaquePropNames: rec.opaquePropNames,
      calls: rec.calls,
      emitsList: rec.emitsList,
      nestedList: rec.nestedList,
      renderedProps: rec.renderedProps,
      passedProps: rec.passedProps,
      spreadCalls: rec.spreadCalls,
    });
  }

  return {
    imports,
    exports,
    reexports,
    starReexports,
    functions,
    escapedLocalFns: [...escapedLocalFns],
    escapedImports,
    opaque,
  };
}

/**
 * Strictly fail-closed recursion check across a page's reachable TSX module graph.
 * Returns true (needs `.recursive/` trampoline) whenever a cycle exists OR any
 * dynamic, unresolvable, escaping, or opaque boundary cannot be statically ruled out.
 */
export function analyzeRecursion(entryModules, specifierMap, nonTsxUsesRenderer = false) {
  if (nonTsxUsesRenderer || !entryModules || !specifierMap) return true;

  for (const compiled of entryModules.values()) {
    if (!compiled.recursion || compiled.recursion.opaque) return true;
  }

  // Resolve an export (modulePath, exportName) -> canonical node key `${modPath}#${fnId}` | 'opaque' | 'external'
  function resolveExport(modPath, exportName, seen = new Set()) {
    const key = `${modPath}\0${exportName}`;
    if (seen.has(key)) return 'opaque';
    seen.add(key);
    const compiled = entryModules.get(modPath);
    if (!compiled) return 'opaque';
    const r = compiled.recursion;
    if (r.exports.has(exportName)) return `${modPath}#${r.exports.get(exportName)}`;
    for (const re of r.reexports) {
      if (re.exported === exportName) {
        const nextMod = specifierMap.get(modPath)?.get(re.specifier);
        if (!nextMod || !entryModules.has(nextMod)) return 'opaque';
        const hit = resolveExport(nextMod, re.imported, seen);
        return hit === 'not-found' ? 'opaque' : hit;
      }
    }
    let found = null;
    for (const spec of r.starReexports) {
      const nextMod = specifierMap.get(modPath)?.get(spec);
      if (!nextMod || !entryModules.has(nextMod)) return 'opaque';
      const hit = resolveExport(nextMod, exportName, seen);
      if (hit === 'opaque') return 'opaque';
      if (hit === 'not-found' || hit === 'external') continue;
      if (found && found !== hit) return 'opaque';
      found = hit;
    }
    return found ?? 'not-found';
  }

  function resolveRef(modPath, ref) {
    if (ref.kind === 'local') return `${modPath}#${ref.id}`;
    if (SOLID_MODULES.has(ref.specifier)) return 'solid';
    const specMap = specifierMap.get(modPath);
    if (!specMap || !specMap.has(ref.specifier)) return 'opaque';
    const nextMod = specMap.get(ref.specifier);
    if (!entryModules.has(nextMod)) return 'external';
    if (ref.imported === '*') return 'opaque';
    const resolved = resolveExport(nextMod, ref.imported);
    return resolved === 'not-found' ? 'opaque' : resolved;
  }

  // Build directed graph edges: Map<nodeKey, Set<nodeKey>>
  const edges = new Map();
  const addEdge = (from, to) => {
    let set = edges.get(from);
    if (!set) { set = new Set(); edges.set(from, set); }
    set.add(to);
  };

  // Track prop targets and prop forwards for fixed-point propagation
  const propTargets = new Map(); // `${targetKey}\0${prop}` -> Set<nodeKey>
  const propForwards = new Map(); // `${targetKey}\0${prop}` -> Map<`${callerKey}\0${callerProp}`, boolean /* viaList */>
  const addPropTarget = (slotKey, target) => {
    let set = propTargets.get(slotKey);
    if (!set) { set = new Set(); propTargets.set(slotKey, set); }
    set.add(target);
  };
  const addPropForward = (slotKey, sourceSlotKey, viaList) => {
    let map = propForwards.get(slotKey);
    if (!map) { map = new Map(); propForwards.set(slotKey, map); }
    map.set(sourceSlotKey, (map.get(sourceSlotKey) ?? false) || viaList);
  };

  const fnRecords = new Map(); // nodeKey -> rec
  for (const [modPath, compiled] of entryModules) {
    for (const [fnId, rec] of compiled.recursion.functions) {
      fnRecords.set(`${modPath}#${fnId}`, rec);
    }
  }

  for (const [modPath, compiled] of entryModules) {
    const modRec = compiled.recursion;
    for (const [fnId, rec] of modRec.functions) {
      const fromKey = `${modPath}#${fnId}`;

      // Fail closed if a JSX-producing function has opaque/untracked props usage.
      if (rec.opaqueProps && rec.hasJsx) return true;

      if (rec.emitsList) addEdge(fromKey, SM_LIST);
      if (rec.nestedList) addEdge(SM_LIST, SM_LIST);

      for (const call of rec.calls) {
        const resolved = resolveRef(modPath, call.target);
        if (resolved === 'opaque') return true;
        if (resolved === 'solid') {
          if (call.isJsxTag) return true;
          continue;
        }
        if (resolved === 'external') {
          if (call.isJsxTag) return true;
          continue;
        }
        addEdge(call.fromList ? SM_LIST : fromKey, resolved);
      }

      for (const spreadTarget of rec.spreadCalls) {
        const resolved = resolveRef(modPath, spreadTarget);
        if (resolved === 'opaque' || resolved === 'external' || resolved === 'solid') return true;
        const targetRec = fnRecords.get(resolved);
        if (!targetRec) return true;
        const forwardsProps = targetRec.passedProps.some(p => p.forwardsProps.length > 0);
        if (targetRec.renderedProps.size > 0 || targetRec.opaqueProps || targetRec.opaquePropNames?.size > 0 || targetRec.spreadCalls.length > 0 || forwardsProps) {
          return true;
        }
      }

      for (const passed of rec.passedProps) {
        const targetKey = resolveRef(modPath, passed.target);
        if (targetKey === 'opaque') return true;
        if (targetKey === 'external' || targetKey === 'solid') continue;
        const targetRec = fnRecords.get(targetKey);
        if (targetRec?.opaqueProps) return true;
        const slotKey = `${targetKey}\0${passed.prop}`;
        if (passed.emitsList) addPropTarget(slotKey, SM_LIST);
        for (const item of passed.targets) {
          const resolved = resolveRef(modPath, item.target);
          if (resolved === 'opaque') return true;
          if (resolved === 'external' || resolved === 'solid') {
            if (item.isJsxTag) return true;
            continue;
          }
          addPropTarget(slotKey, resolved);
        }
        for (const fwd of passed.forwardsProps) {
          addPropForward(slotKey, `${fromKey}\0${fwd.prop}`, fwd.inList);
        }
      }
    }
  }

  // Fixed-point propagate forwarded props (preserving list context on forwarded slots)
  let changed = true;
  while (changed) {
    changed = false;
    for (const [slotKey, sources] of propForwards) {
      let dest = propTargets.get(slotKey);
      for (const [srcKey, viaList] of sources) {
        const srcTargets = propTargets.get(srcKey);
        if (!srcTargets) continue;
        if (!dest) { dest = new Set(); propTargets.set(slotKey, dest); }
        for (const target of srcTargets) {
          if (viaList) addEdge(SM_LIST, target);
          if (!dest.has(target)) {
            dest.add(target);
            changed = true;
          }
        }
      }
    }
  }

  // Materialize renderedProps edges
  for (const [fnKey, rec] of fnRecords) {
    for (const [propName, info] of rec.renderedProps) {
      const targets = propTargets.get(`${fnKey}\0${propName}`);
      if (!targets) continue;
      for (const target of targets) {
        addEdge(fnKey, target);
        if (info.inList) addEdge(SM_LIST, target);
      }
    }
  }

  // Compute which functions can reach JSX (directly or transitively through edges).
  // Fail closed if ANY JSX-reaching local function or imported TSX function escaped as a value.
  const reachesJsx = new Set();
  for (const [fnKey, rec] of fnRecords) {
    if (rec.hasJsx || rec.emitsList || rec.nestedList) reachesJsx.add(fnKey);
  }
  let reachChanged = true;
  while (reachChanged) {
    reachChanged = false;
    for (const [from, nexts] of edges) {
      if (reachesJsx.has(from)) continue;
      for (const next of nexts) {
        if (next === SM_LIST || reachesJsx.has(next)) {
          reachesJsx.add(from);
          reachChanged = true;
          break;
        }
      }
    }
  }

  // Fail closed when a prop receiving JSX/lists/JSX-reaching functions is read via an untracked/opaque path (II-P0-3)
  for (const [fnKey, rec] of fnRecords) {
    if (rec.opaquePropNames?.size) {
      for (const propName of rec.opaquePropNames) {
        const targets = propTargets.get(`${fnKey}\0${propName}`);
        if (!targets) continue;
        for (const target of targets) {
          if (target === SM_LIST || reachesJsx.has(target)) return true;
        }
      }
    }
  }

    for (const [modPath, compiled] of entryModules) {
    const modRec = compiled.recursion;
    for (const fnId of modRec.escapedLocalFns ?? []) {
      const key = `${modPath}#${fnId}`;
      if (reachesJsx.has(key)) return true;
    }
    for (const imp of modRec.escapedImports ?? []) {
      const resolved = resolveRef(modPath, { kind: 'import', ...imp });
      if (resolved === 'opaque') return true;
      if (resolved !== 'external' && resolved !== 'solid' && reachesJsx.has(resolved)) return true;
    }
  }

  // Standard 3-color DFS cycle detection across JSX/list-reaching nodes (pure non-JSX JS recursion cannot re-enter WXML)
  const isTemplateNode = node => node === SM_LIST || reachesJsx.has(node);
  const color = new Map(); // 0/undef = unvisited, 1 = visiting, 2 = done
  const hasCycle = node => {
    color.set(node, 1);
    const nexts = edges.get(node);
    if (nexts) {
      for (const next of nexts) {
        if (!isTemplateNode(next)) continue;
        const c = color.get(next) ?? 0;
        if (c === 1) return true;
        if (c === 0 && hasCycle(next)) return true;
      }
    }
    color.set(node, 2);
    return false;
  };

  for (const node of edges.keys()) {
    if (isTemplateNode(node) && (color.get(node) ?? 0) === 0 && hasCycle(node)) return true;
  }
  return false;
}
