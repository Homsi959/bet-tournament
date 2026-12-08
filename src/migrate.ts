import { Pool } from 'pg';
import { loadDatabaseUrl } from './config';
import { migrate } from './infrastructure/migration';

async function main() {
  const pool = new Pool({ connectionString: loadDatabaseUrl(), connectionTimeoutMillis: 5_000 });
  try {
    await migrate(pool);
    console.log('The database is ready.');
  } finally {
    await pool.end();
  }
}

void main().catch((error: unknown) => {
  console.error('Could not set up the database.', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
