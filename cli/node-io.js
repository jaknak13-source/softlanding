import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** @param {unknown} error */
const isMissing = error =>
  error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')

/** The file a link leads to, so that writing keeps a linked config linked. @param {string} path */
export const resolved = async path => {
  try {
    return await realpath(path)
  } catch (error) {
    if (isMissing(error)) return path
    throw error
  }
}

export const root = () => process.env.SOFTLANDING_HOME ?? join(homedir(), '.softlanding')

/** @type {import('../core/store.js').Io} */
export const nodeIo = {
  read: async path => {
    try {
      return await readFile(path, 'utf8')
    } catch (error) {
      if (isMissing(error)) return null
      throw error
    }
  },
  write: async (path, text) => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.${randomUUID()}.tmp`
    await writeFile(temporary, text, { mode: 0o600 })
    await rename(temporary, path)
  },
  list: async folder => {
    try {
      return await readdir(folder)
    } catch (error) {
      if (isMissing(error)) return []
      throw error
    }
  },
  remove: path => rm(path, { force: true }),
  now: async () => Date.now(),
}
