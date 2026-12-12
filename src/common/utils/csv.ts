/**
 * Escape a CSV cell against RFC 4180 quoting and spreadsheet formula injection
 * (=, +, -, @, tab, carriage return).
 */
export function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value);
  const formulaSafe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  const escaped = formulaSafe.replace(/"/g, '""');
  return `"${escaped}"`;
}

export function buildCsv(headers: string[], rows: Array<Array<unknown>>): string {
  const headerLine = headers.map(escapeCsvCell).join(',');
  const dataLines = rows.map((row) => row.map(escapeCsvCell).join(','));
  return [headerLine, ...dataLines].join('\r\n');
}

export interface ParsedCsv {
  headers: string[];
  rows: string[][];
}

/**
 * Parses an RFC-4180 CSV string (supporting quoted commas, escaped quotes,
 * embedded newlines inside quotes, UTF-8 BOM, and CRLF/LF line endings).
 */
export function parseCsv(text: string): ParsedCsv {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const allRows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const char = clean[i];
    const nextChar = clean[i + 1];

    if (inQuotes) {
      if (char === '"' && nextChar === '"') {
        currentField += '"';
        i += 1;
      } else if (char === '"') {
        inQuotes = false;
      } else {
        currentField += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      currentRow.push(currentField);
      currentField = '';
    } else if (char === '\r' && nextChar === '\n') {
      currentRow.push(currentField);
      if (currentRow.some((cell) => cell.trim() !== '')) {
        allRows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
      i += 1;
    } else if (char === '\n' || char === '\r') {
      currentRow.push(currentField);
      if (currentRow.some((cell) => cell.trim() !== '')) {
        allRows.push(currentRow);
      }
      currentRow = [];
      currentField = '';
    } else {
      currentField += char;
    }
  }

  if (currentField.length > 0 || currentRow.length > 0) {
    currentRow.push(currentField);
    if (currentRow.some((cell) => cell.trim() !== '')) {
      allRows.push(currentRow);
    }
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [] };
  }

  const [headers, ...rows] = allRows;
  return {
    headers: (headers ?? []).map((h) => h.trim()),
    rows,
  };
}
