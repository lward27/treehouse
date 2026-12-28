import type { Node } from 'web-tree-sitter';
import type { Facts, ImportedName, Sym, SymbolKind } from '../types.ts';
import { addRef, addSymbol, addValueRefs, baseType, child, field, fieldText, kids, rootScope, type Scope } from './common.ts';

export function extractRust(root: Node, f: Facts): void {
  walkKids(root, rootScope(), f);
}

const walkKids = (n: Node, s: Scope, f: Facts) => { for (const c of kids(n)) walk(c, s, f); };
const isPub = (n: Node) => kids(n).some((c) => c.type === 'visibility_modifier');
const isTest = (n: Node) => {
  for (let p = n.previousNamedSibling; p && (p.type === 'attribute_item' || /comment/.test(p.type)); p = p.previousNamedSibling) {
    if (/#\[(\w+::)?test\b/.test(p.text)) return true;
  }
  return false;
};

function walk(n: Node, s: Scope, f: Facts): void {
  switch (n.type) {
    case 'function_item':
    case 'function_signature_item': {
      const name = fieldText(n, 'name')!;
      const body = field(n, 'body');
      const kind: SymbolKind = isTest(n) ? 'test' : s.type ? 'method' : 'function';
      const sym = addSymbol(f, n, { name, kind, parent: s.type ?? s.owner, body, exported: isPub(n) });
      const inner = child(s, { owner: sym.qname });
      const params = field(n, 'parameters');
      if (params) {
        for (const p of kids(params)) {
          const pattern = fieldText(p, 'pattern')?.replace(/^mut\s+/, '');
          const t = baseType(fieldText(p, 'type'));
          if (pattern && t) inner.vars.set(pattern, t);
        }
        walk(params, inner, f);
      }
      const ret = field(n, 'return_type');
      if (ret) walk(ret, inner, f);
      if (body) walkKids(body, inner, f);
      return;
    }
    case 'struct_item':
    case 'union_item':
    case 'enum_item':
    case 'type_item': {
      const kind: SymbolKind = n.type === 'enum_item' ? 'enum' : n.type === 'type_item' ? 'type' : 'struct';
      const body = field(n, 'body');
      const sym = addSymbol(f, n, { name: fieldText(n, 'name')!, kind, parent: s.owner, body, exported: isPub(n) });
      if (body) {
        for (const fd of kids(body).filter((c) => c.type === 'field_declaration')) {
          const t = baseType(fieldText(fd, 'type'));
          if (t) ((sym as Sym & { fields?: Record<string, string> }).fields ??= {})[`self.${fieldText(fd, 'name')}`] = t;
        }
        walkKids(body, child(s, { owner: sym.qname }), f);
      }
      return;
    }
    case 'trait_item': {
      const body = field(n, 'body');
      const sym = addSymbol(f, n, { name: fieldText(n, 'name')!, kind: 'trait', parent: s.owner, body, exported: isPub(n) });
      if (body) walkKids(body, child(s, { owner: sym.qname, type: sym.qname }), f);
      return;
    }
    case 'impl_item': {
      const type = baseType(fieldText(n, 'type'));
      const trait = baseType(fieldText(n, 'trait'));
      const body = field(n, 'body');
      if (!type || !body) return walkKids(n, s, f);
      if (trait) {
        // Recorded on the type when declared here; otherwise as a module-level reference.
        const sym = f.symbols.find((x) => x.qname === type);
        if (sym) (sym.implements ??= []).push(trait);
        else addRef(f, s, n, 'ref', trait);
      }
      walkKids(body, child(s, { owner: type, type }), f);
      return;
    }
    case 'const_item':
    case 'static_item':
      addSymbol(f, n, { name: fieldText(n, 'name')!, kind: 'constant', parent: s.type ?? s.owner, body: field(n, 'value'), exported: isPub(n) });
      return walkKids(n, s, f);
    case 'macro_definition':
      addSymbol(f, n, { name: `${fieldText(n, 'name')}!`, kind: 'function', parent: s.owner, exported: true });
      return;
    case 'mod_item': {
      const name = fieldText(n, 'name')!;
      const body = field(n, 'body');
      if (!body) {
        f.imports.push({ spec: `mod::${name}`, names: [], namespace: name, line: n.startPosition.row + 1 });
        return;
      }
      const sym = addSymbol(f, n, { name, kind: 'module', parent: s.owner, body, exported: isPub(n) });
      walkKids(body, child(s, { owner: sym.qname }), f);
      return;
    }
    case 'use_declaration': {
      const arg = field(n, 'argument');
      if (arg) useTree(arg, '', f, isPub(n), n.startPosition.row + 1);
      return;
    }
    case 'let_declaration': {
      const pattern = fieldText(n, 'pattern')?.replace(/^mut\s+/, '');
      const value = field(n, 'value');
      let t = baseType(fieldText(n, 'type'));
      if (!t && value) {
        const m = /^&?(?:mut\s+)?(?:\w+::)*([A-Z]\w*)\s*(?:::\s*(?:new|default|with_\w+|from\w*|open|connect)\b|\{)/.exec(value.text);
        if (m) t = m[1];
      }
      if (pattern && t) s.vars.set(pattern, t);
      return walkKids(n, s, f);
    }
    case 'call_expression': {
      let callee = field(n, 'function');
      if (callee?.type === 'generic_function') callee = field(callee, 'function');
      if (callee?.type === 'identifier') addRef(f, s, n, 'call', callee.text);
      else if (callee?.type === 'scoped_identifier') {
        addRef(f, s, n, 'call', fieldText(callee, 'name')!, fieldText(callee, 'path')?.replace(/\s+/g, ''));
      } else if (callee?.type === 'field_expression') {
        const value = field(callee, 'value')!;
        addRef(f, s, n, 'call', fieldText(callee, 'field')!, value.text.replace(/\s+/g, '').slice(0, 80));
        walk(value, s, f);
      } else if (callee) walk(callee, s, f);
      const args = field(n, 'arguments');
      if (args) { addValueRefs(f, s, args); walk(args, s, f); }
      return;
    }
    case 'macro_invocation': {
      const name = fieldText(n, 'macro');
      if (name) addRef(f, s, n, 'call', `${name.split('::').pop()}!`);
      return;
    }
    case 'type_identifier':
      addRef(f, s, n, 'ref', n.text);
      return;
    default:
      return walkKids(n, s, f);
  }
}

/** Flatten `a::{b, c::{d as e}, *}` into one import per module path. */
function useTree(n: Node, prefix: string, f: Facts, reexport: boolean, line: number) {
  const join = (a: string, b: string) => (a ? `${a}::${b}` : b);
  const add = (spec: string, names: ImportedName[], star = false) => {
    const last = f.imports[f.imports.length - 1];
    if (last && last.line === line && last.spec === spec && !star) last.names.push(...names);
    else f.imports.push({ spec, names, reexport: reexport || undefined, star: star || undefined, line });
  };
  switch (n.type) {
    case 'scoped_use_list': {
      const path = fieldText(n, 'path');
      const list = field(n, 'list');
      if (list) for (const c of kids(list)) useTree(c, path ? join(prefix, path) : prefix, f, reexport, line);
      return;
    }
    case 'use_list':
      for (const c of kids(n)) useTree(c, prefix, f, reexport, line);
      return;
    case 'use_wildcard':
      add(join(prefix, n.text.replace(/::\*$/, '').replace(/^\*$/, '')), [], true);
      return;
    default: {
      const alias = n.type === 'use_as_clause' ? fieldText(n, 'alias') : undefined;
      const path = (n.type === 'use_as_clause' ? fieldText(n, 'path')! : n.text).replace(/\s+/g, '');
      const full = path === 'self' ? prefix : join(prefix, path);
      const cut = full.lastIndexOf('::');
      const leaf = cut >= 0 ? full.slice(cut + 2) : full;
      add(cut >= 0 ? full.slice(0, cut) : '', [{ name: leaf, alias: alias ?? leaf }]);
    }
  }
}
