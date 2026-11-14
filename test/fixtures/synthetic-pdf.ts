import { createCipheriv, createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { pdfR6Hash } from "@/services/ai/pdf-page-tree.service";

/**
 * Builds small synthetic PDFs for page-tree tests. Nothing here comes from a real document.
 *
 * A tree is a nested description: a number is that many leaf pages; an object is a /Pages node
 * whose /Count is the real number of leaves under it unless `count` overrides it ("omit" leaves it
 * out). Each leaf page has a one-line content stream ("Synthetic page N").
 */
export type TreeSpec = number | { kids: TreeSpec[]; count?: number | "omit"; inline?: boolean };

export type SyntheticPdfOptions = {
  /** Classic xref table (default) or a cross-reference stream (with a PNG predictor). */
  xref?: "table" | "stream";
  /** Put the catalog and page tree dictionaries in a compressed object stream (requires xref: "stream"). */
  objectStream?: boolean;
  /** Standard security handler with an empty user password. */
  encryption?: "rc4-r3" | "aesv2-r4" | "aesv3-r6";
  /** Structural damage, applied to the first /Pages node below the root unless stated. */
  damage?:
    | "missing-kids"
    | "kids-not-array"
    | "broken-kid-reference"
    | "kid-not-dictionary"
    | "circular-reference"
    | "repeated-kid"
    | "root-without-kids"
    | "free-kid-object"
    | "wrong-object-at-offset"
    | "catalog-not-dictionary"
    | "no-startxref"
    | "bad-xref-offset";
  /** Linearized file whose /N declares this page count. */
  linearizedDeclaredPages?: number;
  /** Text inside every page's content stream, after the page number. */
  pageText?: string;
};

type Obj = { num: number; body: string | Buffer; stream?: Buffer; streamDict?: string; inObjectStream?: boolean };

const enc = (s: string) => Buffer.from(s, "latin1");
const PAD = Buffer.from("28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a", "hex");

function leafCount(spec: TreeSpec): number {
  return typeof spec === "number" ? spec : spec.kids.reduce<number>((sum, kid) => sum + leafCount(kid), 0);
}

function rc4(key: Buffer, data: Buffer) {
  const s = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i] + key[i % key.length]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
  }
  const out = Buffer.alloc(data.length);
  for (let k = 0, i = 0, j = 0; k < data.length; k++) {
    i = (i + 1) & 255;
    j = (j + s[i]) & 255;
    [s[i], s[j]] = [s[j], s[i]];
    out[k] = data[k] ^ s[(s[i] + s[j]) & 255];
  }
  return out;
}

type Encryptor = { dict: string; streamKey: (num: number, gen: number) => (data: Buffer) => Buffer };

