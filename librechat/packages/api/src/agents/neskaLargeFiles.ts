/**
 * Neska: long PDFs and big spreadsheets stay in the code sandbox (Arnau, 2026-12-16).
 *
 * Every step of a turn (each tool call and the answer) resends the whole conversation, files
 * included, and plan usage caches nothing. One 229-page PDF sent natively cost ~694k input
 * tokens per step and emptied the ChatGPT plan's 5-hour window in two questions. Excel files
 * went as CSV text, cut silently at `fileTokenLimit`.
 *
 * A file past the limits below no longer reaches the model whole. The model gets a short card
 * instead: name, size (pages, or sheets with their rows and columns), where the full file is in
 * the sandbox (`/mnt/data/<name>`, provisioned on the first code call), how to read only what
 * the question needs, and the beginning of the file. Small files keep their current route.
 *
 * Nothing stored changes: the card replaces the file only in this turn's model input.
 */
import getStream from 'get-stream';
import { EToolResources, canToolResourceConsume } from 'librechat-data-provider';
import type { TokenCountFn } from '~/utils/text';
import type { ServerRequest } from '~/types';
import { processTextWithTokenLimit } from '~/utils/text';
import { resolveDownloadPath } from '~/storage/path';

export interface NeskaLargeFileLimits {
  /** PDFs with more pages than this go to the sandbox. */
  maxPdfPages: number;
  /** Text attachments (Excel as CSV, Word, long text) past this many tokens go to the sandbox. */
  maxTextTokens: number;
  /** How much of the beginning of the file the card carries, in tokens. */
  previewTokens: number;
  /** Scanned PDFs (no text layer) the sandbox may not read: keep them whole up to this many pages. */
  maxScannedPdfPages: number;
}

export const DEFAULT_NESKA_LARGE_FILE_LIMITS: NeskaLargeFileLimits = {
  maxPdfPages: 20,
  maxTextTokens: 12000,
  previewTokens: 2500,
  maxScannedPdfPages: 60,
};

