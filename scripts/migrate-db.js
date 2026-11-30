const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { createPg, loadConfig } = require('../core/libs/dist');

async function migrate() {
  const pg = createPg(loadConfig({ SERVICE_NAME: 'db-migration' }));
  try {
    const sql = readFileSync(join(__dirname, '../deploy/postgres/002-reliable-writes.sql'), 'utf8');
    await pg.query(sql);
  } finally {
    await pg.close();
  }
}

migrate().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
