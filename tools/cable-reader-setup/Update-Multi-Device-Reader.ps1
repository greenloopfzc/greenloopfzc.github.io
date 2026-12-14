function ConvertTo-GreenloopMultiDeviceReader([string]$Source,[string]$Functions) {
  $marker='greenloop-multi-cable-20261214'
  if ($Source.Contains('# '+$marker)) {
    if (!$Source.Contains("readerMultiDeviceVersion = '20261214-multi-cable-1';") -or
        !$Source.Contains('Read-GreenloopUsbTarget') -or !$Source.Contains("$"+"path -eq '/v1/devices'")) {
      throw 'The installed multi-phone reader is incomplete.'
    }
    return $Source
  }
  $anchor='function Read-ConnectedDevice {'
  $health="service = 'Greenloop Read-Only Device Reader';"
  $route="} elseif ("+'$path'+" -eq '/v1/device') {"
  foreach ($needle in @($anchor,$health,$route)) {
    if (([regex]::Matches($Source,[regex]::Escape($needle))).Count -ne 1) {
      throw 'The installed reader differs from the reviewed USB reader. Existing files were preserved.'
    }
  }
  $multiRoute=@'
} elseif ($path -eq '/v1/devices') {
        $payload = if ($requestLine -match '^GET /v1/devices HTTP/') {
          Get-GreenloopUsbDevices
        } elseif ($requestLine -cmatch '^GET /v1/devices\?target=((?:ios|android):[A-Za-z0-9._-]{1,128}) HTTP/') {
          Read-GreenloopUsbTarget $Matches[1]
        } else {
          New-ReaderError 'invalid-target' 'Invalid USB request.'
        }
        Write-HttpResponse $stream 200 'OK' ($payload | ConvertTo-Json -Depth 5 -Compress) $requestOrigin
'@
  $newLine=[Environment]::NewLine
  $Source=$Source.Replace($anchor,('# '+$marker+$newLine+$Functions.TrimEnd()+$newLine+$newLine+$anchor))
  $Source=$Source.Replace($health,$health+" readerMultiDeviceVersion = '20261214-multi-cable-1';")
  return $Source.Replace($route,$multiRoute.TrimEnd()+$newLine+'      '+$route)
}
