const loggerFactory = require('@jobbatical/jb-logger');
const { SERVICE_NAME } = require('./constants');

const logger = loggerFactory(SERVICE_NAME);

async function parseWebhookResponse(response, label) {
  const text = await response.text();
  let result;
  try {
    result = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `${label} did not return JSON (status ${response.status}): ${text.slice(
        0,
        250
      )}`
    );
  }

  if (result.error) {
    throw new Error(`Sheet Error: ${result.error}`);
  }
  if (result.status === 'error') {
    throw new Error(`Sheet Error: ${result.message}`);
  }
  return result;
}

async function readRows(type) {
  const response = await fetch(
    `${process.env.QUORA_SHEET_WEBHOOK}?type=${encodeURIComponent(type)}`,
    { redirect: 'follow' }
  );
  if (!response.ok) {
    throw new Error(`${type} webhook responded with status ${response.status}`);
  }

  const result = await parseWebhookResponse(response, `${type} webhook`);
  const rows = Array.isArray(result)
    ? result
    : Array.isArray(result.data)
    ? result.data
    : null;
  if (!rows) {
    throw new Error(`${type} webhook returned an unknown response`);
  }
  return rows;
}

async function writeRows(type, data) {
  const response = await fetch(process.env.QUORA_SHEET_WEBHOOK, {
    method: 'POST',
    redirect: 'follow',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ type, data }),
  });
  if (!response.ok) {
    throw new Error(`Sheet webhook HTTP error! status: ${response.status}`);
  }
  await parseWebhookResponse(response, 'Sheet webhook');
}

/** Reads keywords from the existing "Input" tab. */
async function fetchKeywords() {
  const rows = await readRows('Input');
  return rows
    .filter((row) => row && row.keyword)
    .map((row) => ({
      rowNumber: row.rowNumber,
      keyword: String(row.keyword).trim(),
    }));
}

/** Reads already-known question URLs from the "Log" tab for deduplication. */
async function fetchExistingUrls() {
  const rows = await readRows('Log');
  return rows.map((row) => String(row).trim()).filter(Boolean);
}

/**
 * Writes one keyword's topic and url rows to the "Log" tab through the
 * unchanged Apps Script. "Log" becomes the dedupe source for the next run.
 * No rowNumber is sent, so QuoraRun is never marked Done.
 */
async function postCrawlResults(rows) {
  const logRows = rows.map((row) => ({
    keyword: row.keyword,
    topic: row.topic,
    url: row.url,
    status: row.status || 'Pending',
  }));
  if (logRows.length > 0) {
    await writeRows('Log', logRows);
  }

  logger.info({ logRows: logRows.length }, 'Posted crawl results');
  return { loggedRows: logRows.length };
}

module.exports = {
  fetchExistingUrls,
  fetchKeywords,
  postCrawlResults,
};
