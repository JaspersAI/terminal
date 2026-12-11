import { query } from '../../data/store'
import { shellRoot } from '../../home'
import { ownTile } from '../../loops/loops'
import { getState, toPublic } from '../../state'
import { exchanges } from '../utils/thread'
import { createExportTool } from './export-tool'
import { syncBrowserPanel, syncResearchPanelText } from './state'
import type { Tool, ToolContext } from './types'

const exportFileTool: Tool = createExportTool({
  shellDir: shellRoot,
  getPublicState: () => toPublic(getState()),
  getClosedPanels: (workspaceId, loopId) =>
    (getState().loops[workspaceId]?.closed ?? []).find((entry) => entry.loop.id === loopId)?.panels ?? [],
  assertOwnTile: ownTile,
  syncPanel: async (workspaceId, panel, signal) => {
    await syncResearchPanelText(workspaceId, panel, signal)
    await syncBrowserPanel(workspaceId, panel, signal)
  },
  readExchanges: (chat, limit) => exchanges(chat, limit),
  runQuery: (request) => query(request),
})

/**
 * Local file-assembly tool (`export_file`) strictly confined to `~/Jaspers/shell`.
 * Omitted for remote teammate runs in shared rooms (`fromTeammate`), which must never write files
 * on the room owner's machine.
 */
export function exportTools(context?: ToolContext): Tool[] {
  if (context?.fromTeammate) return []
  return [exportFileTool]
}
