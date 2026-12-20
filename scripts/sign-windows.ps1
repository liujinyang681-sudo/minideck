<#
.SYNOPSIS
  MiniDeck Windows Authenticode 代码签名脚本（支持商业受信任 PFX 证书与本机自签名测试）。

.EXAMPLE
  # 方式 1：使用正规商业/SignPath 开源代码签名证书（含 RFC 3161 时间戳）
  $env:MINIDECK_SIGN_PFX = "C:\certs\codesign.pfx"
  $env:MINIDECK_SIGN_PASSWORD = "your-password"
  .\scripts\sign-windows.ps1 -TargetPath ".\dist-release\minideck-v1.3.1-windows-x64.exe"

.EXAMPLE
  # 方式 2：仅在本机测试自签名证书（自动生成个人代码签名证书并签名）
  .\scripts\sign-windows.ps1 -TargetPath ".\dist-release\minideck-v1.3.1-windows-x64.exe" -SelfSigned
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$TargetPath,

  [switch]$SelfSigned,

  [string]$TimestampUrl = "http://timestamp.digicert.com"
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $TargetPath)) {
  throw "未找到待签名的目标文件: $TargetPath"
}

$resolvedTarget = (Resolve-Path $TargetPath).Path

if ($SelfSigned) {
  Write-Host "[MiniDeck Sign] 正在查找或创建本机自签名代码签名证书..." -ForegroundColor Cyan
  $cert = Get-ChildItem -Path Cert:\CurrentUser\My -CodeSigningCert |
    Where-Object { $_.Subject -eq "CN=MiniDeck Local Code Signing" } |
    Select-Object -First 1

  if (-not $cert) {
    $cert = New-SelfSignedCertificate `
      -Type CodeSigningCert `
      -Subject "CN=MiniDeck Local Code Signing" `
      -CertStoreLocation "Cert:\CurrentUser\My" `
      -NotAfter (Get-Date).AddYears(3)
    Write-Host "[MiniDeck Sign] 已生成本机测试证书: $($cert.Thumbprint)" -ForegroundColor Green
  }

  $sig = Set-AuthenticodeSignature -FilePath $resolvedTarget -Certificate $cert -HashAlgorithm SHA256
  Write-Host "[MiniDeck Sign] 自签名完成，状态: $($sig.Status) ($($sig.StatusMessage))" -ForegroundColor Green
  Write-Host "[提示] 自签名证书仅用于本机/内网验证；面向公网用户消除 SmartScreen 弹窗请使用 SignPath.io 免费开源证书或商业 OV/EV 证书。" -ForegroundColor Yellow
  exit 0
}

$pfxPath = $env:MINIDECK_SIGN_PFX
$pfxPass = $env:MINIDECK_SIGN_PASSWORD

if (-not $pfxPath -or -not (Test-Path $pfxPath)) {
  throw "请设置环境变量 MINIDECK_SIGN_PFX 指向有效的 .pfx 代码签名证书，或传入 -SelfSigned 进行本机自签名测试。"
}

$signTool = Get-Command signtool.exe -ErrorAction SilentlyContinue
if ($signTool) {
  Write-Host "[MiniDeck Sign] 使用 signtool.exe + RFC 3161 时间戳签名..." -ForegroundColor Cyan
  & $signTool.Source sign /fd SHA256 /tr $TimestampUrl /td SHA256 /f $pfxPath /p $pfxPass $resolvedTarget
  if ($LASTEXITCODE -ne 0) { throw "signtool 签名失败，退出码: $LASTEXITCODE" }
} else {
  Write-Host "[MiniDeck Sign] 使用 PowerShell Set-AuthenticodeSignature 签名..." -ForegroundColor Cyan
  $securePass = ConvertTo-SecureString -String $pfxPass -AsPlainText -Force
  $cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2($pfxPath, $securePass)
  $sig = Set-AuthenticodeSignature -FilePath $resolvedTarget -Certificate $cert -HashAlgorithm SHA256 -TimestampServer $TimestampUrl
  if ($sig.Status -ne "Valid") {
    throw "代码签名校验未通过: $($sig.Status) - $($sig.StatusMessage)"
  }
}

Write-Host "[MiniDeck Sign] 验证签名结果:" -ForegroundColor Green
Get-AuthenticodeSignature -FilePath $resolvedTarget | Format-List Status, SignerCertificate, TimeStamperCertificate
