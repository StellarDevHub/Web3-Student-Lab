require('dotenv/config');

const { closeAllConnections } = require('./src/utils/shutdown');

afterAll(async () => {
  await closeAllConnections();
});
