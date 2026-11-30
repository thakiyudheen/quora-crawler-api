const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const loggerFactory = require('./logger');
const {
  CLOUDFLARE_WAIT_MS,
  MAX_QUESTIONS,
  QUORA_HOME_URL,
  SCROLL_COUNT,
  SCROLL_DELAY_MS,
  SEARCH_URL,
  SERVICE_NAME,
} = require('./constants');
const {
  fetchExistingUrls,
  fetchKeywords,
  postCrawlResults,
} = require('./sheet');
const { isDryRun, isHeadless, requestJitter, sleep } = require('./utils');

const logger = loggerFactory(SERVICE_NAME);

// Resident memory of this process, used to spot OOM kills on small hosts.
const memoryMb = () => Math.round(process.memoryUsage().rss / 1024 / 1024);

puppeteer.use(StealthPlugin());

const EMAIL_SELECTOR =
  'input[type="email"], input[name="email"], input[placeholder*="email" i]';
const PASSWORD_SELECTOR = 'input[type="password"]';
const LOGIN_TIMEOUT_MS = 15 * 60 * 1000;
// Headless crawls use a fixed viewport because the Quora search layout depends on it
const DEFAULT_VIEWPORT = { width: 1920, height: 1080 };
const SESSION_FILE_PATH =
  process.env.QUORA_SESSION_PATH ||
  path.join(__dirname, '.session', 'quora_cookies.json');

// Thrown when Quora sends the browser to its login page, so the saved session expired
class QuoraAuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QuoraAuthError';
  }
}

// ==========================================
// Session and authentication
// ==========================================

/**
 * Sets the cookies saved in SESSION_FILE_PATH. Returns true when restored.
 */
async function restoreSession(page) {
  if (!fs.existsSync(SESSION_FILE_PATH)) {
    return false;
  }

  try {
    const cookies = JSON.parse(fs.readFileSync(SESSION_FILE_PATH, 'utf8'));
    if (!Array.isArray(cookies) || cookies.length === 0) {
      return false;
    }
    await page.setCookie(...cookies);
    logger.info(
      { count: cookies.length, source: SESSION_FILE_PATH },
      'Restored Quora session cookies'
    );
    return true;
  } catch (err) {
    logger.warn(
      { err: err.message, path: SESSION_FILE_PATH },
      'Could not read Quora session file'
    );
    return false;
  }
}

async function saveSession(page) {
  try {
    const cookies = await page.cookies();
    if (cookies.length === 0) return;
    fs.mkdirSync(path.dirname(SESSION_FILE_PATH), { recursive: true });
    fs.writeFileSync(
      SESSION_FILE_PATH,
      JSON.stringify(cookies, null, 2),
      'utf8'
    );
    logger.info({ count: cookies.length }, 'Saved Quora session cookies');
  } catch (err) {
    logger.warn({ err: err.message }, 'Could not save Quora session cookies');
  }
}

// Quora keeps its login form in a modal on the home page, so visibility matters
async function isLoginPage(page) {
  const title = await page.title().catch(() => '');
  if (title.includes('Just a moment')) {
    return true;
  }

  return page
    .evaluate(
      (emailSelector, passwordSelector) => {
        const selectors = `${emailSelector}, ${passwordSelector}`;
        return Array.from(document.querySelectorAll(selectors)).some(
          (element) => {
            const style = window.getComputedStyle(element);
            const rect = element.getBoundingClientRect();
            return (
              style.display !== 'none' &&
              style.visibility !== 'hidden' &&
              rect.width > 0 &&
              rect.height > 0
            );
          }
        );
      },
      EMAIL_SELECTOR,
      PASSWORD_SELECTOR
    )
    .catch(() => false);
}

async function typeInto(page, selector, value, timeout) {
  await page.waitForSelector(selector, { timeout });
  await page.click(selector, { clickCount: 3 });
  await page.type(selector, value, { delay: 40 });
}

