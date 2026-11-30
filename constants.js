const SERVICE_NAME = 'http-quora-questions-crawler';

const QUORA_HOME_URL = 'https://www.quora.com/';
const SEARCH_URL = 'https://www.quora.com/search?q=';

const MAX_QUESTIONS = 100;
const CLOUDFLARE_WAIT_MS = 10000;
const SCROLL_COUNT = 15;
const SCROLL_DELAY_MS = 1500;

module.exports = {
  CLOUDFLARE_WAIT_MS,
  MAX_QUESTIONS,
  QUORA_HOME_URL,
  SCROLL_COUNT,
  SCROLL_DELAY_MS,
  SEARCH_URL,
  SERVICE_NAME,
};
