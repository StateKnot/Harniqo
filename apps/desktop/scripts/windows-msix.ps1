# Called by windows-release.mjs in a new, private build directory.
# Requires PowerShell 7 and the x64 Windows SDK.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Stage)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
if ([System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture -ne 'X64') { throw 'Native x64 required' }
$SdkVersion = '10.0.26100.0'
$Sdk = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits' '10' 'bin' $SdkVersion 'x64'
$MakeAppx = Join-Path $Sdk 'makeappx.exe'
$SignTool = Join-Path $Sdk 'signtool.exe'
foreach ($tool in $MakeAppx, $SignTool) {
    if (-not (Test-Path -LiteralPath $tool -PathType Leaf)) { throw "Required SDK tool not found at $tool" }
}
$Request = Get-Content -LiteralPath (Join-Path $Stage 'request.json') -Raw | ConvertFrom-Json
$Root = Join-Path $Stage 'artifacts\native\Harniqo-win32-x64'
$Package = Join-Path $Stage $Request.file
$Unpacked = Join-Path $Stage 'unpacked'

function Invoke-SdkTool([string]$Tool, [string[]]$Arguments) {
    & $Tool @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Tool returned $LASTEXITCODE" }
}

function Get-Sha256([string]$File) {
    return (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
}

function New-TestIdentity {
    # An ephemeral, untrusted PFX is never imported into any certificate store.
    $rsa = [System.Security.Cryptography.RSA]::Create(2048)
    try {
        $csr = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
            'CN=Harniqo Packaging Test', $rsa, [System.Security.Cryptography.HashAlgorithmName]::SHA256,
            [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
        $eku = [System.Security.Cryptography.OidCollection]::new()
        $null = $eku.Add([System.Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
        $csr.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($eku, $true))
        $now = [DateTimeOffset]::UtcNow
        return $csr.CreateSelfSigned($now.AddMinutes(-5), $now.AddHours(1))
    } finally { $rsa.Dispose() }
}

function Assert-Publisher([string]$File) {
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    if (-not $signature.SignerCertificate -or $signature.SignerCertificate.GetCertHashString('SHA256') -cne $Fingerprint) {
        throw "Unexpected signer for $File"
    }
    if ($Request.check) {
        if ($signature.Status -notin 'NotTrusted','UnknownError') { throw "Expected an untrusted test signature, got $($signature.Status)" }
    } else {
        Invoke-SdkTool $SignTool @('verify','/pa','/all','/tw',$File)
        if ($signature.Status -ne 'Valid' -or -not $signature.TimeStamperCertificate) {
            throw "Missing trust or timestamp for $File"
        }
    }
}

function New-Tile([string]$Name, [int]$Size) {
    $bitmap = [System.Drawing.Bitmap]::new($Size, $Size)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    try {
        $graphics.Clear([System.Drawing.ColorTranslator]::FromHtml('#1F3A37'))
        $scale = [single]($Size / 64)
        $graphics.ScaleTransform($scale, $scale)
        $graphics.FillRectangle([System.Drawing.Brushes]::White, 16, 15, 8, 34)
        $graphics.FillRectangle([System.Drawing.Brushes]::White, 40, 15, 8, 34)
        $graphics.FillRectangle([System.Drawing.Brushes]::White, 24, 28, 16, 8)
        $bitmap.Save((Join-Path $Root 'Assets' "$Name.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    } finally {
        $graphics.Dispose()
        $bitmap.Dispose()
    }
}

function Assert-Executable([string]$File) {
    $reader = [System.IO.BinaryReader]::new([System.IO.File]::OpenRead($File))
    try {
        if ($reader.ReadUInt16() -ne 0x5a4d) { throw 'Not an executable' }
        $reader.BaseStream.Position = 60
        $reader.BaseStream.Position = $reader.ReadUInt32()
        if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'Not x64 PE' }
    } finally { $reader.Dispose() }
    $meta = [System.Diagnostics.FileVersionInfo]::GetVersionInfo($File)
    $version = "$($meta.FileMajorPart).$($meta.FileMinorPart).$($meta.FileBuildPart).$($meta.FilePrivatePart)"
    if ($version -cne $Request.version -or $meta.ProductName -cne 'Harniqo') { throw 'Wrong application version or product' }
}

$Exe = Join-Path $Root 'Harniqo.exe'
Assert-Executable $Exe
Add-Type -AssemblyName System.Drawing
$null = New-Item -ItemType Directory -Path (Join-Path $Root 'Assets')
New-Tile 'Store' 50
New-Tile 'Medium' 150
New-Tile 'Small' 44

$pfx = Join-Path $Stage 'untrusted-test.pfx'
try {
    if ($Request.check) {
        $cert = New-TestIdentity
        try {
            $Fingerprint = $cert.GetCertHashString('SHA256')
            [IO.File]::WriteAllBytes($pfx, $cert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx))
        } finally { $cert.Dispose() }
        $options = @('sign','/fd','SHA256','/f',$pfx)
    } else {
        $matchesByHash = @(Get-ChildItem -Path Cert:\CurrentUser\My -CodeSigningCert | Where-Object {
            $_.HasPrivateKey -and $_.GetCertHashString('SHA256') -ceq $Request.certificate
        })
        if ($matchesByHash.Count -ne 1) { throw 'Expected one approved signing certificate' }
        $cert = $matchesByHash[0]
        if ($cert.Subject -cne $Request.publisher -or -not $cert.Verify()) { throw 'Publisher or trust mismatch' }
        $Fingerprint = $Request.certificate
        # /sha1 selects the certificate in the store. Both digests use SHA-256.
        $options = @('sign','/fd','SHA256','/s','My','/sha1',$cert.Thumbprint,'/tr',$Request.timestamp,'/td','SHA256')
    }
    Invoke-SdkTool $SignTool ($options + $Exe)
    Assert-Publisher $Exe
    Invoke-SdkTool $MakeAppx @('pack','/d',$Root,'/p',$Package,'/h','SHA256','/o')
    Invoke-SdkTool $SignTool ($options + $Package)
    Assert-Publisher $Package
} finally {
    if (Test-Path -LiteralPath $pfx) { Remove-Item -LiteralPath $pfx }
}

Invoke-SdkTool $MakeAppx @('unpack','/p',$Package,'/d',$Unpacked,'/o')
[xml]$manifest = Get-Content -LiteralPath (Join-Path $Unpacked 'AppxManifest.xml') -Raw -Encoding utf8
$identity = $manifest.Package.Identity
$application = $manifest.Package.Applications.Application
if ($identity.Name -cne $Request.packageName -or $identity.ProcessorArchitecture -cne 'x64' -or
    $identity.Version -cne $Request.version -or $identity.Publisher -cne $Request.publisher -or
    $application.Id -cne 'Harniqo' -or $application.Executable -cne 'Harniqo.exe') {
    throw 'Wrong package identity or launch target'
}
$files = @(Get-ChildItem -LiteralPath $Root -Recurse -File -Force)
foreach ($item in $files) {
    $relative = [System.IO.Path]::GetRelativePath($Root, $item.FullName)
    if ($relative -eq 'AppxManifest.xml') { continue } # MakeAppx may normalize its XML.
    if ((Get-Sha256 $item.FullName) -cne (Get-Sha256 (Join-Path $Unpacked $relative))) {
        throw "Package payload changed at $relative"
    }
}
Assert-Executable (Join-Path $Unpacked 'Harniqo.exe')
Assert-Publisher (Join-Path $Unpacked 'Harniqo.exe')
$receipt = [ordered]@{
    checkOnly = $Request.check; publisher = $identity.Publisher; sdk = $SdkVersion
    signerSha256 = $Fingerprint; timestampVerified = -not $Request.check
    packageVersion = $identity.Version; payloadFiles = $files.Count
    sha256 = Get-Sha256 $Package
    asarSha256 = Get-Sha256 (Join-Path $Unpacked 'resources\app.asar')
}
$receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Stage 'verified.json') -Encoding utf8NoBOM
