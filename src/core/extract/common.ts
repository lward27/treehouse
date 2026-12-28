import type { Node } from 'web-tree-sitter';
import type { Facts, Ref, Sym, SymbolKind } from '../types.ts';

export const kids = (n: Node): Node[] => n.namedChildren.filter((c): c is Node => c !== null);
export const field = (n: Node, name: string): Node | undefined => n.childForFieldName(name) ?? undefined;
export const fieldText = (n: Node, name: string): string | undefined => field(n, name)?.text;

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

/** Declaration text up to (not including) its body. */
export function signatureOf(decl: Node, body: Node | undefined): string {
  let text = decl.text;
  if (body) text = text.slice(0, body.startIndex - decl.startIndex);
  text = squash(text).replace(/\s*(\{|=>|:)\s*$/, '');
  return text.length > 200 ? `${text.slice(0, 197)}...` : text;
}

/** First line of the comment block immediately above a node. */
export function leadingDoc(node: Node): string | undefined {
  const lines: string[] = [];
  let row = node.startPosition.row;
  for (let p = node.previousNamedSibling; p && /comment/.test(p.type); p = p.previousNamedSibling) {
    if (row - p.endPosition.row > 1) break;
    row = p.startPosition.row;
    lines.unshift(p.text);
  }
  const first = lines.join('\n').replace(/^\s*(\/\*\*?|\/\/[\/!]?|#)\s?|\*\/\s*$/gm, '').replace(/^\s*\*\s?/gm, '')
    .split('\n').map((l) => l.trim()).find(Boolean);
  return first?.slice(0, 160);
}

/** Lexical scope while walking: enclosing symbol and known variable types. */
export interface Scope {
  /** qname of the enclosing symbol, '' at module level. */
  owner: string;
  /** qname of the enclosing class / impl type. */
  type?: string;
  vars: Map<string, string>;
}

export const rootScope = (): Scope => ({ owner: '', vars: new Map() });
export const child = (s: Scope, patch: Partial<Scope>): Scope => ({ ...s, vars: new Map(s.vars), ...patch });
export const qualify = (parent: string | undefined, name: string) => (parent ? `${parent}.${name}` : name);

export function addSymbol(
  f: Facts, node: Node, o: { name: string; kind: SymbolKind; parent?: string; body?: Node; exported: boolean; docNode?: Node },
): Sym {
  let qname = qualify(o.parent, o.name);
  for (let i = 2; f.symbols.some((s) => s.qname === qname); i++) qname = `${qualify(o.parent, o.name)}~${i}`;
  const sym: Sym = {
    qname, name: o.name, kind: o.kind,
    signature: signatureOf(node, o.body),
    doc: leadingDoc(o.docNode ?? node),
    line: (o.docNode ?? node).startPosition.row + 1,
    endLine: node.endPosition.row + 1,
    exported: o.exported,
    parent: o.parent || undefined,
  };
  f.symbols.push(sym);
  return sym;
}

export function addRef(f: Facts, scope: Scope, node: Node, kind: Ref['kind'], name: string, receiver?: string) {
  const ref: Ref = { from: scope.owner, name, kind, line: node.startPosition.row + 1 };
  if (receiver !== undefined) {
    ref.receiver = receiver;
    const t = scope.vars.get(receiver);
    if (t) ref.receiverType = t;
  }
  f.refs.push(ref);
}

/** `Foo<Bar>`, `&mut Foo`, `*pkg.Foo` -> `Foo`. */
export function baseType(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const t = text.replace(/^[:\s]+/, '').replace(/^(&\s*('\w+\s+)?(mut\s+)?|\*|dyn\s+|impl\s+)+/, '').replace(/[<\[(].*$/s, '').trim();
  const last = t.split(/::|\./).pop();
  return last && /^[A-Za-z_]\w*$/.test(last) ? last : undefined;
}

/** Functions handed to other code (`get(handler)`, `map(s.parse)`) are used without being called here. */
export function addValueRefs(f: Facts, scope: Scope, args: Node) {
  for (let a of kids(args)) {
    if (a.type === 'keyword_argument') a = field(a, 'value') ?? a;
    if (a.type === 'identifier') {
      if (!scope.vars.has(a.text)) addRef(f, scope, a, 'ref', a.text);
    } else {
      const [obj, prop] = a.type === 'member_expression' ? ['object', 'property'] : a.type === 'selector_expression' ? ['operand', 'field']
        : a.type === 'attribute' ? ['object', 'attribute'] : a.type === 'scoped_identifier' ? ['path', 'name'] : [];
      const receiver = obj && fieldText(a, obj);
      if (receiver && prop) addRef(f, scope, a, 'ref', fieldText(a, prop)!, receiver.replace(/\s+/g, '').slice(0, 80));
    }
  }
}
