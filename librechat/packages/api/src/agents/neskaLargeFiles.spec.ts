import {
  buildNeskaFileCard,
  compactNeskaLargeFiles,
  getNeskaLargeFileLimits,
  DEFAULT_NESKA_LARGE_FILE_LIMITS,
} from './neskaLargeFiles';
import type { NeskaCompactDeps, NeskaLargeFileCandidate } from './neskaLargeFiles';

type F = NeskaLargeFileCandidate;

const countTokens = (text: string) => Math.ceil(text.length / 4);

function deps(overrides: Partial<NeskaCompactDeps<F>> = {}): NeskaCompactDeps<F> {
  return {
    limits: DEFAULT_NESKA_LARGE_FILE_LIMITS,
    deliveryPathOf: (file) => file.llmDeliveryPath ?? undefined,
    codeCanRead: () => true,
    countTokens,
    readPdf: async () => ({ pages: 229, firstPagesText: 'ESCANDALL Pa de pagès', firstPagesCount: 2 }),
    readSheets: async () => [{ name: 'Novembre', rows: 4200, columns: 12 }],
    ...overrides,
  };
}

const bigPdf: F = {
  file_id: 'pdf-1',
  filename: 'escandalls_obrador.pdf',
  type: 'application/pdf',
  bytes: 1241583,
  llmDeliveryPath: 'provider',
  metadata: { destinationChosen: false },
};

describe('compactNeskaLargeFiles', () => {
  it('replaces a long PDF with a text card pointing at the sandbox copy', async () => {
    const { files, compacted } = await compactNeskaLargeFiles([bigPdf], deps());
    expect(compacted).toEqual(new Set(['pdf-1']));
    const card = files[0];
    expect(card.llmDeliveryPath).toBe('text');
    expect(card.metadata).toMatchObject({ destinationChosen: true, neskaLargeFile: true });
    expect(card.text).toContain('/mnt/data/escandalls_obrador.pdf');
    expect(card.text).toContain('229 pàgines');
    expect(card.text).toContain('ESCANDALL Pa de pagès');
    expect(countTokens(card.text ?? '')).toBeLessThan(4000);
  });

  it('never mutates the stored record', async () => {
    const original = { ...bigPdf, metadata: { ...bigPdf.metadata } };
    await compactNeskaLargeFiles([original], deps());
    expect(original).toEqual(bigPdf);
  });

  it('keeps a short PDF whole', async () => {
    const { files, compacted } = await compactNeskaLargeFiles(
      [bigPdf],
      deps({ readPdf: async () => ({ pages: 6, firstPagesText: 'x', firstPagesCount: 2 }) }),
    );
    expect(compacted.size).toBe(0);
    expect(files[0]).toBe(bigPdf);
  });

  it('keeps the file when the sandbox cannot open it (no card pointing at nothing)', async () => {
    const { files, compacted } = await compactNeskaLargeFiles(
      [bigPdf],
      deps({ codeCanRead: () => false }),
    );
    expect(compacted.size).toBe(0);
    expect(files[0]).toBe(bigPdf);
  });

  it('keeps the file when the PDF cannot be read', async () => {
    const { files } = await compactNeskaLargeFiles(
      [bigPdf],
      deps({
        readPdf: async () => {
          throw new Error('broken');
        },
      }),
    );
    expect(files[0]).toBe(bigPdf);
  });

  it('turns a big spreadsheet sent as text into a card with its sheets', async () => {
    const sheet: F = {
      file_id: 'xls-1',
      filename: 'vendes_2026.xlsx',
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      llmDeliveryPath: 'text',
      text: 'Novembre:\n' + 'producte,quantitat,preu\n'.repeat(6000),
    };
    const { files, compacted } = await compactNeskaLargeFiles([sheet], deps());
    expect(compacted.has('xls-1')).toBe(true);
    expect(files[0].text).toContain('«Novembre» (4.200 files × 12 columnes)');
    expect(files[0].text).toContain('pandas');
    expect(countTokens(files[0].text ?? '')).toBeLessThan(4000);
  });

  it('leaves small text files and files left for tools alone', async () => {
    const small: F = { file_id: 's', type: 'text/csv', llmDeliveryPath: 'text', text: 'a,b\n1,2' };
    const tool: F = { ...bigPdf, file_id: 't', llmDeliveryPath: 'none' };
    const { compacted } = await compactNeskaLargeFiles([small, tool], deps());
    expect(compacted.size).toBe(0);
  });
});

describe('getNeskaLargeFileLimits', () => {
  it('reads overrides and can be switched off', () => {
    expect(getNeskaLargeFileLimits({ NESKA_LARGE_FILES_PDF_PAGES: '10' })?.maxPdfPages).toBe(10);
    expect(getNeskaLargeFileLimits({ NESKA_LARGE_FILES: 'off' })).toBeNull();
    expect(getNeskaLargeFileLimits({ NESKA_LARGE_FILES_PDF_PAGES: 'x' })?.maxPdfPages).toBe(20);
  });
});

describe('buildNeskaFileCard', () => {
  it('says how big the whole file would be', () => {
    const card = buildNeskaFileCard({ filename: 'a.pdf', kind: 'pdf', pages: 229, fullTokens: 641200 });
    expect(card).toContain('641.200 tokens');
  });
});

describe('scanned PDFs', () => {
  it('keeps a scanned PDF whole up to the scanned limit (the model reads it as images)', async () => {
    const scan = async () => ({ pages: 24, firstPagesText: '--- Pàgina 1 ---\n \n', firstPagesCount: 2 });
    const { compacted } = await compactNeskaLargeFiles([bigPdf], deps({ readPdf: scan }));
    expect(compacted.size).toBe(0);
    const huge = async () => ({ pages: 120, firstPagesText: '--- Pàgina 1 ---\n', firstPagesCount: 2 });
    expect((await compactNeskaLargeFiles([bigPdf], deps({ readPdf: huge }))).compacted.size).toBe(1);
  });
});
