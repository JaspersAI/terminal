import { useState, type ReactElement } from 'react'
import { updateRequiredBanner } from '../../../shared/app/updates'
import { errorMessage } from '../../lib/errors'
import { openSettings } from '../../lib/settings-nav'
import { dispatch, useAppState } from '../../lib/state'

/**
 * Calm, non-modal banner below the top command bar when an MCP connection stopped on a retired or
 * unsupported endpoint. Upgrades automatically from "Check for updates" to "Restart to update" as
 * soon as a newer Terminal build finishes staging.
 */
export function UpdateBanner(): ReactElement | null {
  const connections = useAppState((s) => s.connections)
  const plugins = useAppState((s) => s.plugins)
  const updates = useAppState((s) => s.updates)
  const [dismissedKey, setDismissedKey] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  const banner = updateRequiredBanner({ connections, plugins, updates })
  if (!banner || dismissedKey === banner.key) return null

  const runAppAction = (): void => {
    setFailed(null)
    const action =
      banner.appAction === 'restart' ? ({ type: 'updates.install' } as const) : ({ type: 'updates.check' } as const)
    dispatch(action).catch((err: unknown) => setFailed(errorMessage(err)))
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-update-banner=""
      className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/40 px-4 py-1 text-xs"
    >
      <div className="flex min-w-0 items-center gap-2">
        <span aria-hidden className="h-2 w-2 shrink-0 bg-warning" />
        <span className="text-foreground">{banner.message}</span>
        {failed && <span className="text-destructive">{failed}</span>}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {banner.appAction && banner.appActionLabel && (
          <button
            type="button"
            data-update-banner-action={banner.appAction}
            onClick={runAppAction}
            className={
              banner.appAction === 'restart'
                ? 'h-5 shrink-0 border border-primary bg-primary px-2 text-xs text-primary-foreground'
                : 'h-5 shrink-0 border border-border bg-background px-2 text-xs text-foreground hover:bg-muted'
            }
          >
            {banner.appActionLabel}
          </button>
        )}
        {banner.showPluginsAction && (
          <button
            type="button"
            data-update-banner-plugins=""
            onClick={() => openSettings('plugins')}
            className="h-5 shrink-0 border border-border bg-background px-2 text-xs text-foreground hover:bg-muted"
          >
            Open Plugins
          </button>
        )}
        <button
          type="button"
          data-update-banner-dismiss=""
          onClick={() => setDismissedKey(banner.key)}
          className="h-5 shrink-0 px-1.5 text-xs text-muted-foreground hover:text-foreground"
        >
          Dismiss
        </button>
      </div>
    </div>
  )
}
