const loggerFactory = require('@jobbatical/jb-logger');
const { SERVICE_NAME } = require('./constants');
const { run } = require('./quora');

const logger = loggerFactory(SERVICE_NAME);

async function main(req, res) {
  try {
    return await run(res);
  } catch (err) {
    logger.error({ err: err.message }, 'Quora crawl failed');
    return res.status(500).send({ success: false });
  }
}

module.exports = { main };
