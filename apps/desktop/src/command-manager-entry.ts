/** Node-mode worker for an elevated macOS command mutation; prints one JSON response and exits successfully. */
/* v8 ignore file -- the spawned worker entry test exercises this self-executing glue. */
import { runCommandWorker } from './command-worker.ts'

await runCommandWorker(process.argv.slice(2), process.platform, (text) => { process.stdout.write(text) })
