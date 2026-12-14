import { writeSnapshot } from './release-model-catalog.mjs';
if (process.argv.length < 4 || process.argv.length > 5) { console.error('Usage: node generate-release-models.mjs <catalog.json> <new-snapshot.json> [public-confirmations.json]'); process.exitCode=2; }
else try { writeSnapshot(process.argv[2],process.argv[3],process.argv[4]); } catch(e) { console.error(`Snapshot generation failed: ${e.message}`); process.exitCode=1; }
