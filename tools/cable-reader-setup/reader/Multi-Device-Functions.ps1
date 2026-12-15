# Device-specific reads for IMEI Entry. The existing single-device route is separate.
function Get-GreenloopUsbDevices {
  $devices = @()
  $warnings = @()
  try {
    $ids = Invoke-ReadOnlyTool 'idevice_id.exe' '-l' 3
    foreach ($id in ($ids -split "`r?`n")) {
      # usbmuxd looks up the exact string, including the case returned by idevice_id.
      $id = $id.Trim()
      if ($id -cmatch '^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{8}-[0-9a-fA-F]{16})$') {
        $devices += @{key='ios:'+$id; platform='ios'; state='device'}
      }
    }
  } catch { $warnings += 'iPhone USB discovery unavailable.' }
  if (Get-AdbPath) {
    try {
      $output = Invoke-ReadOnlyTool 'adb.exe' 'devices -l' 3
      if ($output -notmatch '(?m)^List of devices attached\s*\r?$') { throw 'Invalid Android device list.' }
      foreach ($phone in (Convert-AndroidDevices $output)) {
        $devices += @{key='android:'+$phone.serial; platform='android'; state=$phone.state}
      }
    } catch { $warnings += 'Android USB discovery unavailable.' }
  }
  return @{ok=$true; devices=@($devices | Sort-Object { $_.key } -CaseSensitive -Unique); message=$warnings -join ' '}
}

function Read-GreenloopUsbTarget([string]$Target) {
  $oldDeadline=$script:readerReadDeadline
  $oldRefresh=$script:readerForceRefresh
  $script:readerReadDeadline=[datetime]::UtcNow.AddSeconds(18)
  $script:readerForceRefresh=$true
  try {
    if ($Target -cmatch '^ios:([0-9a-fA-F]{40}|[0-9a-fA-F]{8}-[0-9a-fA-F]{16})$') {
      return Read-AppleDevice $Matches[1]
    }
    if ($Target -cmatch '^android:((?!emulator-)[A-Za-z0-9._-]{1,128})$') {
      return Read-AndroidDevice $Matches[1]
    }
    return New-ReaderError 'invalid-target' 'Invalid USB device identifier.'
  } catch {
    return New-ReaderError 'target-read-failed' 'USB read failed. Unlock the phone, approve Trust or Allow, and check the data cable.'
  } finally {
    $script:readerReadDeadline=$oldDeadline
    $script:readerForceRefresh=$oldRefresh
  }
}
