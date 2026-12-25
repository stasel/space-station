/**
 * `files.*`: the Files page of a volume. Its files are listed and read through the volume's helper container
 * (docker/volume-files.ts); changes go through engine/file-saves.ts, which audits them and keeps the history
 * (core/file-history.ts). A save writes the file: restarting the services that read it is the user's to do.
 *
 * A file's content never reaches a log or the audit log: only its path and sizes do. Reads are not audited.
 */
import {
  decodeFileText,
  encodeFileText,
  FILE_EDIT_MAX,
  type FileText,
  type FileVersion,
  fileInVolumeSchema,
  filePathSchema,
  slugSchema,
} from '@space-station/shared'
import { z } from 'zod'
import { listVersions, versionContent } from '#/core/file-history.ts'
import { fileSyntaxProblem, type SyntaxKind, type SyntaxProblem, syntaxKindOf } from '#/core/file-syntax.ts'
import { StorageError } from '#/core/volume-storage.ts'
import { type FileStat, VolumeFileError } from '#/docker/volume-files.ts'
import { fail, protectedProcedure, router } from '../init.ts'

/**
 * A refusal as the page gets it. NOT_FOUND: nothing is at the path (any more), so the page drops it from its tree.
 * CONFLICT: the file is not what the editor opened, so the page shows what changed. PRECONDITION_FAILED: not now (the
 * volume cannot be opened). The rest is the user's to read.
 */
function refuse(err: unknown): never {
  if (err instanceof VolumeFileError)
    fail(
      err.message,
      err.code === 'not-found'
        ? 'NOT_FOUND'
        : err.code === 'changed'
          ? 'CONFLICT'
          : err.code === 'unavailable'
            ? 'PRECONDITION_FAILED'
            : 'BAD_REQUEST',
    )
  // the volume's name is no volume name, or its folder is a link or a file
  if (err instanceof StorageError) fail(err.message)
  throw err
}

/** Why the editor does not open what is at a path. */
export type NotEditable =
  /** A folder: the tree opens it. */
  | 'folder'
  /** A socket, a pipe, a device. */
  | 'other'
  /** A file larger than FILE_EDIT_MAX. */
  | 'too-large'
  /** A file with bytes that are no text. */
  | 'binary'

/** What `files.read` gives: the file as the editor holds it, or why it holds none. */
export interface FileOpened {
  /** The file's path: the one asked for, or where a link there leads. */
  path: string
  stat: FileStat
  /** Null when the editor does not open it (`why`). */
  text: FileText | null
  /** Of the file's bytes, which a save names as what it replaces; null without text. */
  sha256: string | null
  why: NotEditable | null
  /** The syntax the editor checks its text for, told by the name. */
  syntax: SyntaxKind | null
  /** How many versions its history holds. */
  versions: number
}

const volume = slugSchema
const inVolume = z.object({ volume, path: fileInVolumeSchema })

