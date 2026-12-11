import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildUpdatedPackagesPayload,
  validateInstallerUrl,
  validateStoreProductId,
} from '../../../scripts/msstore-update.mjs'

const SAMPLE_URL = 'https://pb2dfczv1ag1oogd.public.blob.vercel-storage.com/win/Jaspers-Terminal-Setup-0.14.17.exe'

test('validateStoreProductId accepts Partner Center GUIDs and rejects 9N storefront IDs', () => {
  const guid = '12345678-9abc-def0-1234-56789abcdef0'
  assert.equal(validateStoreProductId(` ${guid} `), guid)
  assert.throws(() => validateStoreProductId('9NBLGGH42THS'), /Partner Center Product GUID/)
  assert.throws(() => validateStoreProductId(''), /not a valid Partner Center Product GUID/)
})

test('validateInstallerUrl requires an immutable versioned HTTPS installer URL', () => {
  assert.equal(validateInstallerUrl(SAMPLE_URL), SAMPLE_URL)
  assert.throws(
    () =>
      validateInstallerUrl('https://pb2dfczv1ag1oogd.public.blob.vercel-storage.com/win/Jaspers-Terminal-Setup.exe'),
    /versioned immutable binary/,
  )
  assert.throws(
    () =>
      validateInstallerUrl(
        'http://pb2dfczv1ag1oogd.public.blob.vercel-storage.com/win/Jaspers-Terminal-Setup-0.14.17.exe',
      ),
    /HTTPS/,
  )
  assert.throws(() => validateInstallerUrl(`${SAMPLE_URL}?v=1`), /query parameters/)
})

test('buildUpdatedPackagesPayload replaces packageUrl, strips read-only fields, and preserves installer config', () => {
  const draft = JSON.stringify({
    packages: [
      {
        packageId: 'old-id-1',
        packageUrl: 'https://pb2dfczv1ag1oogd.public.blob.vercel-storage.com/win/Jaspers-Terminal-Setup-0.14.16.exe',
        languages: ['en'],
        architectures: ['X64'],
        installerParameters: '/S',
        isSilentInstall: false,
        packageType: 'exe',
        errorDetails: [],
      },
    ],
  })

  const result = buildUpdatedPackagesPayload(`\uFEFF${draft}`, SAMPLE_URL)
  assert.equal(result.changed, true)
  assert.equal(
    result.previousUrl,
    'https://pb2dfczv1ag1oogd.public.blob.vercel-storage.com/win/Jaspers-Terminal-Setup-0.14.16.exe',
  )
  assert.deepEqual(result.payload, {
    packages: [
      {
        packageUrl: SAMPLE_URL,
        languages: ['en'],
        architectures: ['X64'],
        installerParameters: '/S',
        isSilentInstall: false,
        packageType: 'exe',
      },
    ],
  })
})

test('buildUpdatedPackagesPayload reports changed=false when draft already targets the same installer URL', () => {
  const draft = JSON.stringify({
    packages: [
      {
        packageUrl: SAMPLE_URL,
        languages: ['en'],
        architectures: ['X64'],
        installerParameters: '/S',
      },
    ],
  })
  const result = buildUpdatedPackagesPayload(draft, SAMPLE_URL)
  assert.equal(result.changed, false)
  assert.equal(result.previousUrl, SAMPLE_URL)
})

test('buildUpdatedPackagesPayload targets the x64 entry when multiple architectures exist', () => {
  const draft = JSON.stringify({
    Packages: [
      {
        PackageId: 'arm-1',
        PackageUrl: 'https://example.com/Jaspers-Terminal-Setup-0.14.16-arm64.exe',
        Languages: ['en'],
        Architectures: ['Arm64'],
        InstallerParameters: '/S',
      },
      {
        PackageId: 'x64-1',
        PackageUrl: 'https://example.com/Jaspers-Terminal-Setup-0.14.16.exe',
        Languages: ['en'],
        Architectures: ['X64'],
        InstallerParameters: '/S',
      },
    ],
  })
  const result = buildUpdatedPackagesPayload(draft, SAMPLE_URL)
  assert.equal(result.changed, true)
  const packages = result.payload['Packages'] as Array<Record<string, unknown>>
  assert.equal(packages[0]?.['PackageUrl'], 'https://example.com/Jaspers-Terminal-Setup-0.14.16-arm64.exe')
  assert.equal(packages[1]?.['PackageUrl'], SAMPLE_URL)
  assert.equal(packages[0]?.['PackageId'], undefined)
  assert.equal(packages[1]?.['PackageId'], undefined)
})

test('buildUpdatedPackagesPayload rejects missing or empty packages arrays', () => {
  assert.throws(() => buildUpdatedPackagesPayload('{}', SAMPLE_URL), /lacks a "packages" array/)
  assert.throws(() => buildUpdatedPackagesPayload('{"packages":[]}', SAMPLE_URL), /empty "packages" array/)
})