function makeEncryptor(kind: NonNullable<SyntheticPdfOptions["encryption"]>, fileId: Buffer): Encryptor {
  const P = -3904;
  const pBytes = Buffer.alloc(4);
  pBytes.writeInt32LE(P);
  if (kind === "aesv3-r6") {
    const fileKey = createHash("sha256").update("synthetic-file-key").digest();
    const vSalt = Buffer.from("0102030405060708", "hex");
    const kSalt = Buffer.from("1112131415161718", "hex");
    const empty = Buffer.alloc(0);
    const u = Buffer.concat([pdfR6Hash(empty, vSalt, empty), vSalt, kSalt]);
    const aesNoPad = (key: Buffer, data: Buffer) => {
      const c = createCipheriv("aes-256-cbc", key, Buffer.alloc(16));
      c.setAutoPadding(false);
      return Buffer.concat([c.update(data), c.final()]);
    };
    const ue = aesNoPad(pdfR6Hash(empty, kSalt, empty), fileKey);
    const owner = enc("owner");
    const ovSalt = Buffer.from("2122232425262728", "hex");
    const okSalt = Buffer.from("3132333435363738", "hex");
    const o = Buffer.concat([pdfR6Hash(owner, ovSalt, u), ovSalt, okSalt]);
    const oe = aesNoPad(pdfR6Hash(owner, okSalt, u), fileKey);
    const permsPlain = Buffer.concat([pBytes, Buffer.from([0xff, 0xff, 0xff, 0xff]), enc("Tadb"), Buffer.from([1, 2, 3, 4])]);
    const ecb = createCipheriv("aes-256-ecb", fileKey, null);
    ecb.setAutoPadding(false);
    const perms = Buffer.concat([ecb.update(permsPlain), ecb.final()]);
    const hex = (b: Buffer) => `<${b.toString("hex")}>`;
    return {
      dict: `<< /Filter /Standard /V 5 /R 6 /Length 256 /P ${P} /O ${hex(o)} /U ${hex(u)} /OE ${hex(oe)} /UE ${hex(ue)} /Perms ${hex(perms)} /CF << /StdCF << /CFM /AESV3 /AuthEvent /DocOpen /Length 32 >> >> /StmF /StdCF /StrF /StdCF >>`,
      streamKey: () => (data) => {
        const iv = createHash("md5").update(data).digest();
        const c = createCipheriv("aes-256-cbc", fileKey, iv);
        return Buffer.concat([iv, c.update(data), c.final()]);
      },
    };
  }

  const keyLength = 16;
  // Algorithm 3: /O from an owner password and the empty user password.
  let ownerKey = createHash("md5").update(Buffer.concat([enc("owner"), PAD]).subarray(0, 32)).digest();
  for (let i = 0; i < 50; i++) ownerKey = createHash("md5").update(ownerKey).digest();
  let o = rc4(ownerKey.subarray(0, keyLength), PAD);
  for (let i = 1; i <= 19; i++) o = rc4(Buffer.from(ownerKey.subarray(0, keyLength).map((b) => b ^ i)), o);
  // Algorithm 2: the file key for the empty user password.
  let key = createHash("md5").update(Buffer.concat([PAD, o, pBytes, fileId])).digest();
  for (let i = 0; i < 50; i++) key = createHash("md5").update(key.subarray(0, keyLength)).digest();
  const fileKey = key.subarray(0, keyLength);
  // Algorithm 5: /U.
  let u = rc4(fileKey, createHash("md5").update(Buffer.concat([PAD, fileId])).digest());
  for (let i = 1; i <= 19; i++) u = rc4(Buffer.from(fileKey.map((b) => b ^ i)), u);
  u = Buffer.concat([u, Buffer.alloc(16)]);
  const aes = kind === "aesv2-r4";
  const hex = (b: Buffer) => `<${b.toString("hex")}>`;
  const dict = aes
    ? `<< /Filter /Standard /V 4 /R 4 /Length 128 /P ${P} /O ${hex(o)} /U ${hex(u)} /CF << /StdCF << /CFM /AESV2 /AuthEvent /DocOpen /Length 16 >> >> /StmF /StdCF /StrF /StdCF >>`
    : `<< /Filter /Standard /V 2 /R 3 /Length 128 /P ${P} /O ${hex(o)} /U ${hex(u)} >>`;
  return {
    dict,
    streamKey: (num, gen) => {
      const objectKey = createHash("md5")
        .update(Buffer.concat([fileKey, Buffer.from([num & 255, (num >> 8) & 255, (num >> 16) & 255, gen & 255, (gen >> 8) & 255]), aes ? enc("sAlT") : Buffer.alloc(0)]))
        .digest()
        .subarray(0, Math.min(keyLength + 5, 16));
      return (data) => {
        if (!aes) return rc4(objectKey, data);
        const iv = createHash("md5").update(data).digest();
        const c = createCipheriv("aes-128-cbc", objectKey, iv);
        return Buffer.concat([iv, c.update(data), c.final()]);
      };
    },
  };
}