export const filesRouter = router({
  /** The services that use the volume, with their status and where they mount it. */
  services: protectedProcedure
    .input(z.object({ volume }))
    .query(({ ctx, input }) => ctx.app.fileSaves.services(input.volume).catch(refuse)),

  /** The entries of a folder; the empty path is the volume's own. */
  list: protectedProcedure
    .input(z.object({ volume, path: filePathSchema }))
    .query(({ ctx, input }) => ctx.app.files.list(input.volume, input.path).catch(refuse)),

  /** A file as the editor opens it. */
  read: protectedProcedure.input(inVolume).query(async ({ ctx, input }): Promise<FileOpened> => {
    const { app } = ctx
    const r = await app.files.read(input.volume, input.path).catch(refuse)
    const text = r.bytes ? decodeFileText(r.bytes) : null
    const why: NotEditable | null =
      r.stat.kind === 'folder'
        ? 'folder'
        : r.stat.kind !== 'file'
          ? 'other'
          : r.bytes === null
            ? 'too-large'
            : text === null
              ? 'binary'
              : null
    return {
      path: r.path,
      stat: r.stat,
      text,
      sha256: text ? r.sha256 : null,
      why,
      syntax: text ? syntaxKindOf(r.path) : null,
      versions: text ? listVersions(app, input.volume, r.path).length : 0,
    }
  }),

  /**
   * What a parser of the file's kind would trip over in the editor's text; null when it reads, or when the kind is not
   * checked. A mutation only so that the text travels in the request's body, not its address.
   */
  check: protectedProcedure
    .input(z.object({ path: fileInVolumeSchema, text: z.string().max(FILE_EDIT_MAX) }))
    .mutation(({ input }): SyntaxProblem | null => fileSyntaxProblem(input.path, input.text)),

  /**
   * Saves a text file in place of the content the editor opened (`expect`, its SHA-256). CONFLICT when the file holds
   * something else by now.
   */
  save: protectedProcedure
    .input(
      inVolume.extend({
        text: z.string().max(FILE_EDIT_MAX),
        bom: z.boolean().default(false),
        expect: z.string().regex(/^[0-9a-f]{64}$/, 'Not a SHA-256'),
      }),
    )
    .mutation(({ ctx, input }) =>
      ctx.app.fileSaves
        .save({
          volume: input.volume,
          path: input.path,
          bytes: Buffer.from(encodeFileText({ text: input.text, bom: input.bom })),
          expect: input.expect,
          actor: ctx.user.username,
          ip: ctx.ip,
        })
        .catch(refuse),
    ),

  /** Makes an empty file. */
  createFile: protectedProcedure.input(inVolume).mutation(async ({ ctx, input }) => {
    await ctx.app.fileSaves.createFile({ ...input, actor: ctx.user.username, ip: ctx.ip }).catch(refuse)
  }),

  createFolder: protectedProcedure.input(inVolume).mutation(async ({ ctx, input }) => {
    await ctx.app.fileSaves.createFolder({ ...input, actor: ctx.user.username, ip: ctx.ip }).catch(refuse)
  }),

  /** Renames or moves a file or folder inside the volume; never onto something that is there. */
  rename: protectedProcedure
    .input(z.object({ volume, from: fileInVolumeSchema, to: fileInVolumeSchema }))
    .mutation(async ({ ctx, input }) => {
      if (input.from === input.to) fail('That is its name already')
      if (input.to.startsWith(`${input.from}/`)) fail('A folder cannot be moved into itself')
      await ctx.app.fileSaves.rename({ ...input, actor: ctx.user.username, ip: ctx.ip }).catch(refuse)
    }),

  /** How many files and folders a folder holds, for the question a delete asks; 0 for a file. */
  count: protectedProcedure
    .input(inVolume)
    .query(({ ctx, input }) => ctx.app.files.count(input.volume, input.path).catch(refuse)),

  /** Deletes a file, a link (never what it leads to) or a folder with everything in it. */
  remove: protectedProcedure.input(inVolume).mutation(async ({ ctx, input }) => {
    await ctx.app.fileSaves.remove({ ...input, actor: ctx.user.username, ip: ctx.ip }).catch(refuse)
  }),

  /** The versions of a file its history holds, newest first. */
  history: protectedProcedure
    .input(inVolume)
    .query(({ ctx, input }): FileVersion[] => listVersions(ctx.app, input.volume, input.path)),

  /** One version with its text. */
  version: protectedProcedure
    .input(inVolume.extend({ id: z.number().int().positive() }))
    .query(({ ctx, input }): { version: FileVersion; text: FileText } => {
      const found = versionContent(ctx.app, input.volume, input.path, input.id)
      const text = found ? decodeFileText(found.bytes) : null
      if (!found || !text) return fail('This version is not in the history any more', 'NOT_FOUND')
      return { version: found.version, text }
    }),
})
