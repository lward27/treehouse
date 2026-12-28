import type { Node } from 'web-tree-sitter';
import type { Facts, Sym, SymbolKind } from '../types.ts';
import { addRef, addSymbol, addValueRefs, baseType, child, field, fieldText, kids, rootScope, type Scope } from './common.ts';

export function extractGo(root: Node, f: Facts): void {
  walkKids(root, rootScope(), f);
}

const walkKids = (n: Node, s: Scope, f: Facts) => { for (const c of kids(n)) walk(c, s, f); };
const exported = (name: string) => /^[A-Z]/.test(name);

function paramTypes(list: Node | undefined, s: Scope) {
  if (!list) return;
  for (const p of kids(list)) {
    const t = baseType(fieldText(p, 'type'));
    if (!t) continue;
    for (const id of kids(p).filter((c) => c.type === 'identifier')) s.vars.set(id.text, t);
  }
}

function walk(n: Node, s: Scope, f: Facts): void {
  switch (n.type) {
    case 'package_clause':
      f.packageName = kids(n)[0]?.text;
      return;
    case 'import_spec': {
      const path = fieldText(n, 'path')!.replace(/^["`]|["`]$/g, '');
      const alias = fieldText(n, 'name') ?? path.replace(/\/v\d+$/, '').split('/').pop()!;
      f.imports.push({ spec: path, names: [], namespace: alias, star: alias === '.' || undefined, line: n.startPosition.row + 1 });
      return;
    }
    case 'function_declaration':
    case 'method_declaration': {
      const name = fieldText(n, 'name')!;
      const body = field(n, 'body');
      const receiver = field(n, 'receiver');
      const recvParam = receiver && kids(receiver)[0];
      const type = recvParam && baseType(fieldText(recvParam, 'type'));
      const kind: SymbolKind = type ? 'method' : /^(Test|Benchmark|Fuzz)[A-Z_]/.test(name) ? 'test' : 'function';
      const sym = addSymbol(f, n, { name, kind, parent: type, body, exported: exported(name) });
      const inner = child(s, { owner: sym.qname, type });
      paramTypes(receiver, inner);
      paramTypes(field(n, 'parameters'), inner);
      const recvName = recvParam && fieldText(recvParam, 'name');
      if (recvName && type) inner.vars.set(recvName, type);
      for (const c of kids(n)) if (c.type !== 'identifier' && c.type !== 'field_identifier' && c.startIndex !== receiver?.startIndex) walk(c, inner, f);
      return;
    }
    case 'type_spec':
    case 'type_alias': {
      const name = fieldText(n, 'name')!;
      const type = field(n, 'type')!;
      const kind: SymbolKind = type.type === 'struct_type' ? 'struct' : type.type === 'interface_type' ? 'interface' : 'type';
      const body = kind === 'type' ? undefined : type;
      const sym = addSymbol(f, n, { name, kind, body, exported: exported(name), docNode: n.parent?.type === 'type_declaration' ? n.parent : n }) as Sym & { fields?: Record<string, string> };
      sym.signature = `type ${name} ${kind === 'type' ? type.text.slice(0, 120) : kind}`;
      const inner = child(s, { owner: sym.qname });
      if (kind === 'struct') {
        for (const fd of type.descendantsOfType('field_declaration')) {
          if (!fd) continue;
          const t = baseType(fieldText(fd, 'type'));
          const fname = fieldText(fd, 'name');
          if (t && fname) (sym.fields ??= {})[`.${fname}`] = t;
          else if (t && !fname) (sym.extends ??= []).push(t); // embedded struct
        }
      }
      if (kind === 'interface') {
        for (const m of kids(type)) {
          if (m.type === 'method_elem') {
            const mname = fieldText(m, 'name')!;
            addSymbol(f, m, { name: mname, kind: 'method', parent: sym.qname, exported: exported(mname) });
          }
        }
      }
      walk(type, inner, f);
      return;
    }
    case 'const_spec':
      if (s.owner === '') {
        for (const id of kids(n).filter((c) => c.type === 'identifier')) {
          addSymbol(f, n, { name: id.text, kind: 'constant', body: field(n, 'value'), exported: exported(id.text) });
        }
      }
      return walkKids(n, s, f);
    case 'short_var_declaration':
    case 'var_spec': {
      const left = field(n, 'left') ?? field(n, 'name');
      const right = field(n, 'right') ?? field(n, 'value');
      let t = baseType(fieldText(n, 'type'));
      if (!t && right) {
        const m = /^&?(?:\w+\.)?([A-Z]\w*)\s*\{/.exec(right.text) ?? /^(?:\w+\.)?New([A-Z]\w*)\s*\(/.exec(right.text);
        if (m) t = m[1];
      }
      const id = left?.type === 'expression_list' ? kids(left)[0]?.text : left?.text;
      if (id && t) s.vars.set(id, t);
      return walkKids(n, s, f);
    }
    case 'call_expression': {
      const callee = field(n, 'function');
      if (callee?.type === 'identifier') addRef(f, s, n, 'call', callee.text);
      else if (callee?.type === 'selector_expression') {
        const operand = field(callee, 'operand')!;
        addRef(f, s, n, 'call', fieldText(callee, 'field')!, operand.text.replace(/\s+/g, '').slice(0, 80));
        walk(operand, s, f);
      } else if (callee) walk(callee, s, f);
      const args = field(n, 'arguments');
      if (args) { addValueRefs(f, s, args); walk(args, s, f); }
      return;
    }
    case 'qualified_type':
      addRef(f, s, n, 'ref', fieldText(n, 'name')!, fieldText(n, 'package'));
      return;
    case 'type_identifier':
      addRef(f, s, n, 'ref', n.text);
      return;
    case 'composite_literal':
      return walkKids(n, s, f);
    default:
      return walkKids(n, s, f);
  }
}
