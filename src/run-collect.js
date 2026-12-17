import { createDatabase } from './db.js';
import { collectJobs } from './collector.js';

const dbApi = createDatabase();

try {
  const summary = await collectJobs(dbApi);
  console.log('Collection complete:', JSON.stringify(summary, null, 2));
} finally {
  dbApi.close();
}
