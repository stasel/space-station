import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ownerOnly } from './sqlite.ts'

/** Another Space station uses this data folder: this one must not start. */
export class DataFolderInUseError extends Error {
  override name = 'DataFolderInUseError'

  constructor(dataDir: string) {
    super(
      `Another Space station is running on the data folder ${dataDir}. Stop it first, or give this one a data folder of its own (SPACE_STATION_HOST_DATA_DIR in the .env of a Docker install, else SPACE_STATION_DATA_DIR).`,
    )
  }
}

/** How long a start waits for the lock: a Space station that is just exiting still holds it for a moment. */
const LOCK_WAIT_MS = 2_000
const SQLITE_BUSY = 5

export interface DataFolderLock {
  release(): void
}

/**
 * Takes the data folder for this process until release(), or throws DataFolderInUseError while another one has it. A
 * second Space station on the same database would take the first one's running deployments for ones a restart cut
 * short, and stop their containers.
 *
 * The lock is SQLite's exclusive lock on `space-station.lock`, an empty database that nothing is ever written to: the
 * system drops it with the process however that ends, so no stale lock can keep Space station from starting. The
 * journal stays in memory, or a crash would leave a journal file behind.
 */
export function lockDataFolder(dataDir: string): DataFolderLock {
  const file = join(dataDir, 'space-station.lock')
  ownerOnly(file)
  const lock = new DatabaseSync(file, { timeout: LOCK_WAIT_MS })
  try {
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE')
  } catch (err) {
    lock.close()
    if ((err as { errcode?: number }).errcode === SQLITE_BUSY) throw new DataFolderInUseError(dataDir)
    throw err
  }
  return {
    release() {
      if (lock.isOpen) lock.close()
    },
  }
}
