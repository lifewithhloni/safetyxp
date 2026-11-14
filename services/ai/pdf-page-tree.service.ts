import { createDecipheriv, createCipheriv, createHash } from "node:crypto";
import { inflateSync, constants as zlibConstants } from "node:zlib";

/**
 * Independent, bounded verification of a PDF's page tree, run on the validated upload bytes before
 * pdf.js extracts any text.
 *
 * Why: pdf.js reports the page count declared by the top-level /Pages /Count (or the linearization
 * dictionary's /N) and only walks the real tree when the last declared page fails to load. A tree
 * that declares fewer pages than it holds is therefore extracted partially without any error.
 *
 * What: this module resolves objects the way pdf.js does (same cross-reference start, newest
 * cross-reference entry wins, object streams by index, standard-security decryption) and walks every
 * /Kids array from the catalog's /Pages, classifying nodes as pdf.js does (a leaf is /Type /Page or
 * has no /Kids). It requires every intermediate node's /Count to equal the leaves actually under it,
 * so pdf.js's /Count-driven page lookup visits exactly the real pages. Anything it cannot resolve
 * completely and unambiguously is refused; it never guesses or repairs.
 *
 * It returns the actual number of pages (at most `maxPages`). Callers must also check that pdf.js
 * reports the same number before treating extracted text as complete.
 */

export type PdfPageTreeFailure = "too_many_pages" | "unverifiable";

export class PdfPageTreeError extends Error {
  constructor(readonly reason: PdfPageTreeFailure, detail: string) {
    super(detail);
    this.name = "PdfPageTreeError";
  }
}

export const PDF_PAGE_TREE_LIMITS = {
  /** Intermediate /Pages nodes visited before giving up. */
  maxTreeNodes: 5_000,
  /** Indirect objects resolved before giving up. */
  maxObjectFetches: 50_000,
  /** Cross-reference sections followed through /Prev and /XRefStm. */
  maxXrefSections: 64,
  /** Decoded bytes of any one cross-reference or object stream. */
  maxDecodedStreamBytes: 32 * 1024 * 1024,
  /** Decoded bytes across all streams for one document. */
  maxTotalDecodedBytes: 64 * 1024 * 1024,
  /** Nesting of arrays and dictionaries inside one object. */
  maxObjectNesting: 100,
} as const;

const unverifiable = (detail: string) => new PdfPageTreeError("unverifiable", detail);

// ---------------------------------------------------------------------------------------------
// Object model and lexer (a strict subset of PDF syntax, enough for the page tree)
// ---------------------------------------------------------------------------------------------

class PdfName {
  constructor(readonly name: string) {}
}
class PdfRef {
  constructor(readonly num: number, readonly gen: number) {}
}
class PdfCmd {
  constructor(readonly cmd: string) {}
}
class PdfDict {
  readonly map = new Map<string, PdfObject>();
  get(key: string): PdfObject | undefined {
    return this.map.get(key);
  }
  has(key: string) {
    return this.map.has(key);
  }
}
class PdfStream {
  constructor(readonly dict: PdfDict, readonly data: Buffer) {}
}
type PdfObject = number | boolean | null | Buffer | PdfName | PdfRef | PdfDict | PdfStream | PdfObject[];

const isWhite = (c: number) => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
const isDelimiter = (c: number) =>
  c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e || c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x2f || c === 0x25;

const END = Symbol("end");
type Token = number | boolean | null | Buffer | PdfName | PdfCmd | typeof END;

class Lexer {
  pos: number;
  constructor(readonly buf: Buffer, start = 0, readonly end = buf.length) {
    this.pos = start;
  }

  private skipWhiteAndComments() {
    const { buf } = this;
    while (this.pos < this.end) {
      const c = buf[this.pos];
      if (isWhite(c)) {
        this.pos++;
      } else if (c === 0x25) {
        while (this.pos < this.end && buf[this.pos] !== 0x0a && buf[this.pos] !== 0x0d) this.pos++;
      } else {
        return;
      }
    }
  }

  next(): Token {
    this.skipWhiteAndComments();
    const { buf } = this;
    if (this.pos >= this.end) return END;
    const c = buf[this.pos];

    if (c === 0x28) return this.literalString();
    if (c === 0x2f) return this.name();
    if (c === 0x3c) {
      if (buf[this.pos + 1] === 0x3c) {
        this.pos += 2;
        return new PdfCmd("<<");
      }
      return this.hexString();
    }
    if (c === 0x3e) {
      if (buf[this.pos + 1] === 0x3e) {
        this.pos += 2;
        return new PdfCmd(">>");
      }
      throw unverifiable("Unexpected '>' in object syntax.");
    }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d) {
      this.pos++;
      return new PdfCmd(String.fromCharCode(c));
    }
    if (c === 0x29) throw unverifiable("Unexpected ')' in object syntax.");

