export type StructureFormat = 'json' | 'jsonc' | 'xml';

export type StructureSide = {
  name: string;
  format: StructureFormat;
  value: string;
  original: string;
  draft: boolean;
};

type Node = {
  kind: string;
  value?: string;
  children?: Map<string, Node>;
  order?: string[];
};

type Change = {
  action: '추가' | '삭제' | '변경';
  path: string[];
};

const maxBytes = 256 * 1024;
const maxDepth = 64;
const maxNodes = 4096;

class StructureError extends Error {}

class Reader {
  offset = 0;
  nodes = 0;

  constructor(readonly source: string) {}

  starts(token: string) {
    return this.source.startsWith(token, this.offset);
  }

  take(token: string) {
    if (!this.starts(token)) return false;
    this.offset += token.length;
    return true;
  }

  expect(token: string) {
    if (!this.take(token)) this.invalid();
  }

  match(pattern: RegExp) {
    pattern.lastIndex = this.offset;
    const result = pattern.exec(this.source);
    if (result) this.offset += result[0].length;
    return result;
  }

  until(end: string) {
    const stop = this.source.indexOf(end, this.offset);
    if (stop < 0) return this.invalid();
    const text = this.source.slice(this.offset, stop);
    this.offset = stop + end.length;
    return text;
  }

  count(depth = 0) {
    if (depth > maxDepth)
      throw new StructureError(
        `중첩 깊이는 ${maxDepth}단계까지 비교할 수 있습니다.`,
      );
    if (++this.nodes > maxNodes)
      throw new StructureError(
        `구조 항목은 ${maxNodes}개까지 비교할 수 있습니다.`,
      );
  }

  invalid(): never {
    throw new StructureError('구문이 올바르지 않습니다.');
  }
}

function checkName(name: string) {
  if (name.length > 512) throw new StructureError('경로 이름이 너무 깁니다.');
  return name;
}

const jsonString =
  /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
const jsonNumber = /(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?/y;

function decimal(
  negative: string,
  whole: string,
  fraction = '',
  exponent = '0',
) {
  // Compare decimal values without rounding large integers or underflowing.
  const significant = (whole + fraction).replace(/^0+/, '');
  const digits = significant.replace(/0+$/, '');
  const power = exponent.replace(/^([+-]?)0+/, '$1');
  if (power.replace(/^[+-]/, '').length > 64)
    throw new StructureError('JSON 숫자의 지수가 너무 깁니다.');
  if (!digits) return '0';
  const scale = BigInt(/[0-9]$/.test(power) ? power : '0');
  return `${negative}${digits}e${scale + BigInt(significant.length - digits.length - fraction.length)}`;
}

function parseJson(source: string, comments: boolean) {
  const reader = new Reader(source);

  function spaces() {
    for (;;) {
      reader.match(/[ \t\r\n]+/y);
      if (!comments) return;
      if (reader.take('//')) reader.match(/[^\r\n]+/y);
      else if (reader.take('/*')) reader.until('*/');
      else return;
    }
  }

  function value(depth: number): Node {
    reader.count(depth);
    spaces();
    const object = reader.take('{');
    if (object || reader.take('[')) {
      const children = new Map<string, Node>();
      const end = object ? '}' : ']';
      spaces();
      if (!reader.take(end)) {
        for (;;) {
          let key = `[${children.size}]`;
          if (object) {
            const quoted = reader.match(jsonString);
            if (!quoted) return reader.invalid();
            const name: string = JSON.parse(quoted[0]);
            key = `[${JSON.stringify(checkName(name))}]`;
            if (children.has(key))
              throw new StructureError('중복 JSON 객체 키가 있습니다.');
            spaces();
            reader.expect(':');
          }
          children.set(key, value(depth + 1));
          spaces();
          if (reader.take(end)) break;
          reader.expect(',');
          spaces();
          if (comments && reader.take(end)) break;
        }
      }
      return { kind: object ? 'object' : 'array', children };
    }
    const string = reader.match(jsonString);
    if (string) return { kind: 'string', value: JSON.parse(string[0]) };
    const number = reader.match(jsonNumber);
    if (number)
      return {
        kind: 'number',
        value: decimal(number[1], number[2], number[3], number[4]),
      };
    const literal = reader.match(/true|false|null/y);
    if (literal) return { kind: literal[0] };
    return reader.invalid();
  }

  const root = value(1);
  spaces();
  if (reader.offset !== source.length) reader.invalid();
  return root;
}

// XML 1.0 NCName (Name without a colon), with an optional namespace prefix.
const nameStart = String.raw`A-Z_a-z\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u02FF\u0370-\u037D\u037F-\u1FFF\u200C-\u200D\u2070-\u218F\u2C00-\u2FEF\u3001-\uD7FF\uF900-\uFDCF\uFDF0-\uFFFD\u{10000}-\u{EFFFF}`;
const nameTail = String.raw`0-9.\-\u00B7\u0300-\u036F\u203F-\u2040`;
const ncName = `[${nameStart}][${nameStart}${nameTail}]*`;
const qName = new RegExp(`${ncName}(?::${ncName})?`, 'uy');
const instructionName = new RegExp(ncName, 'uy');
const invalidXmlChar =
  /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;
const xmlUri = 'http://www.w3.org/XML/1998/namespace';
const xmlnsUri = 'http://www.w3.org/2000/xmlns/';
const entities = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['apos', "'"],
  ['quot', '"'],
]);