async function clickSubmit(page) {
  const submit = await page.$('button[type="submit"], input[type="submit"]');
  if (submit) {
    await Promise.all([
      page
        .waitForNavigation({ waitUntil: 'networkidle2', timeout: 30000 })
        .catch(() => {}),
      submit.click(),
    ]);
    return true;
  }

  const clicked = await page.evaluate(() => {
    const candidate = Array.from(
      document.querySelectorAll(
        'button, a[role="button"], input[type="button"]'
      )
    ).find((element) =>
      /continue|log\s*in|sign\s*in|submit/i.test(
        (element.textContent || element.value || '').trim()
      )
    );
    if (!candidate) {
      return false;
    }
    candidate.click();
    return true;
  });

  if (clicked) {
    await sleep(2000);
  }
  return clicked;
}

/**
 * Fills and submits the Quora login form using QUORA_EMAIL and QUORA_PASSWORD.
 */
async function autoFillLogin(page) {
  const email = process.env.QUORA_EMAIL;
  const password = process.env.QUORA_PASSWORD;
  if (!email || !password) {
    logger.warn(
      'QUORA_EMAIL or QUORA_PASSWORD is not set, cannot auto-fill the Quora login'
    );
    return;
  }

  try {
    // Open the login modal only when the email field is not already visible
    if (!(await page.$(EMAIL_SELECTOR))) {
      await page.evaluate(() => {
        const candidate = Array.from(
          document.querySelectorAll('a, button')
        ).find((element) =>
          /log\s*in|sign\s*in/i.test(element.textContent || '')
        );
        if (candidate) {
          candidate.click();
        }
      });
      await page
        .waitForSelector(EMAIL_SELECTOR, { timeout: 15000 })
        .catch(() => {});
    }
    await typeInto(page, EMAIL_SELECTOR, email, 15000);
    if (!(await clickSubmit(page))) {
      await page.keyboard.press('Enter');
    }

    await page.waitForSelector(PASSWORD_SELECTOR, { timeout: 30000 });
    await typeInto(page, PASSWORD_SELECTOR, password, 15000);
    if (!(await clickSubmit(page))) {
      await page.keyboard.press('Enter');
    }
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Could not auto-fill the Quora login form'
    );
  }
}

async function ensureAuthenticated(page) {
  try {
    await page.goto(QUORA_HOME_URL, {
      waitUntil: 'networkidle2',
      timeout: 30000,
    });
  } catch (err) {
    logger.warn(
      { err: err.message },
      'Initial Quora navigation failed, checking login state anyway'
    );
  }

  if (!(await isLoginPage(page))) {
    logger.info('Quora session is active');
    await saveSession(page);
    return;
  }

  logger.info('Quora login page detected, signing in');
  await autoFillLogin(page);

  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let nextReportAt = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (!(await isLoginPage(page))) {
      logger.info('Signed in to Quora');
      await saveSession(page);
      return;
    }
    if (Date.now() >= nextReportAt) {
      logger.info(
        {
          url: page.url(),
          title: await page.title().catch(() => ''),
          memoryMb: memoryMb(),
        },
        'Still waiting for Quora sign-in'
      );
      nextReportAt = Date.now() + 30000;
    }
    await sleep(2000);
  }

  logger.error(
    { url: page.url(), title: await page.title().catch(() => '') },
    'Quora sign-in timed out'
  );
  throw new QuoraAuthError(
    `Quora login unsuccessful, still on ${page.url()}. Check QUORA_EMAIL and QUORA_PASSWORD`
  );
}

/**
 * Opens a browser, restores the session and signs in. Call closeQuoraSession when done.
 */