    const start = this.pos;
    while (this.pos < this.end && !isWhite(buf[this.pos]) && !isDelimiter(buf[this.pos])) this.pos++;
    const word = buf.toString("latin1", start, this.pos);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return Number(word);
    if (word === "true") return true;
    if (word === "false") return false;
    if (word === "null") return null;
    return new PdfCmd(word);
  }

  private name(): PdfName {
    const { buf } = this;
    this.pos++;
    const bytes: number[] = [];
    while (this.pos < this.end && !isWhite(buf[this.pos]) && !isDelimiter(buf[this.pos])) {
      const c = buf[this.pos];
      if (c === 0x23 && /^[0-9a-fA-F]{2}$/.test(buf.toString("latin1", this.pos + 1, this.pos + 3))) {
        bytes.push(parseInt(buf.toString("latin1", this.pos + 1, this.pos + 3), 16));
        this.pos += 3;
      } else {
        bytes.push(c);
        this.pos++;
      }
    }
    return new PdfName(Buffer.from(bytes).toString("latin1"));
  }

  private literalString(): Buffer {
    const { buf } = this;
    this.pos++;
    const out: number[] = [];
    let depth = 1;
    while (this.pos < this.end) {
      const c = buf[this.pos++];
      if (c === 0x5c) {
        const e = buf[this.pos++];
        if (e === undefined) break;
        const simple: Record<number, number> = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
        if (e in simple) {
          out.push(simple[e]);
        } else if (e >= 0x30 && e <= 0x37) {
          let value = e - 0x30;
          for (let k = 0; k < 2 && buf[this.pos] >= 0x30 && buf[this.pos] <= 0x37; k++) value = value * 8 + (buf[this.pos++] - 0x30);
          out.push(value & 0xff);
        } else if (e === 0x0d) {
          if (buf[this.pos] === 0x0a) this.pos++;
        } else if (e !== 0x0a) {
          out.push(e);
        }
        continue;
      }
      if (c === 0x28) depth++;
      if (c === 0x29 && --depth === 0) return Buffer.from(out);
      out.push(c);
    }
    throw unverifiable("Unterminated string.");
  }

  private hexString(): Buffer {
    const { buf } = this;
    this.pos++;
    let hex = "";
    while (this.pos < this.end && buf[this.pos] !== 0x3e) {
      const c = buf[this.pos++];
      if (isWhite(c)) continue;
      const ch = String.fromCharCode(c);
      if (!/[0-9a-fA-F]/.test(ch)) throw unverifiable("Invalid hex string.");
      hex += ch;
    }
    if (this.pos >= this.end) throw unverifiable("Unterminated hex string.");
    this.pos++;
    if (hex.length % 2) hex += "0";
    return Buffer.from(hex, "hex");
  }
}

/** Parses objects from a lexer, turning "n g R" into references and "<< >> stream" into streams. */
class Parser {
  private buffered: Token[] = [];
  constructor(
    readonly lexer: Lexer,
    private readonly resolveLength: ((value: PdfObject | undefined) => number | null) | null = null,
  ) {}

  private peek(index: number): Token {
    while (this.buffered.length <= index) this.buffered.push(this.lexer.next());
    return this.buffered[index];
  }
  private shift(): Token {
    return this.buffered.length ? (this.buffered.shift() as Token) : this.lexer.next();
  }

  /** The lexer position just after the last consumed token (valid only with nothing buffered). */
  get position() {
    if (this.buffered.length) throw unverifiable("Internal parser state error.");
    return this.lexer.pos;
  }

  getObj(depth = 0): PdfObject | PdfCmd {
    if (depth > PDF_PAGE_TREE_LIMITS.maxObjectNesting) throw unverifiable("Objects are nested too deeply.");
    const token = this.shift();
    if (token === END) throw unverifiable("Unexpected end of data.");

    if (token instanceof PdfCmd) {
      if (token.cmd === "[") {
        const items: PdfObject[] = [];
        for (;;) {
          const t = this.peek(0);
          if (t === END) throw unverifiable("Unterminated array.");
          if (t instanceof PdfCmd && t.cmd === "]") {
            this.shift();
            return items;
          }
          const item = this.getObj(depth + 1);
          if (item instanceof PdfCmd) throw unverifiable(`Unexpected '${item.cmd}' in array.`);
          items.push(item);
        }
      }
      if (token.cmd === "<<") {
        const dict = new PdfDict();
        for (;;) {
          const key = this.shift();
          if (key === END) throw unverifiable("Unterminated dictionary.");
          if (key instanceof PdfCmd && key.cmd === ">>") break;
          if (!(key instanceof PdfName)) throw unverifiable("Dictionary key is not a name.");
          const value = this.getObj(depth + 1);
          if (value instanceof PdfCmd) throw unverifiable(`Unexpected '${value.cmd}' in dictionary.`);
          dict.map.set(key.name, value);
        }
        const after = this.peek(0);
        if (after instanceof PdfCmd && after.cmd === "stream") {
          if (this.buffered.length !== 1) throw unverifiable("Internal parser state error.");
          this.buffered.length = 0;
          return this.readStream(dict);
        }
        return dict;
      }
      return token;
    }

    if (typeof token === "number" && Number.isInteger(token) && token >= 0) {
      const second = this.peek(0);
      const third = this.peek(1);
      if (typeof second === "number" && Number.isInteger(second) && second >= 0 && third instanceof PdfCmd && third.cmd === "R") {
        this.shift();
        this.shift();
        return new PdfRef(token, second);
      }
    }
    return token;
  }

