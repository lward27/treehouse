import type { Node } from 'web-tree-sitter';
import type { Facts, Import } from '../types.ts';
import { addRef, addSymbol, addValueRefs, baseType, child, field, fieldText, kids, rootScope, type Scope } from './common.ts';

export function extractPython(root: Node, f: Facts): void {
  walk(root, rootScope(), f);
}

const walkKids = (n: Node, s: Scope, f: Facts) => { for (const c of kids(n)) walk(c, s, f); };

function walk(n: Node, s: Scope, f: Facts, decorated?: Node): void {
  switch (n.type) {
    case 'decorated_definition': {
      for (const d of kids(n).filter((c) => c.type === 'decorator')) walk(d, s, f);
      const def = field(n, 'definition');
      if (def) walk(def, s, f, n);
      return;
    }
    case 'function_definition': {
      const name = fieldText(n, 'name')!;
      const body = field(n, 'body');
      const kind = s.type && s.owner === s.type ? 'method' : 'function';
      const sym = addSymbol(f, n, { name, kind, parent: s.owner, body, exported: !name.startsWith('_') });
      docstring(sym, body);
      if (decorated) sym.line = decorated.startPosition.row + 1;
      const inner = child(s, { owner: sym.qname });
      const params = field(n, 'parameters');
      if (params) {
        for (const p of kids(params)) {
          const t = baseType(fieldText(p, 'type'));
          const id = fieldText(p, 'name') ?? kids(p).find((c) => c.type === 'identifier')?.text;
          if (t && id) inner.vars.set(id, t);
        }
        walk(params, inner, f);
      }
      const ret = field(n, 'return_type');
      if (ret) walk(ret, inner, f);
      if (body) walkKids(body, inner, f);
      return;
    }
    case 'class_definition': {
      const name = fieldText(n, 'name')!;
      const body = field(n, 'body');
      const sym = addSymbol(f, n, { name, kind: 'class', parent: s.owner, body, exported: !name.startsWith('_') });
      docstring(sym, body);
      if (decorated) sym.line = decorated.startPosition.row + 1;
      const supers = field(n, 'superclasses');
      if (supers) {
        sym.extends = kids(supers).filter((c) => c.type !== 'keyword_argument')
          .map((c) => baseType(c.text)).filter((x): x is string => !!x);
      }
      if (body) walkKids(body, child(s, { owner: sym.qname, type: sym.qname }), f);
      return;
    }
    case 'import_statement':
      for (const c of kids(n)) {
        const module = c.type === 'aliased_import' ? fieldText(c, 'name')! : c.text;
        const alias = c.type === 'aliased_import' ? fieldText(c, 'alias') : undefined;
        f.imports.push({ spec: module, names: [], namespace: alias ?? module, line: n.startPosition.row + 1 });
      }
      return;
    case 'import_from_statement': {
      const module = field(n, 'module_name');
      if (!module) return;
      const imp: Import = { spec: module.text, names: [], line: n.startPosition.row + 1 };
      for (const c of kids(n)) {
        if (c.startIndex === module.startIndex) continue;
        if (c.type === 'wildcard_import') imp.star = true;
        else if (c.type === 'aliased_import') imp.names.push({ name: fieldText(c, 'name')!, alias: fieldText(c, 'alias')! });
        else if (c.type === 'dotted_name') imp.names.push({ name: c.text, alias: c.text });
      }
      f.imports.push(imp);
      return;
    }
    case 'assignment': {
      const left = field(n, 'left');
      const right = field(n, 'right');
      if (left && (left.type === 'identifier' || left.type === 'attribute')) {
        let t = baseType(fieldText(n, 'type'));
        if (!t && right?.type === 'call') {
          const callee = baseType(fieldText(right, 'function'));
          if (callee && /^[A-Z]/.test(callee)) t = callee;
        }
        // `self.db = db` carries a parameter's declared type onto the field.
        if (!t && right?.type === 'identifier') t = s.vars.get(right.text);
        if (t) {
          s.vars.set(left.text, t);
          if (left.text.startsWith('self.') && s.type) fieldTypes(f, s.type, left.text, t);
        }
        if (s.owner === '' && left.type === 'identifier' && /^[A-Z][A-Z0-9_]+$/.test(left.text)) {
          addSymbol(f, n, { name: left.text, kind: 'constant', body: right, exported: true });
        }
      }
      return walkKids(n, s, f);
    }
    case 'call': {
      const callee = field(n, 'function');
      const args = field(n, 'arguments');
      if (callee?.type === 'identifier') addRef(f, s, n, 'call', callee.text);
      else if (callee?.type === 'attribute') {
        const obj = field(callee, 'object')!;
        const receiver = obj.text.replace(/\s+/g, '').slice(0, 80);
        addRef(f, s, n, 'call', fieldText(callee, 'attribute')!, receiver.startsWith('super(') ? 'super' : receiver);
        walk(obj, s, f);
      } else if (callee) walk(callee, s, f);
      if (args) { addValueRefs(f, s, args); walk(args, s, f); }
      return;
    }
    case 'type':
      for (const id of n.descendantsOfType('identifier')) if (id && /^[A-Z]/.test(id.text)) addRef(f, s, id, 'ref', id.text);
      return;
    default:
      return walkKids(n, s, f);
  }
}

/** Field types assigned in one method are visible in the class's other methods (resolved by the linker). */
function fieldTypes(f: Facts, type: string, name: string, t: string) {
  const sym = f.symbols.find((s) => s.qname === type);
  if (sym) ((sym as { fields?: Record<string, string> }).fields ??= {})[name] = t;
}

function docstring(sym: { doc?: string }, body: Node | undefined) {
  const first = body && kids(body)[0];
  const str = first?.type === 'expression_statement' ? kids(first)[0] : first;
  if (str?.type !== 'string') return;
  const line = str.text.replace(/^[rbu]*("""|'''|"|')|("""|'''|"|')$/g, '').split('\n').map((l) => l.trim()).find(Boolean);
  if (line) sym.doc = line.slice(0, 160);
}
