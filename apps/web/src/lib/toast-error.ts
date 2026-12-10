import { toast } from 'sonner'
import { messageToast } from '@/lib/toast-lines'
import { errorMessage } from '@/lib/trpc'

/**
 * A failed request as an error toast. The server lists several problems one per line (a refused apply or rollback,
 * the issues of a refused input): they show as a list under the first, not run together (see messageToast).
 */
export function toastError(e: unknown): void {
  const { title, description } = messageToast(errorMessage(e))
  toast.error(title, { description })
}