  /** Reads stream data that starts right after the "stream" keyword at the lexer position. */
  private readStream(dict: PdfDict): PdfStream {
    const { buf, end } = this.lexer;
    let start = this.lexer.pos;
    if (buf[start] === 0x0d) start++;
    if (buf[start] === 0x0a) start++;

    const declared = this.resolveLength ? this.resolveLength(dict.get("Length")) : typeof dict.get("Length") === "number" ? (dict.get("Length") as number) : null;
    let dataEnd = -1;
    if (declared !== null && Number.isInteger(declared) && declared >= 0 && start + declared <= end) {
      let p = start + declared;
      while (p < end && isWhite(buf[p])) p++;
      if (buf.toString("latin1", p, p + 9) === "endstream") dataEnd = start + declared;
    }
    if (dataEnd < 0) {
      // As pdf.js does for a wrong /Length: the data ends before the next "endstream".
      const found = buf.indexOf("endstream", start, "latin1");
      if (found < 0 || found > end) throw unverifiable("Stream has no end.");
      dataEnd = found;
      if (buf[dataEnd - 1] === 0x0a) dataEnd--;
      if (buf[dataEnd - 1] === 0x0d) dataEnd--;
    }
    this.lexer.pos = dataEnd;
    const tail = this.lexer.next();
    if (!(tail instanceof PdfCmd) || tail.cmd !== "endstream") throw unverifiable("Stream is not followed by endstream.");
    return new PdfStream(dict, buf.subarray(start, dataEnd));
  }
}

// ---------------------------------------------------------------------------------------------
// Stream decoding
// ---------------------------------------------------------------------------------------------

type DecodeBudget = { remaining: number };

function inflateBounded(data: Buffer, budget: DecodeBudget): Buffer {
  const cap = Math.min(PDF_PAGE_TREE_LIMITS.maxDecodedStreamBytes, budget.remaining);
  let out: Buffer;
  try {
    // Z_SYNC_FLUSH tolerates a missing final block, as pdf.js does.
    out = inflateSync(data, { maxOutputLength: Math.max(1, cap), finishFlush: zlibConstants.Z_SYNC_FLUSH });
  } catch {
    throw unverifiable("A stream could not be decompressed within the size limit.");
  }
  budget.remaining -= out.length;
  return out;
}

function pngUnpredict(data: Buffer, columns: number, colors: number, bpc: number): Buffer {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLength = Math.ceil((columns * colors * bpc) / 8);
  const rows = Math.floor(data.length / (rowLength + 1));
  const out = Buffer.alloc(rows * rowLength);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLength + 1)];
    const src = r * (rowLength + 1) + 1;
    const dst = r * rowLength;
    for (let i = 0; i < rowLength; i++) {
      const raw = data[src + i];
      const left = i >= bpp ? out[dst + i - bpp] : 0;
      const up = r > 0 ? out[dst - rowLength + i] : 0;
      const upLeft = r > 0 && i >= bpp ? out[dst - rowLength + i - bpp] : 0;
      let value: number;
      switch (type) {
        case 0: value = raw; break;
        case 1: value = raw + left; break;
        case 2: value = raw + up; break;
        case 3: value = raw + ((left + up) >> 1); break;
        case 4: {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
          value = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
          break;
        }
        default: throw unverifiable("Unknown PNG predictor row type.");
      }
      out[dst + i] = value & 0xff;
    }
  }
  return out;
}

function single<T>(value: T | T[] | undefined): T | undefined {
  if (Array.isArray(value)) {
    if (value.length > 1) throw unverifiable("Chained stream filters are not supported for structural streams.");
    return value[0];
  }
  return value;
}