async function openQuoraSession({ headless = false } = {}) {
  const executablePath = await puppeteer.executablePath();
  logger.info(
    { headless, executablePath, memoryMb: memoryMb() },
    'Launching Puppeteer for Quora'
  );
  // A visible browser uses the real window size like a normal Chrome window.
  // Forcing a 1920x1080 viewport on it is what clipped and zoomed the page.
  let browser;
  try {
    browser = await puppeteer.launch({
      headless,
      defaultViewport: headless ? DEFAULT_VIEWPORT : null,
      timeout: 60000,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        ...(headless ? [] : ['--start-maximized']),
      ],
    });
  } catch (err) {
    logger.error(
      { err: err.message, executablePath, memoryMb: memoryMb() },
      'Puppeteer failed to launch Chrome'
    );
    throw err;
  }
  logger.info({ memoryMb: memoryMb() }, 'Chrome launched');

  try {
    const page = await browser.newPage();
    await restoreSession(page);
    await ensureAuthenticated(page);
    return { browser, page };
  } catch (err) {
    await browser.close();
    throw err;
  }
}

async function closeQuoraSession({ browser }) {
  await browser.close();
}

// ==========================================
// Crawling
// ==========================================

/**
 * Searches Quora for one keyword and returns up to MAX_QUESTIONS unique links.
 */
async function searchQuoraForQuestions(page, keyword) {
  logger.info({ keyword }, 'Searching Quora');

  await page.goto(QUORA_HOME_URL, {
    waitUntil: 'networkidle2',
    timeout: 60000,
  });
  if (await isLoginPage(page)) {
    await ensureAuthenticated(page);
  }
  await sleep(2000);

  const searchUrl = `${SEARCH_URL}${encodeURIComponent(keyword)}`;
  await page.goto(searchUrl, { waitUntil: 'networkidle2', timeout: 60000 });
  await sleep(CLOUDFLARE_WAIT_MS);

  for (let i = 0; i < SCROLL_COUNT; i++) {
    const progress = await page.evaluate(() => {
      window.scrollBy(0, document.body.scrollHeight);
      return {
        pageHeight: document.body.scrollHeight,
        links: document.querySelectorAll('a[href^="https://www.quora.com/"]')
          .length,
      };
    });
    logger.info(
      {
        keyword,
        scroll: i + 1,
        of: SCROLL_COUNT,
        pageHeight: progress.pageHeight,
        linksOnPage: progress.links,
      },
      'Scrolled Quora search results'
    );
    await sleep(SCROLL_DELAY_MS);
  }

  const html = await page.evaluate(() => document.documentElement.outerHTML);
  const $ = cheerio.load(html);
  const questions = [];
  const seenUrls = new Set();

  $('a').each((index, element) => {
    const href = $(element).attr('href');
    const text = $(element).text().trim();

    if (
      !href ||
      !href.startsWith('https://www.quora.com/') ||
      text.length <= 10 ||
      href.includes('/profile/') ||
      href.includes('/search?') ||
      href.includes('/topic/') ||
      // Answer pages (incl. the "Updated 11y" date links) and the notifications page
      href.includes('/answer/') ||
      href.includes('/notifications')
    ) {
      return;
    }

    if (!seenUrls.has(href)) {
      seenUrls.add(href);
      questions.push({ topic: text, url: href });
    }
  });

  return questions.slice(0, MAX_QUESTIONS);
}

/**
 * Searches one keyword and returns every question that is not already in Log,
 * as topic and url only. No question pages are opened.
 */
async function fetchKeywordResults(session, keywordRow, existingUrls) {
  const { rowNumber, keyword } = keywordRow;
  const errors = [];
  logger.info({ rowNumber, keyword }, 'Crawling keyword');

  try {
    const found = await searchQuoraForQuestions(session.page, keyword);
    const fresh = found.filter((question) => !existingUrls.has(question.url));
    logger.info(
      {
        rowNumber,
        keyword,
        found: found.length,
        alreadyInLog: found.length - fresh.length,
        newQuestions: fresh.length,
      },
      'Keyword search summary'
    );

    if (fresh.length === 0) {
      logger.warn(
        { rowNumber, keyword, found: found.length },
        'No new questions for keyword'
      );
      return {
        rowNumber,
        keyword,
        status: 'No new questions',
        found: found.length,
        errors,
        records: [],
      };
    }

    const records = fresh.map((question) => {
      existingUrls.add(question.url);
      return {
        rowNumber,
        keyword,
        topic: question.topic,
        url: question.url,
        status: 'Pending',
      };
    });

    return { rowNumber, keyword, found: found.length, errors, records };
  } catch (err) {
    logger.error({ rowNumber, keyword, err: err.message }, 'Keyword failed');
    if (err instanceof QuoraAuthError) {
      throw err;
    }
    return {
      rowNumber,
      keyword,
      status: 'Failed',
      found: 0,
      errors: [...errors, err.message],
      records: [],
    };
  }
}

