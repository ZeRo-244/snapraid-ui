import type { RestoreFile, SyncApproval, SyncApprovalKind } from '@shared/types'
import { skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { getSyncApprovals, setSyncApprovals } from '../../lib/api/snapraid'
import { queryKeys } from './keys'

/**
 * Files approved on the Changes page for the next sync of the array
 */
export const useSyncApprovals = (configPath: string | undefined) =>
  useQuery<SyncApproval[]>({
    queryKey: queryKeys.syncApprovals(configPath ?? ''),
    queryFn: configPath ? () => getSyncApprovals(configPath) : skipToken,
  })

export const useSetSyncApprovals = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      configPath,
      kind,
      files,
      approve,
    }: {
      configPath: string
      kind: SyncApprovalKind
      files: RestoreFile[]
      approve: boolean
    }) => setSyncApprovals(configPath, kind, files, approve),
    onSuccess: (approvals, { configPath }) =>
      queryClient.setQueryData(queryKeys.syncApprovals(configPath), approvals),
  })
}