/** Decodes a cross-reference or object stream: FlateDecode (with an optional PNG predictor) or none. */
function decodeStream(stream: PdfStream, data: Buffer, budget: DecodeBudget, resolve: (o: PdfObject | undefined) => PdfObject | undefined): Buffer {
  const filter = single(resolve(stream.dict.get("Filter")) as PdfObject | PdfObject[] | undefined);
  if (filter === undefined || filter === null) {
    budget.remaining -= data.length;
    if (budget.remaining < 0) throw unverifiable("Decoded stream data exceeds the limit.");
    return data;
  }
  if (!(filter instanceof PdfName) || (filter.name !== "FlateDecode" && filter.name !== "Fl")) {
    throw unverifiable("Structural stream uses an unsupported filter.");
  }
  let out = inflateBounded(data, budget);
  const parms = single(resolve(stream.dict.get("DecodeParms")) as PdfObject | PdfObject[] | undefined);
  if (parms instanceof PdfDict) {
    const predictor = resolve(parms.get("Predictor"));
    if (typeof predictor === "number" && predictor > 1) {
      if (predictor < 10) throw unverifiable("Structural stream uses an unsupported predictor.");
      const columns = resolve(parms.get("Columns"));
      const colors = resolve(parms.get("Colors"));
      const bpc = resolve(parms.get("BitsPerComponent"));
      out = pngUnpredict(
        out,
        typeof columns === "number" ? columns : 1,
        typeof colors === "number" ? colors : 1,
        typeof bpc === "number" ? bpc : 8,
      );
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Standard security handler (decryption of object streams only; an empty user password)
// ---------------------------------------------------------------------------------------------

const PASSWORD_PADDING = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");

function rc4(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 0xff;
    j = (j + s[i]) & 0xff;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 0xff];
  }
  return out;
}

function aesCbcDecrypt(key: Buffer, data: Buffer): Buffer {
  if (data.length < 16 || data.length % 16 !== 0) throw unverifiable("Encrypted stream has an invalid length.");
  try {
    const decipher = createDecipheriv(key.length === 32 ? "aes-256-cbc" : "aes-128-cbc", key, data.subarray(0, 16));
    return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
  } catch {
    throw unverifiable("Encrypted stream could not be decrypted.");
  }
}

/** ISO 32000-2 Algorithm 2.B (revision 6 password hash). */
export function pdfR6Hash(password: Buffer, salt: Buffer, userKey: Buffer): Buffer {
  let k = createHash("sha256").update(Buffer.concat([password, salt, userKey])).digest();
  for (let round = 0; ; round++) {
    const k1 = Buffer.concat(Array.from({ length: 64 }, () => Buffer.concat([password, k, userKey])));
    const cipher = createCipheriv("aes-128-cbc", k.subarray(0, 16), k.subarray(16, 32));
    cipher.setAutoPadding(false);
    const e = Buffer.concat([cipher.update(k1), cipher.final()]);
    let sum = 0;
    for (let i = 0; i < 16; i++) sum += e[i];
    k = createHash(["sha256", "sha384", "sha512"][sum % 3]).update(e).digest();
    if (round >= 63 && e[e.length - 1] <= round + 1 - 32) break;
  }
  return k.subarray(0, 32);
}

type StreamDecryptor = (data: Buffer, num: number, gen: number) => Buffer;

function asBytes(value: PdfObject | undefined): Buffer | null {
  return Buffer.isBuffer(value) ? value : null;
}

function createStreamDecryptor(encrypt: PdfDict, fileId: Buffer | null, resolve: (o: PdfObject | undefined) => PdfObject | undefined): StreamDecryptor {
  const filter = resolve(encrypt.get("Filter"));
  if (!(filter instanceof PdfName) || filter.name !== "Standard") throw unverifiable("Unsupported PDF security handler.");
  const v = resolve(encrypt.get("V"));
  const r = resolve(encrypt.get("R"));
  const o = asBytes(resolve(encrypt.get("O")));
  const u = asBytes(resolve(encrypt.get("U")));
  const p = resolve(encrypt.get("P"));
  if (typeof v !== "number" || typeof r !== "number" || !o || !u || typeof p !== "number") throw unverifiable("Incomplete encryption dictionary.");

  // Which algorithm protects streams.
  let method: "rc4" | "aesv2" | "aesv3" | "none" = "rc4";
  if (v >= 4) {
    const stmF = resolve(encrypt.get("StmF"));
    const stmName = stmF instanceof PdfName ? stmF.name : "Identity";
    if (stmName === "Identity") {
      method = "none";
    } else {
      const cf = resolve(encrypt.get("CF"));
      const filterDict = cf instanceof PdfDict ? resolve(cf.get(stmName)) : undefined;
      const cfm = filterDict instanceof PdfDict ? resolve(filterDict.get("CFM")) : undefined;
      const cfmName = cfm instanceof PdfName ? cfm.name : "None";
      method = cfmName === "V2" ? "rc4" : cfmName === "AESV2" ? "aesv2" : cfmName === "AESV3" ? "aesv3" : cfmName === "None" ? "none" : (() => { throw unverifiable("Unsupported crypt filter."); })();
    }
  }
  if (method === "none") return (data) => data;

  if (r >= 5) {
    const ue = asBytes(resolve(encrypt.get("UE")));
    if (!ue || ue.length < 32 || u.length < 48) throw unverifiable("Incomplete encryption dictionary.");
    const empty = Buffer.alloc(0);
    const keySalt = u.subarray(40, 48);
    const intermediate = r === 5 ? createHash("sha256").update(keySalt).digest() : pdfR6Hash(empty, keySalt, empty);
    const decipher = createDecipheriv("aes-256-cbc", intermediate, Buffer.alloc(16));
    decipher.setAutoPadding(false);
    const fileKey = Buffer.concat([decipher.update(ue.subarray(0, 32)), decipher.final()]);
    return (data) => aesCbcDecrypt(fileKey, data);
  }

  // Key length as pdf.js derives it: /Length in bits; without it, 40 bits up to V3, else the stream
  // crypt filter's /Length (bytes if < 40) or 128 bits.
  let lengthBits = resolve(encrypt.get("Length"));
  if (typeof lengthBits !== "number" || lengthBits === 0) {
    if (v <= 3) {
      lengthBits = 40;
    } else {
      const cf = resolve(encrypt.get("CF"));
      const stmF = resolve(encrypt.get("StmF"));
      const handler = cf instanceof PdfDict && stmF instanceof PdfName ? resolve(cf.get(stmF.name)) : undefined;
      const handlerLength = handler instanceof PdfDict ? resolve(handler.get("Length")) : undefined;
      lengthBits = typeof handlerLength === "number" && handlerLength > 0 ? handlerLength : 128;
      if ((lengthBits as number) < 40) lengthBits = (lengthBits as number) * 8;
    }
  }
  const keyLength = r === 2 ? 5 : (lengthBits as number) / 8;
  if (!Number.isInteger(keyLength) || keyLength < 5 || keyLength > 16) throw unverifiable("Invalid encryption key length.");
  const encryptMetadata = resolve(encrypt.get("EncryptMetadata"));
  const pBytes = Buffer.alloc(4);
  pBytes.writeInt32LE(p | 0);
  const parts = [PASSWORD_PADDING, o.subarray(0, 32), pBytes, fileId ?? Buffer.alloc(0)];
  if (r >= 4 && encryptMetadata === false) parts.push(Buffer.from([0xff, 0xff, 0xff, 0xff]));
  let key = createHash("md5").update(Buffer.concat(parts)).digest();
  if (r >= 3) for (let i = 0; i < 50; i++) key = createHash("md5").update(key.subarray(0, keyLength)).digest();
  const fileKey = key.subarray(0, keyLength);

  return (data, num, gen) => {
    const objectBytes = Buffer.from([num & 0xff, (num >> 8) & 0xff, (num >> 16) & 0xff, gen & 0xff, (gen >> 8) & 0xff]);
    const salt = method === "aesv2" ? Buffer.from("sAlT", "latin1") : Buffer.alloc(0);
    const objectKey = createHash("md5").update(Buffer.concat([fileKey, objectBytes, salt])).digest().subarray(0, Math.min(keyLength + 5, 16));
    return method === "aesv2" ? aesCbcDecrypt(objectKey, data) : rc4(objectKey, data);
  };
}

// ---------------------------------------------------------------------------------------------
// Cross-reference resolution
// ---------------------------------------------------------------------------------------------

type XrefEntry = { kind: "free" } | { kind: "offset"; offset: number; gen: number } | { kind: "compressed"; stream: number; index: number };

class XrefResolver {
  private readonly entries = new Map<number, XrefEntry>();
  private readonly cache = new Map<number, PdfObject>();
  private readonly fetching = new Set<number>();
  private fetchCount = 0;
  private readonly budget: DecodeBudget = { remaining: PDF_PAGE_TREE_LIMITS.maxTotalDecodedBytes };
  private decryptor: StreamDecryptor | null = null;
  trailer: PdfDict | null = null;

  constructor(private readonly buf: Buffer) {}

  load() {
    const queue = [this.findStartXref()];
    const seen = new Set<number>();
    const xrefStms = new Set<number>();
    while (queue.length) {
      const start = queue.shift() as number;
      if (seen.has(start)) continue;
      seen.add(start);
      if (seen.size > PDF_PAGE_TREE_LIMITS.maxXrefSections) throw unverifiable("Too many cross-reference sections.");
      if (!Number.isInteger(start) || start < 0 || start >= this.buf.length) throw unverifiable("Cross-reference offset is out of range.");

      const parser = new Parser(new Lexer(this.buf, start), (value) => (typeof value === "number" ? value : null));
      const first = parser.getObj();
      let dict: PdfDict;
      if (first instanceof PdfCmd && first.cmd === "xref") {
        dict = this.readTable(parser);
        const xrefStm = dict.get("XRefStm");
        if (typeof xrefStm === "number" && !xrefStms.has(xrefStm)) {
          xrefStms.add(xrefStm);
          queue.push(xrefStm);
        }
      } else if (typeof first === "number") {
        const gen = parser.getObj();
        const keyword = parser.getObj();
        const stream = parser.getObj();
        if (typeof gen !== "number" || !(keyword instanceof PdfCmd) || keyword.cmd !== "obj" || !(stream instanceof PdfStream)) {
          throw unverifiable("Invalid cross-reference stream header.");
        }
        dict = this.readXrefStream(stream);
      } else {
        throw unverifiable("Invalid cross-reference section.");
      }
      if (!this.trailer) this.trailer = dict;
      const prev = dict.get("Prev");
      if (typeof prev === "number") queue.push(prev);
      else if (prev instanceof PdfRef) queue.push(prev.num);
      else if (prev !== undefined) throw unverifiable("Invalid /Prev.");
    }
    if (!this.trailer) throw unverifiable("No trailer.");

    const encrypt = this.resolve(this.trailer.get("Encrypt"));
    if (encrypt !== undefined && encrypt !== null) {
      if (!(encrypt instanceof PdfDict)) throw unverifiable("Invalid encryption dictionary.");
      const ids = this.resolve(this.trailer.get("ID"));
      const fileId = Array.isArray(ids) ? asBytes(ids[0]) : null;
      this.decryptor = createStreamDecryptor(encrypt, fileId, (o) => this.resolve(o));
    }
  }

  /** The cross-reference start pdf.js uses: after the linearization object if valid, else the last startxref. */
  private findStartXref(): number {
    const linearizedStart = this.linearizedStart();
    if (linearizedStart !== null) return linearizedStart;
    const at = this.buf.lastIndexOf("startxref", this.buf.length, "latin1");
    if (at < 0) throw unverifiable("No startxref.");
    const match = /^startxref\s+(\d+)/.exec(this.buf.toString("latin1", at, at + 40));
    if (!match) throw unverifiable("Invalid startxref.");
    return Number(match[1]);
  }

  private linearizedStart(): number | null {
    try {
      const parser = new Parser(new Lexer(this.buf, 0, Math.min(this.buf.length, 4096)));
      const a = parser.getObj(), b = parser.getObj(), c = parser.getObj(), d = parser.getObj();
      if (!(typeof a === "number" && typeof b === "number" && c instanceof PdfCmd && c.cmd === "obj" && d instanceof PdfDict)) return null;
      const lin = d.get("Linearized");
      if (typeof lin !== "number" || lin <= 0) return null;
      const positive = (key: string, zero = false) => {
        const value = d.get(key);
        return typeof value === "number" && Number.isInteger(value) && (zero ? value >= 0 : value > 0);
      };
      const hints = d.get("H");
      const validHints = Array.isArray(hints) && (hints.length === 2 || hints.length === 4) && hints.every((h) => typeof h === "number" && Number.isInteger(h) && h > 0);
      if (d.get("L") !== this.buf.length || !validHints || !["O", "E", "N", "T"].every((key) => positive(key)) || (d.has("P") && !positive("P", true))) {
        return null;
      }
      const endobj = this.buf.indexOf("endobj", 0, "latin1");
      if (endobj < 0) return null;
      let pos = endobj + 6;
      while (pos < this.buf.length && isWhite(this.buf[pos])) pos++;
      return pos;
    } catch {
      return null;
    }
  }

  private setEntry(num: number, entry: XrefEntry) {
    if (!this.entries.has(num)) this.entries.set(num, entry);
  }

  private readTable(parser: Parser): PdfDict {
    for (;;) {
      const head = parser.getObj();
      if (head instanceof PdfCmd && head.cmd === "trailer") break;
      let first = head;
      const count = parser.getObj();
      if (typeof first !== "number" || typeof count !== "number" || !Number.isInteger(first) || !Number.isInteger(count) || count < 0) {
        throw unverifiable("Invalid cross-reference subsection.");
      }
      for (let i = 0; i < count; i++) {
        const offset = parser.getObj();
        const gen = parser.getObj();
        const type = parser.getObj();
        if (typeof offset !== "number" || typeof gen !== "number" || !(type instanceof PdfCmd) || (type.cmd !== "n" && type.cmd !== "f")) {
          throw unverifiable("Invalid cross-reference entry.");
        }
        if (i === 0 && type.cmd === "f" && first === 1) first = 0;
        this.setEntry(first + i, type.cmd === "f" || offset === 0 ? { kind: "free" } : { kind: "offset", offset, gen });
      }
    }
    const trailer = parser.getObj();
    if (!(trailer instanceof PdfDict)) throw unverifiable("Invalid trailer.");
    return trailer;
  }

  private readXrefStream(stream: PdfStream): PdfDict {
    const { dict } = stream;
    const widths = dict.get("W");
    const size = dict.get("Size");
    const index = dict.get("Index") ?? [0, size as PdfObject];
    if (!Array.isArray(widths) || widths.length < 3 || !widths.every((w) => typeof w === "number" && Number.isInteger(w) && w >= 0 && w <= 8)) {
      throw unverifiable("Invalid cross-reference stream widths.");
    }
    if (!Array.isArray(index) || index.length % 2 !== 0) throw unverifiable("Invalid cross-reference stream index.");
    const [w0, w1, w2] = widths as number[];
    const data = decodeStream(stream, stream.data, this.budget, (o) => o);
    let pos = 0;
    const read = (width: number) => {
      let value = 0;
      for (let k = 0; k < width; k++) {
        if (pos >= data.length) throw unverifiable("Cross-reference stream is truncated.");
        value = value * 256 + data[pos++];
      }
      return value;
    };
    for (let s = 0; s < index.length; s += 2) {
      const first = index[s];
      const n = index[s + 1];
      if (typeof first !== "number" || typeof n !== "number" || !Number.isInteger(first) || !Number.isInteger(n) || n < 0) {
        throw unverifiable("Invalid cross-reference stream range.");
      }
      for (let i = 0; i < n; i++) {
        const type = w0 === 0 ? 1 : read(w0);
        const field2 = read(w1);
        const field3 = read(w2);
        if (type === 0) this.setEntry(first + i, { kind: "free" });
        else if (type === 1) this.setEntry(first + i, field2 === 0 ? { kind: "free" } : { kind: "offset", offset: field2, gen: field3 });
        else if (type === 2) this.setEntry(first + i, { kind: "compressed", stream: field2, index: field3 });
        else throw unverifiable("Invalid cross-reference entry type.");
      }
    }
    return dict;
  }

  /** Resolves an indirect reference (once per object number, as pdf.js caches by number). */
  resolve(value: PdfObject | undefined): PdfObject | undefined {
    if (!(value instanceof PdfRef)) return value;
    return this.fetch(value);
  }

  fetch(ref: PdfRef): PdfObject {
    if (this.cache.has(ref.num)) return this.cache.get(ref.num) as PdfObject;
    if (++this.fetchCount > PDF_PAGE_TREE_LIMITS.maxObjectFetches) throw unverifiable("Too many objects to resolve.");
    if (this.fetching.has(ref.num)) throw unverifiable("Circular object reference.");
    this.fetching.add(ref.num);
    try {
      const entry = this.entries.get(ref.num);
      if (!entry) throw unverifiable("Reference to an object that is not in the cross-reference table.");
      if (entry.kind === "free") throw unverifiable("Reference to a free object.");
      const obj = entry.kind === "offset" ? this.fetchUncompressed(ref, entry) : this.fetchCompressed(entry);
      this.cache.set(ref.num, obj);
      return obj;
    } finally {
      this.fetching.delete(ref.num);
    }
  }

  private lengthResolver = (value: PdfObject | undefined) => {
    const resolved = value instanceof PdfRef ? this.fetch(value) : value;
    return typeof resolved === "number" ? resolved : null;
  };

  /** Strings are never decrypted here: the page tree walk does not read string contents. */
  private fetchUncompressed(ref: PdfRef, entry: { offset: number; gen: number }): PdfObject {
    if (entry.gen !== ref.gen) throw unverifiable("Inconsistent generation number.");
    if (entry.offset >= this.buf.length) throw unverifiable("Object offset is out of range.");
    const parser = new Parser(new Lexer(this.buf, entry.offset), this.lengthResolver);
    const num = parser.getObj();
    const gen = parser.getObj();
    const keyword = parser.getObj();
    if (num !== ref.num || gen !== ref.gen || !(keyword instanceof PdfCmd) || keyword.cmd !== "obj") {
      throw unverifiable("Cross-reference entry does not point to the object.");
    }
    const obj = parser.getObj();
    if (obj instanceof PdfCmd) throw unverifiable("Object body is not a value.");
    return obj;
  }

  private fetchCompressed(entry: { stream: number; index: number }): PdfObject {
    const streamEntry = this.entries.get(entry.stream);
    if (!streamEntry || streamEntry.kind !== "offset") throw unverifiable("Object stream is not a plain object.");
    const container = this.fetch(new PdfRef(entry.stream, 0));
    if (!(container instanceof PdfStream)) throw unverifiable("Object stream is not a stream.");
    const first = this.resolve(container.dict.get("First"));
    const n = this.resolve(container.dict.get("N"));
    if (typeof first !== "number" || typeof n !== "number" || !Number.isInteger(first) || !Number.isInteger(n) || n < 0) {
      throw unverifiable("Invalid object stream header.");
    }
    if (entry.index >= n) throw unverifiable("Compressed object index is out of range.");
    // pdf.js fetches the container with decryption, so an encrypted document's object streams are
    // decrypted with the container's own object number (generation 0). Objects inside are not
    // decrypted again.
    const plain = this.decryptor ? this.decryptor(container.data, entry.stream, 0) : container.data;
    const data = decodeStream(container, plain, this.budget, (o) => this.resolve(o));
    const header = new Parser(new Lexer(data, 0, Math.min(first, data.length)));
    const offsets: number[] = [];
    for (let i = 0; i < n; i++) {
      const num = header.getObj();
      const offset = header.getObj();
      if (typeof num !== "number" || typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) throw unverifiable("Invalid object stream header.");
      offsets.push(offset);
    }
    const start = first + offsets[entry.index];
    const end = entry.index < n - 1 ? first + offsets[entry.index + 1] : data.length;
    if (start > data.length || end < start) throw unverifiable("Invalid offset in object stream.");
    const obj = new Parser(new Lexer(data, start, Math.min(end, data.length))).getObj();
    if (obj instanceof PdfCmd || obj instanceof PdfStream) throw unverifiable("Invalid object in object stream.");
    return obj;
  }
}

// ---------------------------------------------------------------------------------------------
// Page tree walk
// ---------------------------------------------------------------------------------------------

/**
 * Returns the actual number of pages in the PDF's page tree. Throws PdfPageTreeError with
 * "too_many_pages" as soon as more than `maxPages` leaves are found, or "unverifiable" when any part
 * of the tree cannot be resolved completely and consistently.
 */
export function countVerifiedPdfPages(bytes: Uint8Array, maxPages: number): number {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const xref = new XrefResolver(buf);
  xref.load();
  const trailer = xref.trailer as PdfDict;

  const catalog = xref.resolve(trailer.get("Root"));
  if (!(catalog instanceof PdfDict)) throw unverifiable("The catalog is not a dictionary.");
  const pagesValue = catalog.get("Pages");
  const root = xref.resolve(pagesValue);
  if (!(root instanceof PdfDict)) throw unverifiable("The top-level page tree node is not a dictionary.");

  const visited = new Set<number>();
  if (pagesValue instanceof PdfRef) visited.add(pagesValue.num);

  type Frame = { kids: PdfObject[]; position: number; leavesBefore: number; declaredCount: number };
  let leaves = 0;
  let nodes = 0;

  const openNode = (node: PdfDict): Frame => {
    if (++nodes > PDF_PAGE_TREE_LIMITS.maxTreeNodes) throw unverifiable("The page tree has too many nodes.");
    const kids = xref.resolve(node.get("Kids"));
    if (!Array.isArray(kids)) throw unverifiable("A page tree node's /Kids is not an array.");
    const count = xref.resolve(node.get("Count"));
    if (typeof count !== "number" || !Number.isInteger(count) || count < 0) throw unverifiable("A page tree node has no valid /Count.");
    return { kids, position: 0, leavesBefore: leaves, declaredCount: count };
  };

  const stack: Frame[] = [openNode(root)];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.position >= frame.kids.length) {
      if (leaves - frame.leavesBefore !== frame.declaredCount) {
        throw unverifiable("A page tree node's /Count does not match the pages under it.");
      }
      stack.pop();
      continue;
    }
    const kid = frame.kids[frame.position++];
    let node: PdfObject | undefined;
    if (kid instanceof PdfRef) {
      if (visited.has(kid.num)) throw unverifiable("The page tree contains a repeated or circular reference.");
      visited.add(kid.num);
      node = xref.fetch(kid);
    } else {
      node = kid;
    }
    if (!(node instanceof PdfDict)) throw unverifiable("A page tree entry is not a dictionary.");

    const type = xref.resolve(node.get("Type"));
    const isPage = (type instanceof PdfName && type.name === "Page") || !node.has("Kids");
    if (isPage) {
      if (type instanceof PdfName && type.name === "Pages") throw unverifiable("A /Pages node has no /Kids.");
      leaves++;
      if (leaves > maxPages) throw new PdfPageTreeError("too_many_pages", `The PDF has more than ${maxPages} pages.`);
      continue;
    }
    stack.push(openNode(node));
  }

  if (leaves < 1) throw unverifiable("The PDF has no pages.");
  return leaves;
}
