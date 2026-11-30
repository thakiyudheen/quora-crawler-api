require('dotenv').config();

const fs = require('fs');
const path = require('path');
const loggerFactory = require('@jobbatical/jb-logger');
const { SERVICE_NAME } = require('./constants');
const {
  closeQuoraSession,
  fetchKeywordResults,
  openQuoraSession,
} = require('./quora');
const { fetchKeywords } = require('./sheet');
const { escapeCsv, isHeadless } = require('./utils');

const logger = loggerFactory(SERVICE_NAME);

const OUTPUT_FILE = 'dry-run-quora-rows.csv';
const FALLBACK_COLUMNS = ['rowNumber', 'keyword', 'topic', 'url', 'status'];

function writeCsv(outputPath, rows) {
  const columns = Array.from(
    rows.reduce((set, row) => {
      Object.keys(row).forEach((key) => set.add(key));
      return set;
    }, new Set(FALLBACK_COLUMNS))
  );

  const lines = [columns.map(escapeCsv).join(',')];
  rows.forEach((row) => {
    lines.push(columns.map((column) => escapeCsv(row[column])).join(','));
  });

  fs.writeFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
  return columns;
}

async function exportQuoraRows() {
  const keywords = await fetchKeywords();
  logger.info({ totalKeywords: keywords.length }, 'Fetched Quora keywords');

  if (keywords.length === 0) {
    return [];
  }

  // Export does not read the Log tab: every found question is crawled. The set
  // still stops the same URL being crawled twice when two keywords share it.
  const seenUrls = new Set();
  const session = await openQuoraSession({ headless: isHeadless() });

  try {
    const rows = [];
    for (const keywordRow of keywords) {
      const fetched = await fetchKeywordResults(session, keywordRow, seenUrls);
      rows.push(...fetched.records);
    }
    return rows;
  } finally {
    await closeQuoraSession(session);
  }
}

async function main() {
  const rows = await exportQuoraRows();
  const outputPath = path.join(process.cwd(), OUTPUT_FILE);
  writeCsv(outputPath, rows);
  logger.info({ totalRows: rows.length, outputPath }, 'Wrote rows to CSV');
}

main().catch((err) => {
  logger.error({ err: err.message }, 'CSV export failed');
  process.exitCode = 1;
});

module.exports = { exportQuoraRows, writeCsv };