const positiveInt = (value: string | undefined, fallback: number): number => {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** Limits from the environment; `NESKA_LARGE_FILES=off` turns the whole thing off. */
export function getNeskaLargeFileLimits(
  env: Record<string, string | undefined> = process.env,
): NeskaLargeFileLimits | null {
  if ((env.NESKA_LARGE_FILES ?? '').trim().toLowerCase() === 'off') {
    return null;
  }
  const d = DEFAULT_NESKA_LARGE_FILE_LIMITS;
  return {
    maxPdfPages: positiveInt(env.NESKA_LARGE_FILES_PDF_PAGES, d.maxPdfPages),
    maxTextTokens: positiveInt(env.NESKA_LARGE_FILES_TEXT_TOKENS, d.maxTextTokens),
    previewTokens: positiveInt(env.NESKA_LARGE_FILES_PREVIEW_TOKENS, d.previewTokens),
    maxScannedPdfPages: positiveInt(env.NESKA_LARGE_FILES_SCANNED_PDF_PAGES, d.maxScannedPdfPages),
  };
}

export interface NeskaSheetInfo {
  name: string;
  rows: number;
  columns: number;
}

/** What the card says about a file. */
export interface NeskaFileFacts {
  filename: string;
  kind: 'pdf' | 'spreadsheet' | 'document';
  pages?: number;
  sheets?: NeskaSheetInfo[];
  /** Estimated tokens the whole file would cost per step. */
  fullTokens?: number;
  /** Beginning of the file, already cut to the preview budget. */
  preview?: string;
  previewLabel?: string;
}

const fmt = (n: number): string => n.toLocaleString('ca-ES');

/** The text the model gets in place of a large file. Catalan, like the rest of Neska's prompt. */
export function buildNeskaFileCard(facts: NeskaFileFacts): string {
  const path = `/mnt/data/${facts.filename}`;
  let size = '';
  if (facts.kind === 'pdf' && facts.pages != null) {
    size = `PDF de ${fmt(facts.pages)} pàgines`;
  } else if (facts.kind === 'spreadsheet' && facts.sheets?.length) {
    const list = facts.sheets
      .map((s) => `«${s.name}» (${fmt(s.rows)} files × ${fmt(s.columns)} columnes)`)
      .join(', ');
    size = `full de càlcul amb ${facts.sheets.length} ${facts.sheets.length === 1 ? 'full' : 'fulls'}: ${list}`;
  } else {
    size = 'document llarg';
  }
  const cost = facts.fullTokens ? ` Sencer costaria uns ${fmt(facts.fullTokens)} tokens a cada pas.` : '';
  const howTo =
    facts.kind === 'pdf'
      ? 'Per llegir-lo, fes servir les eines de codi a la zona de treball: busca primer en quines pàgines surt el que et demanen (per exemple, `pdftotext -layout` pàgina a pàgina amb `-f N -l N` i `grep -i` de les paraules clau) i després llegeix només aquelles pàgines amb `pdftotext -layout -f N -l M`.'
      : facts.kind === 'spreadsheet'
        ? 'Per llegir-lo, fes servir les eines de codi a la zona de treball (comença amb `describe` de la skill neska-excel si la tens, i després pandas o openpyxl): llegeix tots els fulls i totes les files que calguin, filtra-hi el que et demanen i porta només aquestes files o el resultat.'
        : 'Per llegir-lo, fes servir les eines de codi a la zona de treball: busca-hi el que et demanen i llegeix només aquells trossos.';
  const lines: string[] = [
    `[Fitxer gran a la zona de treball: «${facts.filename}», ${size}.]`,
    `No el tens sencer en aquest missatge, per no gastar el pla.${cost} El fitxer complet és a ${path} (si no hi és, mira ${'`ls /mnt/data`'}).`,
    howTo,
    'Si cal sumar, comptar o comparar tot el document, fes el càlcul a la zona de treball i porta només el resultat. No imprimeixis mai el fitxer sencer a la sortida de les eines.',
    'Si la pregunta és sobre tot el document (un resum, una revisió), llegeix-lo sencer per trossos (per exemple de 20 en 20 pàgines) i ves-ne prenent notes abans de respondre. Per editar-lo, treballa sobre una còpia del fitxer sencer i torna el fitxer nou.',
    facts.kind === 'pdf'
      ? 'A la resposta, digues de quines pàgines has tret la informació.'
      : 'A la resposta, digues de quins fulls i files has tret la informació.',
  ];
  if (facts.preview && facts.preview.trim()) {
    lines.push('', `${facts.previewLabel ?? 'Inici del fitxer'}:`, facts.preview.trim());
  }
  return lines.join('\n');
}

/** The fields of an attachment this module reads. */
export interface NeskaLargeFileCandidate {
  file_id?: string;
  filename?: string;
  type?: string;
  bytes?: number;
  text?: string | null;
  llmDeliveryPath?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface NeskaPdfSummary {
  pages: number;
  /** Text of the first pages, for the preview. */
  firstPagesText: string;
  firstPagesCount: number;
}

export interface NeskaCompactDeps<T extends NeskaLargeFileCandidate> {
  limits: NeskaLargeFileLimits;
  /** The route this turn delivers the file by ('provider', 'text', 'none' or undefined). */
  deliveryPathOf: (file: T) => string | undefined;
  /** Whether the code sandbox can open this file on this turn. */
  codeCanRead: (file: T) => boolean;
  countTokens: TokenCountFn;
  /** Page count and first pages of a PDF; throws or returns null when it cannot be read. */
  readPdf: (file: T) => Promise<NeskaPdfSummary | null>;
  /** Sheets of a spreadsheet; null when not a spreadsheet or unreadable. */
  readSheets?: (file: T) => Promise<NeskaSheetInfo[] | null>;
  /** Tokens per PDF page for the cost estimate (OpenAI ~2,800 measured on prova). */
  pdfTokensPerPage?: number;
}

const SPREADSHEET = /spreadsheet|excel|sheet|csv/i;

/**
 * Returns this turn's attachments with every large one replaced by a card delivered as text,
 * and the ids of those replaced. Records are cloned, never mutated. A file the sandbox cannot
 * open keeps its route: the card would point at nothing.
 */
export async function compactNeskaLargeFiles<T extends NeskaLargeFileCandidate>(
  files: readonly T[],
  deps: NeskaCompactDeps<T>,
): Promise<{ files: T[]; compacted: Set<string> }> {
  const compacted = new Set<string>();
  const out: T[] = [];
  for (const file of files) {
    let replacement: T | null = null;
    try {
      replacement = await compactOne(file, deps);
    } catch {
      replacement = null;
    }
    if (replacement) {
      if (file.file_id) compacted.add(file.file_id);
      out.push(replacement);
    } else {
      out.push(file);
    }
  }
  return { files: out, compacted };
}

async function compactOne<T extends NeskaLargeFileCandidate>(
  file: T,
  deps: NeskaCompactDeps<T>,
): Promise<T | null> {
  const { limits } = deps;
  const path = deps.deliveryPathOf(file);
  const filename = file.filename ?? 'fitxer';
  if (path === 'none' || !deps.codeCanRead(file)) {
    return null;
  }

  let card: string | null = null;
  if (file.type === 'application/pdf' && path === 'provider') {
    const pdf = await deps.readPdf(file);
    if (!pdf || pdf.pages <= limits.maxPdfPages) {
      return null;
    }
    /* A scan has no text to search in the sandbox; the model reads its pages as images. */
    const scanned = pdf.firstPagesText.replace(/--- Pàgina \d+ ---|\s/g, '').length < 20;
    if (scanned && pdf.pages <= limits.maxScannedPdfPages) {
      return null;
    }
    const preview = await cut(pdf.firstPagesText, limits.previewTokens, deps.countTokens);
    card = buildNeskaFileCard({
      filename,
      kind: 'pdf',
      pages: pdf.pages,
      fullTokens: pdf.pages * (deps.pdfTokensPerPage ?? 2800),
      preview,
      previewLabel:
        pdf.firstPagesCount > 1 ? `Inici del PDF (pàgines 1–${pdf.firstPagesCount})` : 'Inici del PDF (pàgina 1)',
    });
  } else if (path === 'text' && typeof file.text === 'string' && file.text.length > 0) {
    const fullTokens = await deps.countTokens(file.text);
    if (fullTokens <= limits.maxTextTokens) {
      return null;
    }
    const isSheet = SPREADSHEET.test(file.type ?? '') || /\.(xlsx|xlsm|xls|ods|csv)$/i.test(filename);
    const sheets = isSheet && deps.readSheets ? await deps.readSheets(file).catch(() => null) : null;
    const preview = await cut(file.text, limits.previewTokens, deps.countTokens);
    card = buildNeskaFileCard({
      filename,
      kind: isSheet ? 'spreadsheet' : 'document',
      sheets: sheets ?? undefined,
      fullTokens,
      preview,
    });
  }
  if (card == null) {
    return null;
  }
  return {
    ...file,
    text: card,
    llmDeliveryPath: 'text',
    /* A chosen destination is not re-resolved per turn, so the card stays text. */
    metadata: { ...(file.metadata ?? {}), destinationChosen: true, neskaLargeFile: true },
  };
}

async function cut(text: string, tokenLimit: number, tokenCountFn: TokenCountFn): Promise<string> {
  const { text: limited } = await processTextWithTokenLimit({ text, tokenLimit, tokenCountFn });
  return limited;
}

/** Small LRU so a conversation does not re-read the same PDF on every turn. */
export class NeskaFactsCache<V> {
  private map = new Map<string, V>();
  constructor(private max = 64) {}
  get(key: string): V | undefined {
    const v = this.map.get(key);
    if (v !== undefined) {
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
  }
}

/** Page count and the text of the first pages, from PDF bytes. */
export async function summarizePdfBytes(data: Uint8Array, firstPages = 2): Promise<NeskaPdfSummary> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await getDocument({ data, isEvalSupported: false }).promise;
  try {
    const count = Math.min(firstPages, pdf.numPages);
    let text = '';
    for (let i = 1; i <= count; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const pageText = content.items
        .map((item) => ('str' in item ? (item as { str: string }).str : ''))
        .join(' ');
      text += `--- Pàgina ${i} ---\n${pageText}\n`;
    }
    return { pages: pdf.numPages, firstPagesText: text, firstPagesCount: count };
  } finally {
    await pdf.destroy();
  }
}

/** Sheet names with their used rows and columns, from spreadsheet bytes. */
export async function summarizeSheetBytes(data: Buffer): Promise<NeskaSheetInfo[]> {
  const { read, utils } = await import('xlsx');
  const workbook = read(data, { type: 'buffer', sheetRows: 0, bookSheets: false });
  return workbook.SheetNames.map((name) => {
    const ref = workbook.Sheets[name]?.['!ref'];
    if (!ref) return { name, rows: 0, columns: 0 };
    const range = utils.decode_range(ref);
    return { name, rows: range.e.r - range.s.r + 1, columns: range.e.c - range.s.c + 1 };
  });
}

/** Downloads a stored attachment's bytes through its storage strategy. */
type DownloadStrategy = (source: string) => {
  getDownloadStream?: (req: ServerRequest, filepath: string) => Promise<NodeJS.ReadableStream>;
};

export type StoredAttachment = NeskaLargeFileCandidate & {
  source?: string;
  filepath?: string;
  storageKey?: string;
};

const pdfCache = new NeskaFactsCache<NeskaPdfSummary | null>();
const sheetCache = new NeskaFactsCache<NeskaSheetInfo[] | null>();
/** Above this a file is not opened here at all (the upload limit is 50 MB). */
const MAX_INSPECT_BYTES = 60 * 1024 * 1024;

async function readStoredBytes(
  req: ServerRequest,
  file: StoredAttachment,
  getStrategyFunctions: DownloadStrategy,
): Promise<Buffer | null> {
  if ((!file.filepath && !file.storageKey) || (file.bytes ?? 0) > MAX_INSPECT_BYTES) {
    return null;
  }
  const { getDownloadStream } = getStrategyFunctions(file.source ?? 'local');
  if (!getDownloadStream) {
    return null;
  }
  const stream = await getDownloadStream(
    req,
    resolveDownloadPath(file as Parameters<typeof resolveDownloadPath>[0]),
  );
  return await getStream.buffer(stream as unknown as Parameters<typeof getStream.buffer>[0]);
}

const cacheKey = (file: StoredAttachment): string =>
  `${file.file_id ?? file.filepath ?? file.filename}:${file.bytes ?? ''}`;

export type NeskaLargeFileCompactor = <T extends StoredAttachment>(
  files: readonly T[],
  options: { deliveryPathOf: (file: T) => string | undefined; executeCode: boolean },
) => Promise<{ files: T[]; compacted: Set<string> }>;

/**
 * The compactor the agent client runs over a turn's attachments, before text context and
 * provider documents are built from them. Null when switched off.
 */
export function createNeskaLargeFileCompactor({
  req,
  getStrategyFunctions,
  countTokens,
  env = process.env,
}: {
  req: ServerRequest;
  getStrategyFunctions: DownloadStrategy;
  countTokens: TokenCountFn;
  env?: Record<string, string | undefined>;
}): NeskaLargeFileCompactor | null {
  const limits = getNeskaLargeFileLimits(env);
  if (!limits) {
    return null;
  }
  return async function compact<T extends StoredAttachment>(
    files: readonly T[],
    {
      deliveryPathOf,
      executeCode,
    }: { deliveryPathOf: (file: T) => string | undefined; executeCode: boolean },
  ): Promise<{ files: T[]; compacted: Set<string> }> {
    if (!executeCode || files.length === 0) {
      return { files: [...files], compacted: new Set() };
    }
    return compactNeskaLargeFiles(files, {
      limits,
      deliveryPathOf,
      countTokens,
      codeCanRead: (file) =>
        canToolResourceConsume(EToolResources.execute_code, file.type ?? ''),
      readPdf: async (file) => {
        const key = cacheKey(file);
        const cached = pdfCache.get(key);
        if (cached !== undefined) return cached;
        const bytes = await readStoredBytes(req, file, getStrategyFunctions);
        const summary = bytes ? await summarizePdfBytes(new Uint8Array(bytes)) : null;
        pdfCache.set(key, summary);
        return summary;
      },
      readSheets: async (file) => {
        const key = cacheKey(file);
        const cached = sheetCache.get(key);
        if (cached !== undefined) return cached;
        const bytes = await readStoredBytes(req, file, getStrategyFunctions);
        const sheets = bytes ? await summarizeSheetBytes(bytes) : null;
        sheetCache.set(key, sheets);
        return sheets;
      },
    });
  };
}
