// Runs `prisma migrate deploy`, first clearing a known failed attempt so a deploy can recover by itself.
// 20261220000000_plan_feature_text failed on fresh databases before 20261219500000_schema_catchup
// existed; marking it rolled back lets it run again, now that the table it needs is created first.
const { spawnSync } = require('node:child_process');

const RECOVERABLE = ['20261220000000_plan_feature_text'];
const run = (args) => spawnSync('npx', ['prisma', ...args], { stdio: 'inherit', shell: true }).status;

for (const name of RECOVERABLE) {
  // Fails harmlessly when the migration is not in a failed state (never run, or already applied).
  spawnSync('npx', ['prisma', 'migrate', 'resolve', '--rolled-back', name], { stdio: 'ignore', shell: true });
}
process.exit(run(['migrate', 'deploy']) ?? 1);
