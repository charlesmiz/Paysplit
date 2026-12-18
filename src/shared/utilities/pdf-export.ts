import type { LedgerTransactionDTO } from '../types/domain';

function formatPdfNgn(minorUnits: number): string {
  const isNegative = minorUnits < 0;
  const naira = Math.abs(minorUnits) / 100;
  const formatted = `NGN ${naira.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
  return isNegative ? `-${formatted}` : formatted;
}

function formatPdfDate(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  } catch {
    return iso;
  }
}

function sanitizeAscii(input: string): string {
  return input
    .replace(/\u20A6/g, 'NGN ')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapePdfText(input: string): string {
  return sanitizeAscii(input)
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text: string, maxChars: number): string[] {
  const clean = sanitizeAscii(text);
  if (clean.length <= maxChars) return [clean];
  const words = clean.split(' ');
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

interface PdfPageBuilder {
  commands: string[];
  addText: (
    text: string,
    x: number,
    y: number,
    opts?: { font?: 'F1' | 'F2'; size?: number; color?: [number, number, number] },
  ) => void;
  addLine: (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    opts?: { width?: number; color?: [number, number, number] },
  ) => void;
  addRect: (
    x: number,
    y: number,
    w: number,
    h: number,
    opts?: { fill?: [number, number, number]; stroke?: [number, number, number]; width?: number },
  ) => void;
}

function createPageBuilder(): PdfPageBuilder {
  const commands: string[] = [];
  return {
    commands,
    addText(text, x, y, opts) {
      const font = opts?.font ?? 'F1';
      const size = opts?.size ?? 10;
      const [r, g, b] = opts?.color ?? [0.09, 0.14, 0.21];
      commands.push(
        `BT /${font} ${size} Tf ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg 1 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)} Tm (${escapePdfText(text)}) Tj ET`,
      );
    },
    addLine(x1, y1, x2, y2, opts) {
      const width = opts?.width ?? 0.6;
      const [r, g, b] = opts?.color ?? [0.85, 0.88, 0.92];
      commands.push(
        `q ${width.toFixed(2)} w ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S Q`,
      );
    },
    addRect(x, y, w, h, opts) {
      const parts: string[] = ['q'];
      if (opts?.fill) {
        const [r, g, b] = opts.fill;
        parts.push(`${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`);
      }
      if (opts?.stroke) {
        const [r, g, b] = opts.stroke;
        parts.push(`${(opts.width ?? 0.6).toFixed(2)} w ${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} RG`);
      }
      const op = opts?.fill && opts?.stroke ? 'B' : opts?.fill ? 'f' : 'S';
      parts.push(`${x.toFixed(1)} ${y.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re ${op} Q`);
      commands.push(parts.join(' '));
    },
  };
}

function compilePdfDocument(pageStreams: string[]): Uint8Array {
  const objects: string[] = [];
  const pageRefs: string[] = [];

  for (let i = 0; i < pageStreams.length; i++) {
    pageRefs.push(`${5 + i * 2} 0 R`);
  }

  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(`<< /Type /Pages /Kids [${pageRefs.join(' ')}] /Count ${pageStreams.length} >>`);
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');

  for (let i = 0; i < pageStreams.length; i++) {
    const stream = pageStreams[i];
    const pageObjNum = 5 + i * 2;
    const contentObjNum = pageObjNum + 1;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentObjNum} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  }

  let body = '%PDF-1.4\n';
  const offsets: number[] = [0];

  for (let i = 0; i < objects.length; i++) {
    offsets.push(body.length);
    body += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }

  const xrefOffset = body.length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  const bytes = new Uint8Array(body.length);
  for (let i = 0; i < body.length; i++) {
    bytes[i] = body.charCodeAt(i) & 0xff;
  }
  return bytes;
}

function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Reconciled statement totals calculated strictly from ledger directions.
 * Net Movement ALWAYS equals Total Credits - Total Debits.
 */
export interface StatementReconciledTotals {
  recordCount: number;
  creditCount: number;
  debitCount: number;
  totalCreditsMinor: number;
  totalDebitsMinor: number;
  netMovementMinor: number;
}

export function computeStatementTotals(
  transactions: LedgerTransactionDTO[],
): StatementReconciledTotals {
  let totalCreditsMinor = 0;
  let totalDebitsMinor = 0;
  let creditCount = 0;
  let debitCount = 0;

  for (const tx of transactions) {
    const amount = Number.isFinite(tx.amountMinor) ? Math.abs(Math.round(tx.amountMinor)) : 0;
    if (tx.direction === 'credit') {
      totalCreditsMinor += amount;
      creditCount += 1;
    } else {
      totalDebitsMinor += amount;
      debitCount += 1;
    }
  }

  return {
    recordCount: transactions.length,
    creditCount,
    debitCount,
    totalCreditsMinor,
    totalDebitsMinor,
    netMovementMinor: totalCreditsMinor - totalDebitsMinor,
  };
}

/**
 * Builds the canonical FR-23 receipt metadata rows from real persisted fields.
 * Unavailable or non-applicable values are explicitly labeled rather than fabricated.
 */
export function buildTransactionReceiptRows(
  tx: LedgerTransactionDTO,
  ownerName?: string,
): Array<[string, string]> {
  const feeDisplay =
    typeof tx.feeMinor === 'number'
      ? formatPdfNgn(tx.feeMinor)
      : 'Not applicable';
  const grossDisplay =
    typeof tx.grossAmountMinor === 'number'
      ? formatPdfNgn(tx.grossAmountMinor)
      : 'Not applicable';

  const rows: Array<[string, string]> = [
    ['Account Holder', ownerName || 'PaySplit Customer'],
    ['Transaction Reference', tx.reference || tx.id],
    ['Provider Reference', tx.providerReference || 'Not applicable'],
    ['Transaction ID', tx.id],
    ['Occurred At', formatPdfDate(tx.occurredAt || tx.createdAt)],
    ['Direction', tx.direction.toUpperCase()],
    ['Source Account', tx.sourceAccountLabel || 'Unavailable'],
    ['Destination', tx.destinationLabel || tx.destinationType.replace(/_/g, ' ')],
    [
      'Destination Type',
      tx.destinationType === 'beneficiary_reserve'
        ? 'Beneficiary Reserve (Pending Payout)'
        : tx.destinationType.replace(/_/g, ' '),
    ],
    ['Fee Breakdown', feeDisplay],
    ...(typeof tx.grossAmountMinor === 'number'
      ? [['Gross Amount', grossDisplay] as [string, string]]
      : []),
    ['Associated Split Rule', tx.splitRuleName || 'Not applicable'],
    ['Allocation Execution Ref', tx.allocationExecutionRef || 'Not applicable'],
    ...(tx.inflowReference
      ? [['Salary Inflow Ref', tx.inflowReference] as [string, string]]
      : []),
    ['Currency', tx.currency || 'NGN'],
    ['Narration', tx.narration || 'Not applicable'],
  ];

  return rows;
}

export function buildTransactionReceiptPdfBytes(
  tx: LedgerTransactionDTO,
  ownerName?: string,
): Uint8Array {
  const page = createPageBuilder();
  const navy: [number, number, number] = [0.059, 0.149, 0.278];
  const teal: [number, number, number] = [0.051, 0.58, 0.533];
  const muted: [number, number, number] = [0.39, 0.45, 0.54];
  const dark: [number, number, number] = [0.09, 0.14, 0.21];

  // Header band
  page.addRect(0, 742, 595.28, 100, { fill: navy });
  page.addText('PaySplit', 48, 800, { font: 'F2', size: 22, color: [1, 1, 1] });
  page.addText('OFFICIAL LEDGER TRANSACTION RECEIPT', 48, 778, {
    font: 'F2',
    size: 10,
    color: [0.58, 0.87, 0.84],
  });
  page.addText(`Generated: ${formatPdfDate(new Date().toISOString())}`, 360, 800, {
    font: 'F1',
    size: 8.5,
    color: [0.82, 0.87, 0.93],
  });

  // Amount hero box
  page.addRect(48, 636, 499, 86, { fill: [0.965, 0.976, 0.99], stroke: [0.85, 0.89, 0.94] });
  page.addText('TRANSACTION AMOUNT', 66, 698, { font: 'F2', size: 9, color: muted });
  const signPrefix = tx.direction === 'credit' ? '+' : '-';
  page.addText(`${signPrefix}${formatPdfNgn(tx.amountMinor)}`, 66, 668, {
    font: 'F2',
    size: 24,
    color: navy,
  });
  const displayStatus =
    tx.destinationType === 'beneficiary_reserve'
      ? 'RESERVED (PENDING PAYOUT)'
      : tx.status.toUpperCase();
  page.addText(`Status: ${displayStatus}`, 340, 698, {
    font: 'F2',
    size: 9.5,
    color: tx.status === 'confirmed' ? teal : dark,
  });
  page.addText(`Category: ${tx.category.replace(/_/g, ' ').toUpperCase()}`, 66, 648, {
    font: 'F1',
    size: 9,
    color: muted,
  });

  // Key-value metadata table
  let y = 606;
  const rows = buildTransactionReceiptRows(tx, ownerName);

  page.addText('TRANSACTION DETAILS', 48, y, { font: 'F2', size: 10, color: navy });
  y -= 10;
  page.addLine(48, y, 547, y, { width: 1, color: [0.82, 0.86, 0.91] });
  y -= 18;

  for (const [label, value] of rows) {
    const wrapped = wrapText(value, 58);
    page.addText(label, 48, y, { font: 'F2', size: 9, color: muted });
    for (let idx = 0; idx < wrapped.length; idx++) {
      page.addText(wrapped[idx], 205, y - idx * 13, { font: 'F1', size: 9, color: dark });
    }
    const rowHeight = Math.max(20, wrapped.length * 13 + 7);
    y -= rowHeight;
    page.addLine(48, y + 7, 547, y + 7, { width: 0.4, color: [0.91, 0.93, 0.96] });
  }

  // Footer
  page.addLine(48, 60, 547, 60, { width: 0.6, color: [0.85, 0.88, 0.92] });
  page.addText(
    'PaySplit Automated Salary Allocation Ledger  |  System-generated from immutable double-entry records.',
    48,
    44,
    { font: 'F1', size: 8, color: muted },
  );

  return compilePdfDocument([page.commands.join('\n')]);
}

export function downloadTransactionReceiptPdf(
  tx: LedgerTransactionDTO,
  ownerName?: string,
): void {
  const bytes = buildTransactionReceiptPdfBytes(tx, ownerName);
  const safeRef = sanitizeAscii(tx.reference || tx.id).replace(/[^A-Za-z0-9_-]/g, '_');
  triggerPdfDownload(bytes, `paysplit-receipt-${safeRef}.pdf`);
}

export interface TransactionStatementPdfOptions {
  ownerName?: string;
  destinationType?: string;
  status?: string;
  dateFrom?: string;
  dateTo?: string;
  search?: string;
}

export function buildTransactionStatementPdfBytes(
  transactions: LedgerTransactionDTO[],
  options?: TransactionStatementPdfOptions,
): Uint8Array {
  const navy: [number, number, number] = [0.059, 0.149, 0.278];
  const teal: [number, number, number] = [0.051, 0.58, 0.533];
  const muted: [number, number, number] = [0.39, 0.45, 0.54];
  const dark: [number, number, number] = [0.09, 0.14, 0.21];

  const rowsPerPage = 23;
  const totalPages = Math.max(1, Math.ceil(transactions.length / rowsPerPage));
  const totals = computeStatementTotals(transactions);

  const filterSummaryParts: string[] = [];
  if (options?.destinationType && options.destinationType !== 'all') {
    filterSummaryParts.push(`Type: ${options.destinationType}`);
  }
  if (options?.status && options.status !== 'all') {
    filterSummaryParts.push(`Status: ${options.status}`);
  }
  if (options?.dateFrom) filterSummaryParts.push(`From: ${options.dateFrom}`);
  if (options?.dateTo) filterSummaryParts.push(`To: ${options.dateTo}`);
  if (options?.search) filterSummaryParts.push(`Query: ${options.search}`);
  const filterSummary =
    filterSummaryParts.length > 0 ? filterSummaryParts.join('  |  ') : 'All transactions';

  const netSign = totals.netMovementMinor > 0 ? '+' : '';
  const netDisplay = `${netSign}${formatPdfNgn(totals.netMovementMinor)}`;

  const pageStreams: string[] = [];

  for (let p = 0; p < totalPages; p++) {
    const page = createPageBuilder();
    const slice = transactions.slice(p * rowsPerPage, (p + 1) * rowsPerPage);

    // Header
    page.addRect(0, 760, 595.28, 82, { fill: navy });
    page.addText('PaySplit', 40, 808, { font: 'F2', size: 20, color: [1, 1, 1] });
    page.addText('RECONCILED TRANSACTION STATEMENT', 40, 786, {
      font: 'F2',
      size: 10,
      color: [0.58, 0.87, 0.84],
    });
    page.addText(`Page ${p + 1} of ${totalPages}`, 490, 808, {
      font: 'F1',
      size: 9,
      color: [0.85, 0.9, 0.95],
    });
    page.addText(`Generated: ${formatPdfDate(new Date().toISOString())}`, 365, 786, {
      font: 'F1',
      size: 8,
      color: [0.8, 0.86, 0.92],
    });

    let y = 738;
    if (p === 0) {
      page.addRect(40, 668, 515, 78, { fill: [0.965, 0.976, 0.99], stroke: [0.86, 0.89, 0.94] });
      page.addText(`Account Holder: ${options?.ownerName || 'PaySplit Customer'}`, 52, 730, {
        font: 'F2',
        size: 9.5,
        color: dark,
      });
      page.addText(`Records: ${totals.recordCount} (${totals.creditCount} credits, ${totals.debitCount} debits)`, 330, 730, {
        font: 'F1',
        size: 8.5,
        color: muted,
      });
      page.addText(`Filters: ${filterSummary}`.slice(0, 88), 52, 713, {
        font: 'F1',
        size: 8.5,
        color: muted,
      });
      page.addText(
        `Total Credits: +${formatPdfNgn(totals.totalCreditsMinor)}   |   Total Debits: -${formatPdfNgn(totals.totalDebitsMinor)}`,
        52,
        695,
        { font: 'F2', size: 8.8, color: dark },
      );
      page.addText(
        `Net Movement (Credits - Debits): ${netDisplay}`,
        52,
        679,
        { font: 'F2', size: 9, color: teal },
      );
      y = 648;
    }

    // Table header
    page.addRect(40, y - 6, 515, 20, { fill: [0.93, 0.95, 0.98] });
    page.addText('DATE', 46, y, { font: 'F2', size: 8, color: muted });
    page.addText('REFERENCE', 112, y, { font: 'F2', size: 8, color: muted });
    page.addText('CATEGORY / DESTINATION', 226, y, { font: 'F2', size: 8, color: muted });
    page.addText('STATUS', 402, y, { font: 'F2', size: 8, color: muted });
    page.addText('AMOUNT', 466, y, { font: 'F2', size: 8, color: muted });
    y -= 22;

    if (slice.length === 0) {
      page.addText('No transactions matched the selected filters.', 46, y, {
        font: 'F1',
        size: 9.5,
        color: muted,
      });
    } else {
      for (const tx of slice) {
        const shortDate = (tx.occurredAt || tx.createdAt || '').slice(0, 10);
        const refText = sanitizeAscii(tx.reference || tx.id).slice(0, 18);
        const desc = sanitizeAscii(
          `${tx.category.replace(/_/g, ' ')} - ${tx.destinationLabel || tx.destinationType}`,
        ).slice(0, 30);
        const statusText =
          tx.destinationType === 'beneficiary_reserve'
            ? 'RESERVED'
            : (tx.status || '').toUpperCase();
        const sign = tx.direction === 'credit' ? '+' : '-';
        page.addText(shortDate, 46, y, { font: 'F1', size: 8, color: dark });
        page.addText(refText, 112, y, { font: 'F1', size: 8, color: muted });
        page.addText(desc, 226, y, { font: 'F1', size: 8, color: dark });
        page.addText(statusText, 402, y, {
          font: 'F2',
          size: 7.5,
          color: statusText === 'CONFIRMED' ? teal : dark,
        });
        page.addText(`${sign}${formatPdfNgn(tx.amountMinor)}`, 464, y, {
          font: 'F2',
          size: 8,
          color: dark,
        });
        y -= 22;
        page.addLine(40, y + 12, 555, y + 12, { width: 0.35, color: [0.91, 0.93, 0.96] });
      }
    }

    page.addLine(40, 56, 555, 56, { width: 0.6, color: [0.85, 0.88, 0.92] });
    page.addText(
      'PaySplit Ledger Statement  |  Immutable double-entry accounting export.',
      40,
      40,
      { font: 'F1', size: 8, color: muted },
    );

    pageStreams.push(page.commands.join('\n'));
  }

  return compilePdfDocument(pageStreams);
}

export function downloadTransactionStatementPdf(
  transactions: LedgerTransactionDTO[],
  options?: TransactionStatementPdfOptions,
): void {
  const bytes = buildTransactionStatementPdfBytes(transactions, options);
  const dateStamp = new Date().toISOString().slice(0, 10);
  triggerPdfDownload(bytes, `paysplit-statement-${dateStamp}.pdf`);
}
