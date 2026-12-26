import { Button } from '@/components/ui/button'
import { isMissingChunk } from '@/lib/code-chunks'
import { errorMessage } from '@/lib/trpc'

/**
 * In place of a part whose code is a chunk of its own (`lazyPart`) and could not be loaded, for the error boundary around
 * it; `what` begins the sentence ("This tab"). Only a reload helps (lib/code-chunks.ts), and it is the user's to press:
 * it throws unstaged edits away.
 */
export function ChunkError({ what, error }: { what: string; error: unknown }) {
  return (
    <div className="flex flex-col items-start gap-2 text-sm">
      <p className="font-medium">{what} could not be loaded</p>
      <p className="whitespace-pre-line text-muted-foreground">
        {isMissingChunk(error)
          ? 'Space station may have been updated since this page was opened'
          : errorMessage(error)}
      </p>
      <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
        Reload the page
      </Button>
    </div>
  )
}