export function buildSyntheticPdf(tree: TreeSpec, options: SyntheticPdfOptions = {}): Buffer<ArrayBuffer> {
  const objects: Obj[] = [];
  let next = 1;
  const alloc = () => next++;
  const useObjStm = Boolean(options.objectStream);
  const xrefKind = useObjStm ? "stream" : options.xref ?? "table";
  const damage = options.damage;
  const fileId = createHash("md5").update(JSON.stringify({ tree, options })).digest();

  const linearizedNum = options.linearizedDeclaredPages !== undefined ? alloc() : null;
  const catalogNum = alloc();
  const fontNum = alloc();
  objects.push({ num: fontNum, body: "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>" });

  let pageNumber = 0;
  let firstChildNodeDone = false;
  let firstLeafNum: number | null = null;
  const missingNum = 900_000;

  // Returns the reference (or inline dictionary) for a node.
  function emit(spec: TreeSpec, parentNum: number | null, isRoot: boolean): { ref: string; num: number | null } {
    if (typeof spec === "number") throw new Error("emit expects a node");
    const num = alloc();
    const kidRefs: string[] = [];
    for (const kid of spec.kids) {
      if (typeof kid === "number") {
        for (let i = 0; i < kid; i++) kidRefs.push(emitLeaf(num));
      } else if (kid.inline) {
        kidRefs.push(emitInlineNode(kid, num));
      } else {
        kidRefs.push(emit(kid, num, false).ref);
      }
    }
    const real = leafCount(spec);
    const countPart = spec.count === "omit" ? "" : ` /Count ${spec.count ?? real}`;
    const parentPart = parentNum ? ` /Parent ${parentNum} 0 R` : "";
    let kidsPart = ` /Kids [${kidRefs.join(" ")}]`;

    const target = !isRoot && !firstChildNodeDone;
    if (target) firstChildNodeDone = true;
    if (isRoot && damage === "root-without-kids") kidsPart = "";
    if (target && damage === "missing-kids") kidsPart = "";
    if (target && damage === "kids-not-array") kidsPart = ` /Kids ${kidRefs[0] ?? "null"}`;
    if (target && damage === "broken-kid-reference") kidsPart = ` /Kids [${[...kidRefs, `${missingNum} 0 R`].join(" ")}]`;
    if (target && damage === "kid-not-dictionary") {
      const bad = alloc();
      objects.push({ num: bad, body: "42" });
      kidsPart = ` /Kids [${[...kidRefs, `${bad} 0 R`].join(" ")}]`;
    }
    if (target && damage === "circular-reference") kidsPart = ` /Kids [${[...kidRefs, `${parentNum} 0 R`].join(" ")}]`;
    if (target && damage === "repeated-kid") kidsPart = ` /Kids [${[...kidRefs, kidRefs[0]].join(" ")}]`;

    objects.push({ num, body: `<< /Type /Pages${kidsPart}${countPart}${parentPart} >>`, inObjectStream: useObjStm });
    return { ref: `${num} 0 R`, num };
  }

  function emitInlineNode(spec: Exclude<TreeSpec, number>, parentNum: number) {
    const kids: string[] = [];
    for (const kid of spec.kids) {
      if (typeof kid !== "number") throw new Error("inline nodes hold leaves only");
      for (let i = 0; i < kid; i++) kids.push(emitLeaf(parentNum));
    }
    const countPart = spec.count === "omit" ? "" : ` /Count ${spec.count ?? leafCount(spec)}`;
    return `<< /Type /Pages /Kids [${kids.join(" ")}]${countPart} >>`;
  }

  function emitLeaf(parentNum: number) {
    pageNumber += 1;
    const pageNum = alloc();
    const contentNum = alloc();
    if (firstLeafNum === null) firstLeafNum = pageNum;
    const text = `BT /F1 12 Tf 72 720 Td (Synthetic page ${pageNumber}${options.pageText ? ` ${options.pageText}` : ""}) Tj ET`;
    objects.push({ num: contentNum, body: "", stream: enc(text), streamDict: "" });
    objects.push({
      num: pageNum,
      body: `<< /Type /Page /Parent ${parentNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNum} 0 R >>`,
      inObjectStream: useObjStm,
    });
    return `${pageNum} 0 R`;
  }

  if (typeof tree === "number") tree = { kids: [tree] };
  const root = emit(tree, null, true);
  objects.push({
    num: catalogNum,
    body: damage === "catalog-not-dictionary" ? "[1 2 3]" : `<< /Type /Catalog /Pages ${root.ref} >>`,
    inObjectStream: useObjStm,
  });

  if (damage === "free-kid-object" && firstLeafNum !== null) {
    // The first page's object becomes free in the cross-reference table.
    const leaf = objects.find((o) => o.num === firstLeafNum);
    if (leaf) (leaf as Obj & { free?: boolean }).free = true;
  }

  const encryptor = options.encryption ? makeEncryptor(options.encryption, fileId) : null;
  const encryptNum = encryptor ? alloc() : null;

  // Object stream holding the compressed dictionaries.
  let objStmNum: number | null = null;
  const compressed = objects.filter((o) => o.inObjectStream);
  if (useObjStm) {
    objStmNum = alloc();
    let header = "";
    let bodies = "";
    for (const o of compressed) {
      header += `${o.num} ${bodies.length} `;
      bodies += `${o.body as string}\n`;
    }
    const plain = enc(header + bodies);
    objects.push({ num: objStmNum, body: "", stream: deflateSync(plain), streamDict: `/Type /ObjStm /N ${compressed.length} /First ${header.length} /Filter /FlateDecode` });
  }

  // Serialize.
  const chunks: Buffer[] = [enc("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")];
  let length = chunks[0].length;
  const offsets = new Map<number, number>();
  const write = (b: Buffer) => {
    chunks.push(b);
    length += b.length;
  };

  if (linearizedNum !== null) {
    // Placeholder sizes are fixed-width, then patched once the file length is known.
    offsets.set(linearizedNum, length);
    write(enc(`${linearizedNum} 0 obj\n<< /Linearized 1 /L LLLLLLLLLL /H [1 1] /O ${firstLeafNum} /E 1 /N ${options.linearizedDeclaredPages} /T TTTTTTTTTT >>\nendobj\n`));
    write(enc(`xref\n0 0\ntrailer\n<< /Size 1 /Root ${catalogNum} 0 R /ID [<${fileId.toString("hex")}> <${fileId.toString("hex")}>] /Prev PPPPPPPPPP >>\n`));
  }

  for (const o of objects.sort((a, b) => a.num - b.num)) {
    if (o.inObjectStream) continue;
    offsets.set(o.num, length);
    const header = damage === "wrong-object-at-offset" && o.num === firstLeafNum ? `${o.num + 1} 0 obj\n` : `${o.num} 0 obj\n`;
    if (o.stream) {
      const data = encryptor ? encryptor.streamKey(o.num, 0)(o.stream) : o.stream;
      write(Buffer.concat([enc(`${header}<< ${o.streamDict ?? ""} /Length ${data.length} >>\nstream\n`), data, enc("\nendstream\nendobj\n")]));
    } else {
      write(enc(`${header}${o.body as string}\nendobj\n`));
    }
  }
  if (encryptor && encryptNum) {
    offsets.set(encryptNum, length);
    write(enc(`${encryptNum} 0 obj\n${encryptor.dict}\nendobj\n`));
  }

  const size = next;
  const idPart = `/ID [<${fileId.toString("hex")}> <${fileId.toString("hex")}>]`;
  const encryptPart = encryptNum ? ` /Encrypt ${encryptNum} 0 R` : "";
  const isFree = (num: number) => Boolean((objects.find((o) => o.num === num) as (Obj & { free?: boolean }) | undefined)?.free);
  const xrefOffset = length + (damage === "bad-xref-offset" ? 7 : 0);
  const mainXrefAt = length;

  if (xrefKind === "table") {
    let table = `xref\n0 ${size}\n0000000000 65535 f \n`;
    for (let num = 1; num < size; num++) {
      const offset = offsets.get(num);
      table += offset === undefined || isFree(num) ? "0000000000 00001 f \n" : `${String(offset).padStart(10, "0")} 00000 n \n`;
    }
    write(enc(`${table}trailer\n<< /Size ${size} /Root ${catalogNum} 0 R ${idPart}${encryptPart} >>\n`));
  } else {
    const xrefNum = size;
    offsets.set(xrefNum, length);
    const rows: Buffer[] = [];
    const compressedIndex = new Map(compressed.map((o, i) => [o.num, i]));
    for (let num = 0; num <= xrefNum; num++) {
      const row = Buffer.alloc(7);
      if (num === 0 || isFree(num)) {
        row[0] = 0;
      } else if (compressedIndex.has(num)) {
        row[0] = 2;
        row.writeUInt32BE(objStmNum as number, 1);
        row.writeUInt16BE(compressedIndex.get(num) as number, 5);
      } else if (offsets.has(num)) {
        row[0] = 1;
        row.writeUInt32BE(offsets.get(num) as number, 1);
      }
      rows.push(row);
    }
    // PNG "Up" predictor (row type 2), as many PDF writers use.
    const predicted: Buffer[] = [];
    rows.forEach((row, r) => {
      const prev = r > 0 ? rows[r - 1] : Buffer.alloc(7);
      predicted.push(Buffer.concat([Buffer.from([2]), Buffer.from(row.map((b, i) => (b - prev[i]) & 255))]));
    });
    const data = deflateSync(Buffer.concat(predicted));
    write(
      Buffer.concat([
        enc(`${xrefNum} 0 obj\n<< /Type /XRef /Size ${xrefNum + 1} /W [1 4 2] /Root ${catalogNum} 0 R ${idPart}${encryptPart} /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> /Length ${data.length} >>\nstream\n`),
        data,
        enc("\nendstream\nendobj\n"),
      ]),
    );
  }
  if (damage !== "no-startxref") write(enc(`startxref\n${xrefOffset}\n%%EOF\n`));

  let pdf = Buffer.concat(chunks);
  if (linearizedNum !== null) {
    const text = pdf.toString("latin1")
      .replace("LLLLLLLLLL", String(pdf.length).padStart(10, "0"))
      .replace("TTTTTTTTTT", String(mainXrefAt).padStart(10, "0"))
      .replace("PPPPPPPPPP", String(mainXrefAt).padStart(10, "0"));
    pdf = Buffer.from(text, "latin1");
  }
  return pdf;
}

