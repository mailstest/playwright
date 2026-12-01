/**
 * Links and caller-pattern codes of one message, computed on the caller's own
 * machine from what `getMessage` returned. Pure functions of the message's own
 * text and HTML parts (and, for codes, the subject and the caller's pattern):
 * no fetch, no clock, no verdict. They stand alone, so a REST user can copy
 * them.
 */

export interface MessageLink {
  url: string;
  source: 'html' | 'text';
}

export interface MessageCode {
  value: string;
  source: 'subject' | 'text' | 'html';
}

export interface MessageParts {
  subject?: string | null;
  text?: string | null;
  html?: string | null;
}

/**
 * Refuses a message read with `undecoded: true`: its text and HTML were never
 * listed, so links, codes or a body match read from them would describe
 * nothing. Its raw bytes (`getRaw`) show it exactly as it arrived.
 */
export function assertDecoded(message: { id: string; undecoded?: true }): void {
  if (message.undecoded) throw notDecoded(message.id);
}

/** The refusal of a message that was not decoded, by id. */
export function notDecoded(id: string): Error {
  return new Error(`email not decoded, use raw (message ${id})`);
}

/** A bare URL in a text part, up to whitespace, `<`, `>` or a quote. */
const TEXT_URL = /https?:\/\/[^\s<>"']+/gi;

/**
 * Sentence punctuation a URL at the end of a sentence collects; a closing
 * bracket only ends the URL when the URL does not open one itself. One linear
 * pass: each bracket kind's surplus of closers is counted once, then the end
 * walks back.
 */
export function trimTrailing(url: string): string {
  const surplus = { ')': 0, ']': 0, '}': 0 };
  for (const ch of url) {
    if (ch === ')' || ch === ']' || ch === '}') surplus[ch]++;
    else if (ch === '(') surplus[')']--;
    else if (ch === '[') surplus[']']--;
    else if (ch === '{') surplus['}']--;
  }
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    if (last === undefined) break;
    if ('.,;:!?'.includes(last)) end--;
    else if (
      (last === ')' || last === ']' || last === '}') &&
      surplus[last] > 0
    ) {
      surplus[last]--;
      end--;
    } else break;
  }
  return url.slice(0, end);
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/**
 * Decodes numeric references and the five XML entities plus `nbsp`.
 * shortcut: no table of the other HTML named entities, so `&copy;` stays as
 * written; a token or a code never sits behind one, upgrade to a full table if
 * that changes.
 */
export function decodeEntities(s: string): string {
  return s.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
    (m, dec, hex, name) => {
      if (name) return NAMED[name.toLowerCase()] ?? m;
      const cp = dec !== undefined ? Number(dec) : Number.parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)
        ? String.fromCodePoint(cp)
        : m;
    },
  );
}

/** Elements whose content is never text and never holds a link. */
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea']);
const TAG =
  /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>?/g;
const ATTRIBUTE =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*)))?/g;

/** Walks the markup's tags in order; raw-text elements are skipped whole. */
function* tags(html: string): Generator<{
  closing: boolean;
  name: string;
  attributes: string;
  start: number;
  end: number;
}> {
  TAG.lastIndex = 0;
  for (let m = TAG.exec(html); m; m = TAG.exec(html)) {
    if (m[2] === undefined) continue; // a comment
    const name = m[2].toLowerCase();
    yield {
      closing: m[1] === '/',
      name,
      attributes: m[3] ?? '',
      start: m.index,
      end: TAG.lastIndex,
    };
    if (m[1] !== '/' && RAW_TEXT.has(name)) {
      const close = new RegExp(`</${name}[\\s/>]`, 'i');
      const rest = html.slice(TAG.lastIndex);
      const at = rest.search(close);
      TAG.lastIndex = at === -1 ? html.length : TAG.lastIndex + at;
    }
  }
}

function hrefOf(attributes: string): string | undefined {
  ATTRIBUTE.lastIndex = 0;
  for (let a = ATTRIBUTE.exec(attributes); a; a = ATTRIBUTE.exec(attributes)) {
    if (a[1]?.toLowerCase() === 'href') {
      return decodeEntities(a[2] ?? a[3] ?? a[4] ?? '');
    }
  }
  return undefined;
}

/**
 * The links of the message's own parts, as written: HTML anchors (`a`, `area`
 * with an `href`) in document order, then the text part's URLs, each distinct
 * value once at its first occurrence. Comments, script, style, title and
 * textarea hold none.
 */
export function extractLinks(message: MessageParts): MessageLink[] {
  const seen = new Set<string>();
  const links: MessageLink[] = [];
  const add = (url: string, source: MessageLink['source']) => {
    if (seen.has(url)) return;
    seen.add(url);
    links.push({ url, source });
  };
  if (message.html) {
    for (const tag of tags(message.html)) {
      if (tag.closing || (tag.name !== 'a' && tag.name !== 'area')) continue;
      const href = hrefOf(tag.attributes);
      if (href !== undefined) add(href, 'html');
    }
  }
  for (const m of (message.text ?? '').matchAll(TEXT_URL)) {
    add(trimTrailing(m[0]), 'text');
  }
  return links;
}

const BLOCK =
  /^(?:address|article|aside|blockquote|br|caption|center|dd|details|div|dl|dt|fieldset|figcaption|figure|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|summary|table|td|th|tr|ul)$/;

/** The text a reader sees: no comments, script, style or tags (an attribute is never text), entities decoded, a line break at each block. */
export function visibleText(html: string): string {
  let out = '';
  let at = 0;
  for (const tag of tags(html)) {
    out += html.slice(at, tag.start);
    at = tag.end;
    if (BLOCK.test(tag.name)) out += '\n';
    // The raw-text element's content sits between this tag's end and the next
    // tag the walk yields; script and style are dropped, title and textarea
    // are text of their own kind and dropped too.
    if (!tag.closing && RAW_TEXT.has(tag.name)) {
      const close = new RegExp(`</${tag.name}[\\s/>]`, 'i');
      const skip = html.slice(at).search(close);
      at = skip === -1 ? html.length : at + skip;
    }
  }
  out += html.slice(at);
  // A comment is consumed by the walk without being yielded: strip the ones in `out`.
  return decodeEntities(out.replace(/<!--[\s\S]*?(?:-->|$)/g, ''));
}

/**
 * The codes a pattern finds in the subject, then the text part, then the HTML
 * part's visible text. `pattern` is a string or a `RegExp`, matched globally
 * with JavaScript's engine. A value is the first capturing group when it took
 * part, else the whole match; empty values are skipped; each value once.
 */
export function extractCodes(
  message: MessageParts,
  pattern: string | RegExp,
): MessageCode[] {
  const re =
    typeof pattern === 'string'
      ? new RegExp(pattern, 'g')
      : new RegExp(
          pattern.source,
          pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`,
        );
  const seen = new Set<string>();
  const codes: MessageCode[] = [];
  const scan = (
    haystack: string | null | undefined,
    source: MessageCode['source'],
  ) => {
    for (const m of (haystack ?? '').matchAll(re)) {
      const value = m[1] ?? m[0];
      if (!value || seen.has(value)) continue;
      seen.add(value);
      codes.push({ value, source });
    }
  };
  scan(message.subject, 'subject');
  scan(message.text, 'text');
  scan(message.html ? visibleText(message.html) : null, 'html');
  return codes;
}
