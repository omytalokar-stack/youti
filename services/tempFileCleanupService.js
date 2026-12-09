import { readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLEANUP_DIRECTORIES = ['temp', 'renders'];
const MAX_FILE_AGE_MS = 30 * 60 * 1000;

async function removeExpiredFiles(directory, cutoff) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }

  let deletedCount = 0;
  for (const entry of entries) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      deletedCount += await removeExpiredFiles(entryPath, cutoff);
    } else if (entry.isFile()) {
      const fileStats = await stat(entryPath);
      if (fileStats.mtimeMs < cutoff) {
        await rm(entryPath, { force: true });
        deletedCount += 1;
      }
    }
  }
  return deletedCount;
}

export async function purgeExpiredTempFiles(now = Date.now(), projectRoot = PROJECT_ROOT) {
  const cutoff = now - MAX_FILE_AGE_MS;
  const deletedByDirectory = {};
  for (const directoryName of CLEANUP_DIRECTORIES) {
    const directory = path.join(projectRoot, directoryName);
    deletedByDirectory[directoryName] = await removeExpiredFiles(directory, cutoff);
  }
  const deletedCount = Object.values(deletedByDirectory).reduce((total, count) => total + count, 0);
  if (deletedCount) {
    console.info(`[cleanup] Removed ${deletedCount} temporary files older than 30 minutes.`);
  }
  return deletedByDirectory;
}