/**
 * Appends an incremental update that replaces the page tree root: its /Kids become the old kids
 * plus `addPages` new pages, and its /Count is `declaredCount` (default: the real total).
 */
export function appendPagesUpdate(base: Buffer, addPages: number, declaredCount?: number): Buffer<ArrayBuffer> {
  const text = base.toString("latin1");
  const catalog = /\/Type \/Catalog \/Pages (\d+) 0 R/.exec(text);
  const startxref = /startxref\n(\d+)\n%%EOF\n$/.exec(text);
  const sizeMatch = /\/Size (\d+)/g;
  let size = 0;
  for (const m of text.matchAll(sizeMatch)) size = Math.max(size, Number(m[1]));
  if (!catalog || !startxref) throw new Error("appendPagesUpdate needs a classic, unencrypted synthetic PDF");
  const rootNum = Number(catalog[1]);
  const rootBody = new RegExp(`\\n${rootNum} 0 obj\\n<< /Type /Pages /Kids \\[([^\\]]*)\\] /Count (\\d+)`).exec(text);
  if (!rootBody) throw new Error("root /Pages not found");
  const oldKids = rootBody[1].trim();
  const oldCount = Number(rootBody[2]);
  const fontNum = Number(/(\d+) 0 obj\n<< \/Type \/Font/.exec(text)?.[1]);

  const parts: string[] = [];
  const offsets = new Map<number, number>();
  let length = base.length;
  const add = (num: number, body: string) => {
    offsets.set(num, length);
    const chunk = `${num} 0 obj\n${body}\nendobj\n`;
    parts.push(chunk);
    length += Buffer.byteLength(chunk, "latin1");
  };
  const newKids: string[] = [];
  let num = size;
  for (let i = 0; i < addPages; i++) {
    const contentNum = num++;
    const pageNum = num++;
    const content = `BT /F1 12 Tf 72 720 Td (Appended page ${i + 1}) Tj ET`;
    add(contentNum, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
    add(pageNum, `<< /Type /Page /Parent ${rootNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${contentNum} 0 R >>`);
    newKids.push(`${pageNum} 0 R`);
  }
  add(rootNum, `<< /Type /Pages /Kids [${oldKids} ${newKids.join(" ")}] /Count ${declaredCount ?? oldCount + addPages} >>`);
  let table = `xref\n${rootNum} 1\n${String(offsets.get(rootNum)).padStart(10, "0")} 00000 n \n${size} ${num - size}\n`;
  for (let n = size; n < num; n++) table += `${String(offsets.get(n)).padStart(10, "0")} 00000 n \n`;
  const xrefAt = length;
  parts.push(`${table}trailer\n<< /Size ${num} /Root ${/\/Root (\d+) 0 R/.exec(text)?.[1]} 0 R /Prev ${startxref[1]} >>\nstartxref\n${xrefAt}\n%%EOF\n`);
  return Buffer.concat([base, Buffer.from(parts.join(""), "latin1")]);
}