function parseXml(text: string): Node {
  // Parse data only. No DOM, DTD, stylesheet processing or resource resolver.
  const reader = new Reader(text.replace(/\r\n?/g, '\n'));
  if (invalidXmlChar.test(reader.source)) reader.invalid();
  const spaces = () => reader.match(/[ \t\n]+/y);
  const name = (pattern = qName) => {
    const token = reader.match(pattern);
    return token ? checkName(token[0]) : reader.invalid();
  };

  function decode(raw: string) {
    return raw.replace(/&([^&;]*);|&/g, (_, ref: string | undefined) => {
      if (ref === undefined) return reader.invalid();
      const entity = entities.get(ref);
      if (entity !== undefined) return entity;
      let point: number;
      if (/^#[0-9]+$/.test(ref)) point = Number(ref.slice(1));
      else if (/^#x[0-9a-fA-F]+$/.test(ref))
        point = Number.parseInt(ref.slice(2), 16);
      else return reader.invalid();
      if (point > 0x10ffff) return reader.invalid();
      const char = String.fromCodePoint(point);
      return invalidXmlChar.test(char) ? reader.invalid() : char;
    });
  }

  function misc() {
    if (reader.take('<!--')) {
      const comment = reader.until('-->');
      if (comment.includes('--') || comment.endsWith('-')) reader.invalid();
    } else if (reader.take('<?')) {
      if (name(instructionName).toLowerCase() === 'xml') reader.invalid();
      if (!reader.take('?>')) {
        if (!spaces()) reader.invalid();
        reader.until('?>');
      }
    } else if (reader.starts('<!DOCTYPE')) {
      throw new StructureError('XML DTD는 지원하지 않습니다.');
    } else return false;
    return true;
  }

  function outsideRoot() {
    do {
      spaces();
    } while (misc());
  }

  function element(
    depth: number,
    inherited: Map<string, string>,
  ): { label: string; node: Node } {
    reader.count(depth);
    reader.expect('<');
    const tag = name();
    const attributes = new Map<string, string>();
    let empty = false;
    for (;;) {
      const separated = spaces();
      empty = reader.take('/>');
      if (empty || reader.take('>')) break;
      if (!separated) reader.invalid();
      reader.count();
      const attribute = name();
      if (attributes.has(attribute))
        throw new StructureError('중복 XML 속성이 있습니다.');
      spaces();
      reader.expect('=');
      spaces();
      const quoted = reader.match(/"[^"<]*"|'[^'<]*'/y);
      if (!quoted) return reader.invalid();
      attributes.set(
        attribute,
        decode(quoted[0].slice(1, -1).replace(/[\t\n]/g, ' ')),
      );
    }

    let namespaces = inherited;
    for (const [attribute, uri] of attributes) {
      if (attribute !== 'xmlns' && !attribute.startsWith('xmlns:')) continue;
      const prefix = attribute === 'xmlns' ? '' : attribute.slice(6);
      if (
        prefix === 'xmlns' ||
        uri === xmlnsUri ||
        (prefix === 'xml') !== (uri === xmlUri) ||
        (prefix && !uri)
      )
        reader.invalid();
      if (namespaces === inherited) namespaces = new Map(inherited);
      namespaces.set(prefix, checkName(uri));
    }

    function expanded(raw: string, attribute: boolean) {
      const colon = raw.indexOf(':');
      const local = raw.slice(colon + 1);
      if (attribute && colon < 0) return local;
      const uri = namespaces.get(colon < 0 ? '' : raw.slice(0, colon));
      if (colon >= 0 && !uri) reader.invalid();
      return uri ? checkName(`{${JSON.stringify(uri)}}${local}`) : local;
    }

    const label = expanded(tag, false);
    const children = new Map<string, Node>();
    const order: string[] = [];
    for (const [attribute, value] of attributes) {
      if (attribute === 'xmlns' || attribute.startsWith('xmlns:')) continue;
      const key = `/@${expanded(attribute, true)}`;
      if (children.has(key))
        throw new StructureError('중복 XML 속성이 있습니다.');
      children.set(key, { kind: 'attribute', value });
    }

    const occurrences = new Map<string, number>();
    const pending: string[] = [];
    function child(label: string, node: Node) {
      const index = (occurrences.get(label) ?? 0) + 1;
      occurrences.set(label, index);
      const key = `/${label}[${index}]`;
      children.set(key, node);
      order.push(key);
    }
    function flushText() {
      const value = pending.join('');
      pending.length = 0;
      if (!value) return;
      reader.count();
      child('#text', { kind: 'text', value });
    }

    while (!empty) {
      if (reader.take('</')) {
        if (name() !== tag) reader.invalid();
        spaces();
        reader.expect('>');
        flushText();
        break;
      }
      if (misc()) continue;
      if (reader.take('<![CDATA[')) pending.push(reader.until(']]>'));
      else if (reader.starts('<')) {
        flushText();
        const nested = element(depth + 1, namespaces);
        child(nested.label, nested.node);
      } else {
        const token = reader.match(/[^<]+/y);
        if (!token || token[0].includes(']]>')) return reader.invalid();
        pending.push(decode(token[0]));
      }
    }
    return { label, node: { kind: 'element', children, order } };
  }

  // A declaration is allowed only at the start, and input is already UTF-8.
  reader.match(
    /<\?xml[ \t\n]+version[ \t\n]*=[ \t\n]*(['"])1\.0\1(?:[ \t\n]+encoding[ \t\n]*=[ \t\n]*(['"])[Uu][Tt][Ff]-8\2)?(?:[ \t\n]+standalone[ \t\n]*=[ \t\n]*(['"])(?:yes|no)\3)?[ \t\n]*\?>/y,
  );
  outsideRoot();
  const root = element(1, new Map([['xml', xmlUri]]));
  outsideRoot();
  if (reader.offset !== reader.source.length) reader.invalid();
  return {
    kind: 'document',
    children: new Map([[`/${root.label}[1]`, root.node]]),
  };
}

function parseSide(side: StructureSide | null): {
  node?: Node;
  error?: string;
} {
  if (!side) return {};
  try {
    if (
      side.value.length > maxBytes ||
      new TextEncoder().encode(side.value).byteLength > maxBytes
    )
      throw new StructureError('구조 비교는 파일당 256 KiB까지 지원합니다.');
    const source = side.value.replace(/^\uFEFF/, '');
    const node =
      side.format === 'xml'
        ? parseXml(source)
        : parseJson(source, side.format === 'jsonc');
    return { node };
  } catch (error) {
    if (!(error instanceof StructureError)) throw error;
    return { error: error.message };
  }
}

export function compareStructure(
  left: StructureSide | null,
  right: StructureSide | null,
) {
  const before = parseSide(left);
  const after = parseSide(right);
  const errors = [before.error, after.error];
  const changes: Change[] = [];

  function visit(a: Node | undefined, b: Node | undefined, path: string[]) {
    if (!a || !b) {
      if (a || b) changes.push({ action: a ? '삭제' : '추가', path });
      return;
    }
    if (a.kind !== b.kind || a.value !== b.value) {
      changes.push({ action: '변경', path });
      return;
    }
    const oldChildren = a.children;
    const newChildren = b.children;
    if (!oldChildren || !newChildren) return;
    if (a.order && b.order) {
      // Inserting a child is not itself a reordering of surviving children.
      const oldOrder = a.order.filter((key) => newChildren.has(key));
      const newOrder = b.order.filter((key) => oldChildren.has(key));
      if (oldOrder.some((key, i) => key !== newOrder[i]))
        changes.push({ action: '변경', path: [...path, '/#순서'] });
    }
    for (const [key, child] of oldChildren)
      visit(child, newChildren.get(key), [...path, key]);
    for (const key of newChildren.keys()) {
      if (!oldChildren.has(key))
        changes.push({ action: '추가', path: [...path, key] });
    }
  }

  if (!errors.some(Boolean))
    visit(
      before.node,
      after.node,
      (left ?? right)?.format === 'xml' ? [] : ['$'],
    );
  return { errors, changes };
}
