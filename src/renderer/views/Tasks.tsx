import { useMemo, type ReactElement } from 'react'
import { isPending } from '../../shared/tasks/tasks'
import { usePublish, type PanelRef } from '@jaspers-ai/sdk'
import { TaskList } from '../components/settings/TasksPane'
import { useAppState } from '../lib/state'

/** Every scheduled task across all tabs, consistent with the top-bar Tasks dialog and Settings > Tasks. */
export function Tasks({ panel }: { panel: PanelRef }): ReactElement {
  const tasks = useAppState((s) => s.tasks)
  const workspaces = useAppState((s) => s.workspaces)
  const tabs = useMemo(
    () => (workspaces.length > 1 ? new Map(workspaces.map((w) => [w.id, w.name])) : undefined),
    [workspaces],
  )
  usePublish(panel, { pending: tasks.filter(isPending).length, total: tasks.length })
  return (
    <div className="h-full w-full">
      <TaskList tasks={tasks} tabs={tabs} />
    </div>
  )
}
