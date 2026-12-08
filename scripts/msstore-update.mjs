// Prepares an updated package JSON payload for `msstore submission update` on an unpackaged
// Win32 EXE Microsoft Store listing (Option A: signed offline NSIS installer hosted at an
// immutable versioned HTTPS URL).
//
//   node scripts/msstore-update.mjs --check <product-id> <installer-url>
//   node scripts/msstore-update.mjs <draft-json-file> <installer-url> <output-json-file>
//
// `msstore submission get <productId>` prints the current draft's package configuration JSON.
// This script updates only the x64 package's `packageUrl` to the newly uploaded versioned
// installer URL, strips read-only response fields (`packageId`, `errorDetails`), and preserves
// silent install parameters, languages, and architectures configured in Partner Center.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STOREFRONT_ID_RE = /^9[0-9a-z]{11}$/i
const VERSIONED_WIN_INSTALLER_RE = /\/Jaspers-Terminal-Setup-(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.exe$/

/**
 * Validates that the Product ID passed to `msstore` is a Partner Center Product GUID.
 * `msstore-cli` routes unpackaged (MSI/EXE) vs packaged (MSIX) APIs strictly by checking
 * whether the ID parses as a GUID (`ProductTypeHelper.Solve`); passing the 12-character
 * storefront ID (`9N...`) routes to the MSIX API and fails for Win32 EXE submissions.
 */
export function validateStoreProductId(productId) {
  const trimmed = String(productId ?? '').trim()
  if (GUID_RE.test(trimmed)) return trimmed
  if (STOREFRONT_ID_RE.test(trimmed)) {
    throw new Error(
      `STORE_PRODUCT_ID "${trimmed}" looks like a 12-character storefront ID (9N...). ` +
        'For unpackaged Win32 EXE apps, msstore-cli requires the Partner Center Product GUID ' +
        '(xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx) from Partner Center > Product Identity.',
    )
  }
  throw new Error(
    `STORE_PRODUCT_ID "${trimmed}" is not a valid Partner Center Product GUID ` +
      '(expected xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx).',
  )
}

/**
 * Validates that the installer URL is a direct, immutable, versioned HTTPS URL ending in
 * `Jaspers-Terminal-Setup-<major>.<minor>.<patch>.exe` (Microsoft Store Policy 10.2.9).
 */
export function validateInstallerUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid installer URL: "${trimmed}"`)
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Installer URL must use HTTPS (got "${parsed.protocol}"): ${trimmed}`)
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Installer URL must not include query parameters or fragments: ${trimmed}`)
  }
  if (!VERSIONED_WIN_INSTALLER_RE.test(parsed.pathname)) {
    throw new Error(
      `Installer URL must point to a versioned immutable binary (Jaspers-Terminal-Setup-<x.y.z>.exe), got: ${trimmed}`,
    )
  }
  return trimmed
}

/**
 * Takes the JSON output of `msstore submission get <productId>` and returns the updated
 * `UpdatePackagesRequest` payload targeting the new versioned installer URL.
 * Returns `{ changed: false, payload }` when the active draft already points at `installerUrl`.
 */
export function buildUpdatedPackagesPayload(draftJsonText, installerUrl) {
  const validUrl = validateInstallerUrl(installerUrl)
  let parsed
  try {
    parsed = JSON.parse(stripBom(draftJsonText))
  } catch (err) {
    throw new Error(`Failed to parse msstore submission JSON: ${err instanceof Error ? err.message : String(err)}`)
  }

  const packagesKey = Array.isArray(parsed?.packages) ? 'packages' : Array.isArray(parsed?.Packages) ? 'Packages' : null
  if (!packagesKey) {
    throw new Error(
      'msstore submission JSON lacks a "packages" array. Complete the initial manual Partner Center submission before running CI updates.',
    )
  }

  const rawPackages = parsed[packagesKey]
  if (rawPackages.length === 0) {
    throw new Error(
      'msstore submission JSON has an empty "packages" array. Publish the initial Win32 EXE package manually in Partner Center first.',
    )
  }

  const targetIndex = selectTargetPackageIndex(rawPackages)
  const existingUrl = getField(rawPackages[targetIndex], 'packageUrl', 'PackageUrl')
  const changed = existingUrl !== validUrl

  const updatedPackages = rawPackages.map((entry, index) => {
    const cleaned = stripReadOnlyPackageFields(entry)
    if (index !== targetIndex) return cleaned
    const urlKey = Object.prototype.hasOwnProperty.call(cleaned, 'PackageUrl') ? 'PackageUrl' : 'packageUrl'
    return { ...cleaned, [urlKey]: validUrl }
  })

  return {
    changed,
    previousUrl: typeof existingUrl === 'string' ? existingUrl : null,
    payload: { [packagesKey]: updatedPackages },
  }
}

function selectTargetPackageIndex(packages) {
  if (packages.length === 1) return 0
  const x64Indices = packages.reduce((acc, entry, index) => {
    const archs = getField(entry, 'architectures', 'Architectures')
    if (Array.isArray(archs) && archs.some((a) => String(a).toLowerCase() === 'x64')) {
      acc.push(index)
    }
    return acc
  }, [])
  if (x64Indices.length === 1) return x64Indices[0]
  throw new Error(
    `Expected exactly one x64 package entry in Partner Center draft (found ${x64Indices.length} across ${packages.length} packages).`,
  )
}

function stripReadOnlyPackageFields(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('Each entry in "packages" must be a JSON object.')
  }
  const copy = { ...entry }
  delete copy.packageId
  delete copy.PackageId
  delete copy.errorDetails
  delete copy.ErrorDetails
  return copy
}

function getField(obj, camel, pascal) {
  if (!obj || typeof obj !== 'object') return undefined
  return Object.prototype.hasOwnProperty.call(obj, camel) ? obj[camel] : obj[pascal]
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function main() {
  const args = process.argv.slice(2)
  if (args[0] === '--check') {
    if (args.length !== 3) {
      throw new Error('Usage: node scripts/msstore-update.mjs --check <product-id> <installer-url>')
    }
    validateStoreProductId(args[1])
    validateInstallerUrl(args[2])
    return
  }
  if (args.length !== 3) {
    throw new Error('Usage: node scripts/msstore-update.mjs <draft-json-file> <installer-url> <output-json-file>')
  }
  const [draftFile, installerUrl, outputFile] = args
  const draftText = readFileSync(draftFile, 'utf8')
  const { changed, previousUrl, payload } = buildUpdatedPackagesPayload(draftText, installerUrl)
  writeFileSync(outputFile, JSON.stringify(payload, null, 2) + '\n', 'utf8')
  if (!changed) {
    console.log(`changed=false`)
    console.log(`Partner Center draft already points to ${installerUrl}.`)
  } else {
    console.log(`changed=true`)
    console.log(`Updated packageUrl: ${previousUrl ?? '(none)'} -> ${installerUrl}`)
  }
}

const isMain =
  import.meta.main ??
  (Boolean(process.argv[1]) &&
    pathToFileURL(realpathSync(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase())

if (isMain) {
  try {
    main()
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