/**
 * Crawls all keywords from the Input tab and writes the raw text back to the
 * existing Google Sheet.
 */
async function run(res) {
  const dryRun = isDryRun();
  const keywords = await fetchKeywords();
  logger.info({ totalKeywords: keywords.length }, 'Fetched Quora keywords');

  if (keywords.length === 0) {
    logger.info('No keywords in "Input"');
    return res.status(200).send({
      success: true,
      message: 'Ok',
      totalKeywords: 0,
      failedCount: 0,
      failedRowNumbers: [],
      results: [],
      dryRun,
    });
  }

  const existingUrls = new Set(await fetchExistingUrls());
  logger.info(
    { keywords: keywords.length, knownUrls: existingUrls.size },
    'Starting Quora crawl'
  );

  let session;
  try {
    session = await openQuoraSession({ headless: isHeadless() });
    const results = [];

    for (const keywordRow of keywords) {
      let result;
      try {
        const fetched = await fetchKeywordResults(
          session,
          keywordRow,
          existingUrls
        );
        const base = {
          rowNumber: fetched.rowNumber,
          keyword: fetched.keyword,
          found: fetched.found,
          rows: fetched.records.length,
          errors: fetched.errors,
        };

        if (fetched.records.length === 0) {
          result = { ...base, status: fetched.status || 'No new questions' };
        } else if (dryRun) {
          logger.info(
            { rowNumber: fetched.rowNumber, rows: fetched.records.length },
            'Dry run enabled, rows not sent'
          );
          result = { ...base, status: 'Dry run' };
        } else {
          try {
            const posted = await postCrawlResults(fetched.records);
            result = { ...base, status: 'Posted', posted };
          } catch (err) {
            logger.error(
              { rowNumber: fetched.rowNumber, err: err.message },
              'Post failed for keyword'
            );
            result = { ...base, status: 'Post failed', error: err.message };
          }
        }
      } catch (err) {
        if (err instanceof QuoraAuthError) {
          throw err;
        }
        result = {
          rowNumber: keywordRow.rowNumber,
          keyword: keywordRow.keyword,
          status: 'Failed',
          found: 0,
          rows: 0,
          error: err.message,
        };
      }

      logger.info(
        {
          rowNumber: result.rowNumber,
          keyword: result.keyword,
          status: result.status,
          rows: result.rows,
        },
        'Keyword result'
      );
      results.push(result);
      await sleep(requestJitter());
    }

    const failedResults = results.filter((result) =>
      ['Post failed', 'Failed'].includes(result.status)
    );
    const failedRowNumbers = failedResults.map((result) => result.rowNumber);
    const success = failedResults.length === 0;
    const summary = {
      success,
      totalKeywords: keywords.length,
      failedCount: failedResults.length,
      failedRowNumbers,
      dryRun,
    };
    if (success) {
      logger.info(summary, 'Quora crawl completed successfully');
    } else {
      logger.error(summary, 'Quora crawl finished with failures');
    }

    return res.status(200).send({ ...summary, message: 'Ok', results });
  } finally {
    if (session) {
      await closeQuoraSession(session);
    }
  }
}

module.exports = {
  closeQuoraSession,
  fetchKeywordResults,
  openQuoraSession,
  run,
};
