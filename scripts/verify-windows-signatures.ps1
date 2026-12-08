# Verifies Authenticode signatures on the Windows NSIS installer and every PE binary
# (.exe, .dll, .node) inside the unpacked application directory before release upload.
# Microsoft Store Policy 10.2.9 requires every PE binary in a Win32 submission to carry a
# valid signature chaining to a CA in the Microsoft Trusted Root Program.
param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,

  [Parameter(Mandatory = $true)]
  [string]$UnpackedDir,

  [Parameter(Mandatory = $true)]
  [string]$ExpectedPublisher
)

$ErrorActionPreference = 'Stop'

function Assert-ValidSignature {
  param(
    [Parameter(Mandatory = $true)]
    [string]$Path,

    [string]$RequiredSigner = ''
  )

  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  if ($signature.Status -ne 'Valid') {
    throw "$Path signature status: $($signature.Status) ($($signature.StatusMessage))"
  }
  $signer = $signature.SignerCertificate.GetNameInfo(
    [System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
    $false
  )
  if ($RequiredSigner -and $signer -ne $RequiredSigner) {
    throw "$Path signed by '$signer', expected '$RequiredSigner'. Check publisherName in electron-builder.yml."
  }
  return $signer
}

$installer = Get-Item -LiteralPath $InstallerPath
$installerSigner = Assert-ValidSignature -Path $installer.FullName -RequiredSigner $ExpectedPublisher
Write-Output "Installer $($installer.Name): Valid (signed by $installerSigner)"

$unpackedRoot = (Resolve-Path -LiteralPath $UnpackedDir).Path
$peFiles = Get-ChildItem -LiteralPath $unpackedRoot -Recurse -File |
  Where-Object { $_.Extension -in '.exe', '.dll', '.node' } |
  Sort-Object FullName

if ($peFiles.Count -eq 0) {
  throw "No PE binaries found under $unpackedRoot"
}

$failures = @()
foreach ($file in $peFiles) {
  $rel = [System.IO.Path]::GetRelativePath($unpackedRoot, $file.FullName)
  $requiredSigner = if ($file.Extension -eq '.exe') { $ExpectedPublisher } else { '' }
  try {
    $signer = Assert-ValidSignature -Path $file.FullName -RequiredSigner $requiredSigner
    Write-Output "  $rel : Valid ($signer)"
  } catch {
    $failures += $_.Exception.Message
  }
}

if ($failures.Count -gt 0) {
  throw ("Unsigned or invalid PE binaries detected:`n  - " + ($failures -join "`n  - "))
}

Write-Output "Verified $($peFiles.Count) unpacked PE binaries plus $($installer.Name)."
