/** Rows as tab-separated text, which every spreadsheet pastes as cells: a cell with a line break or a quote is quoted. Pure. */
export const rowsToTsv = (rows: readonly (readonly string[])[]): string =>
  rows
    .map((row) =>
      row
        .map((cell) => {
          const text = cell.trim().replace(/\t/g, ' ');
          return /["\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
        })
        .join('\t'),
    )
    .join('\n');
