export interface UpdatedPackagesResult {
  changed: boolean
  previousUrl: string | null
  payload: Record<string, unknown>
}

export function validateStoreProductId(productId: string): string
export function validateInstallerUrl(rawUrl: string): string
export function buildUpdatedPackagesPayload(draftJsonText: string, installerUrl: string): UpdatedPackagesResult
