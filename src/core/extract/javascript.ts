import type { Node } from 'web-tree-sitter';
import type { Facts, Import } from '../types.ts';
import { addRef, addSymbol, addValueRefs, baseType, child, field, fieldText, kids, rootScope, type Scope } from './common.ts';

const FN_VALUES = new Set(['arrow_function', 'function_expression', 'generator_function']);
const unquote = (s: string) => s.replace(/^['"`]|['"`]$/g, '');

export function extractJs(root: Node, f: Facts): void {
  walk(root, rootScope(), f, false);
}

function walkKids(n: Node, s: Scope, f: Facts, exported = false) {
  for (const c of kids(n)) walk(c, s, f, exported);
}

function walk(n: Node, s: Scope, f: Facts, exported: boolean, docNode?: Node): void {
  switch (n.type) {
    case 'import_statement': return importStatement(n, f);
    case 'export_statement': return exportStatement(n, s, f);
    case 'function_declaration':
    case 'generator_function_declaration':
      return fn(n, n, fieldText(n, 'name') ?? 'default', s, f, exported, docNode);
    case 'class_declaration':
    case 'abstract_class_declaration':
    case 'class': {
      const name = fieldText(n, 'name');
      if (!name) return walkKids(n, s, f);
      const body = field(n, 'body');
      const sym = addSymbol(f, n, { name, kind: 'class', parent: s.owner, body, exported, docNode });
      for (const h of kids(n).filter((c) => c.type === 'class_heritage')) heritage(h, sym, s, f);
      if (body) walkKids(body, child(s, { owner: sym.qname, type: sym.qname }), f, exported);
      return;
    }
    case 'interface_declaration': {
      const body = field(n, 'body');
      const sym = addSymbol(f, n, { name: fieldText(n, 'name')!, kind: 'interface', parent: s.owner, body, exported, docNode });
      for (const c of kids(n).filter((c) => c.type === 'extends_type_clause')) {
        sym.extends = kids(c).map((t) => baseType(t.text)).filter((x): x is string => !!x);
      }
      if (body) walkKids(body, child(s, { owner: sym.qname, type: sym.qname }), f, exported);
      return;
    }
    case 'method_signature':
    case 'abstract_method_signature':
      addSymbol(f, n, { name: fieldText(n, 'name')!, kind: 'method', parent: s.owner, exported, docNode });
      return walkKids(n, s, f);
    case 'type_alias_declaration':
    case 'enum_declaration':
      addSymbol(f, n, {
        name: fieldText(n, 'name')!, kind: n.type === 'enum_declaration' ? 'enum' : 'type',
        parent: s.owner, body: field(n, 'body'), exported, docNode,
      });
      return walkKids(n, s, f);
    case 'method_definition':
      return fn(n, n, fieldText(n, 'name')!, s, f, exported, docNode, 'method');
    case 'public_field_definition':
    case 'field_definition': {
      const name = fieldText(n, 'name') ?? fieldText(n, 'property');
      const value = field(n, 'value');
      const t = baseType(fieldText(n, 'type')) ?? constructed(value);
      if (name && t) s.vars.set(`this.${name}`, t);
      if (name && value && FN_VALUES.has(value.type)) return fn(n, value, name, s, f, exported, docNode, 'method');
      return walkKids(n, s, f);
    }
    case 'lexical_declaration':
    case 'variable_declaration':
      for (const d of kids(n).filter((c) => c.type === 'variable_declarator')) declarator(d, n, s, f, exported, docNode);
      return;
    case 'call_expression': {
      const callee = field(n, 'function');
      const args = field(n, 'arguments');
      if (callee?.type === 'identifier' && callee.text === 'require' && args) return requireCall(n, args, f);
      if (callee?.type === 'import' && args) return requireCall(n, args, f);
      if (callee?.type === 'identifier') addRef(f, s, n, 'call', callee.text);
      else if (callee?.type === 'member_expression') {
        const prop = fieldText(callee, 'property');
        const obj = field(callee, 'object');
        if (prop && obj) addRef(f, s, n, 'call', prop, receiverText(obj));
        if (obj) walk(obj, s, f, false);
      } else if (callee) walk(callee, s, f, false);
      if (args) { addValueRefs(f, s, args); walk(args, s, f, false); }
      return;
    }
    case 'new_expression': {
      const c = field(n, 'constructor');
      if (c?.type === 'identifier') addRef(f, s, n, 'call', c.text);
      else if (c?.type === 'member_expression') addRef(f, s, n, 'call', fieldText(c, 'property')!, receiverText(field(c, 'object')!));
      const args = field(n, 'arguments');
      if (args) walk(args, s, f, false);
      return;
    }
    case 'jsx_opening_element':
    case 'jsx_self_closing_element': {
      const name = fieldText(n, 'name');
      if (name && /^[A-Z]/.test(name)) addRef(f, s, n, 'call', name);
      return walkKids(n, s, f);
    }
    case 'type_identifier':
      addRef(f, s, n, 'ref', n.text);
      return;
    case 'assignment_expression': {
      const left = field(n, 'left');
      const t = constructed(field(n, 'right'));
      if (left && t) s.vars.set(receiverText(left), t);
      return walkKids(n, s, f);
    }
    default:
      return walkKids(n, s, f, exported);
  }
}

const receiverText = (n: Node) => n.text.replace(/[\s?!]+/g, '').slice(0, 80);

function constructed(value: Node | undefined): string | undefined {
  let v = value;
  if (v?.type === 'await_expression') v = kids(v)[0];
  return v?.type === 'new_expression' ? baseType(fieldText(v, 'constructor')) : undefined;
}

function paramTypes(fnNode: Node, scope: Scope, outer: Scope) {
  const params = field(fnNode, 'parameters');
  if (!params) return;
  for (const p of kids(params)) {
    const pattern = field(p, 'pattern');
    const t = baseType(fieldText(p, 'type'));
    if (!pattern || !t) continue;
    scope.vars.set(pattern.text, t);
    // `constructor(private db: Db)` also declares a field.
    if (/^(private|public|protected|readonly)\b/.test(p.text)) {
      scope.vars.set(`this.${pattern.text}`, t);
      outer.vars.set(`this.${pattern.text}`, t);
    }
  }
}

function fn(
  decl: Node, fnNode: Node, name: string, s: Scope, f: Facts, exported: boolean, docNode?: Node, kind: 'function' | 'method' = 'function',
) {
  const body = field(fnNode, 'body');
  const sym = addSymbol(f, decl, { name, kind, parent: s.owner, body, exported, docNode });
  const inner = child(s, { owner: sym.qname });
  paramTypes(fnNode, inner, s);
  for (const c of kids(fnNode)) if (c.type !== 'identifier' && c.type !== 'property_identifier') walk(c, inner, f, false);
}

function declarator(d: Node, decl: Node, s: Scope, f: Facts, exported: boolean, docNode?: Node) {
  const nameNode = field(d, 'name');
  const value = field(d, 'value');
  if (!nameNode) return;
  if (value?.type === 'call_expression' && fieldText(value, 'function') === 'require') {
    const spec = kids(field(value, 'arguments')!)[0];
    if (spec?.type === 'string') {
      const imp: Import = { spec: unquote(spec.text), names: [], line: d.startPosition.row + 1 };
      if (nameNode.type === 'identifier') imp.namespace = nameNode.text;
      else for (const p of kids(nameNode)) {
        const key = fieldText(p, 'key') ?? p.text;
        imp.names.push({ name: key, alias: fieldText(p, 'value') ?? key });
      }
      f.imports.push(imp);
      return;
    }
  }
  if (nameNode.type === 'identifier') {
    const t = baseType(fieldText(d, 'type')) ?? constructed(value);
    if (t) s.vars.set(nameNode.text, t);
    if (value && FN_VALUES.has(value.type)) return fn(decl, value, nameNode.text, s, f, exported, docNode);
    if (s.owner === '' && decl.text.startsWith('const')) {
      const sym = addSymbol(f, decl, { name: nameNode.text, kind: 'constant', body: value, exported, docNode });
      if (value) walk(value, child(s, { owner: sym.qname }), f, false);
      return;
    }
  }
  for (const c of kids(d)) if (c !== nameNode) walk(c, s, f, false);
}

function heritage(h: Node, sym: { extends?: string[]; implements?: string[] }, s: Scope, f: Facts) {
  const names = (n: Node) => kids(n).map((t) => baseType(t.text)).filter((x): x is string => !!x);
  const clauses = kids(h);
  // JavaScript puts the expression directly under class_heritage.
  if (clauses.every((c) => c.type !== 'extends_clause' && c.type !== 'implements_clause')) {
    sym.extends = names(h);
    return;
  }
  for (const c of clauses) {
    if (c.type === 'extends_clause') sym.extends = [baseType(fieldText(c, 'value'))].filter((x): x is string => !!x);
    else sym.implements = names(c);
  }
}

function importStatement(n: Node, f: Facts) {
  const source = field(n, 'source');
  if (!source) return;
  const imp: Import = { spec: unquote(source.text), names: [], line: n.startPosition.row + 1 };
  for (const clause of kids(n).filter((c) => c.type === 'import_clause')) {
    for (const c of kids(clause)) {
      if (c.type === 'identifier') imp.default = c.text;
      else if (c.type === 'namespace_import') imp.namespace = kids(c)[0]?.text;
      else if (c.type === 'named_imports') {
        for (const sp of kids(c)) {
          const name = fieldText(sp, 'name');
          if (name) imp.names.push({ name, alias: fieldText(sp, 'alias') ?? name });
        }
      }
    }
  }
  f.imports.push(imp);
}

function requireCall(n: Node, args: Node, f: Facts) {
  const spec = kids(args)[0];
  if (spec?.type === 'string') f.imports.push({ spec: unquote(spec.text), names: [], line: n.startPosition.row + 1 });
}

function exportStatement(n: Node, s: Scope, f: Facts) {
  const source = field(n, 'source');
  const clause = kids(n).find((c) => c.type === 'export_clause');
  if (source) {
    const imp: Import = { spec: unquote(source.text), names: [], reexport: true, line: n.startPosition.row + 1 };
    if (clause) {
      for (const sp of kids(clause)) {
        const name = fieldText(sp, 'name');
        if (name) imp.names.push({ name, alias: fieldText(sp, 'alias') ?? name });
      }
    } else {
      const ns = kids(n).find((c) => c.type === 'namespace_export');
      if (ns) imp.namespace = kids(ns)[0]?.text;
      else imp.star = true;
    }
    f.imports.push(imp);
    return;
  }
  const aliases = (f.exportAliases ??= {});
  const isDefault = n.children.some((c) => c?.type === 'default');
  if (clause) {
    for (const sp of kids(clause)) {
      const name = fieldText(sp, 'name');
      if (name) aliases[fieldText(sp, 'alias') ?? name] = name;
    }
    return;
  }
  const decl = field(n, 'declaration');
  const before = f.symbols.length;
  if (decl) walk(decl, s, f, true, n);
  else for (const c of kids(n)) walk(c, s, f, true, n);
  if (isDefault) {
    const value = field(n, 'value');
    const local = f.symbols[before]?.qname ?? (value?.type === 'identifier' ? value.text : undefined);
    if (local) aliases.default = local;
  }
}
