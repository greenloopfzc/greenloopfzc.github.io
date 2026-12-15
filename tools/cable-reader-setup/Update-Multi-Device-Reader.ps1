function ConvertTo-GreenloopMultiDeviceReader([string]$Source,[string]$Functions) {
  $marker='greenloop-multi-cable-20261214'
  if ($Source.Contains('# '+$marker)) {
    if (!$Source.Contains("readerMultiDeviceVersion = '20261214-multi-cable-1';") -or
        !$Source.Contains('Read-GreenloopUsbTarget') -or !$Source.Contains("$"+"path -eq '/v1/devices'")) {
      throw 'The installed multi-phone reader is incomplete.'
    }
    foreach ($name in @('Get-GreenloopUsbDevices','Read-GreenloopUsbTarget')) {
      $tokens=$null; $errors=$null
      $installedAst=[Management.Automation.Language.Parser]::ParseInput($Source,[ref]$tokens,[ref]$errors)
      if ($errors.Count) { throw 'The installed USB reader could not be parsed.' }
      $newAst=[Management.Automation.Language.Parser]::ParseInput($Functions,[ref]$tokens,[ref]$errors)
      if ($errors.Count) { throw 'The new USB reader functions could not be parsed.' }
      $findFunction={param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name}
      $old=@($installedAst.FindAll($findFunction,$true))
      $new=@($newAst.FindAll($findFunction,$true))
      if ($old.Count -ne 1 -or $new.Count -ne 1) { throw 'A USB reader function boundary could not be verified.' }
      $extent=$old[0].Extent
      $Source=$Source.Substring(0,$extent.StartOffset)+$new[0].Extent.Text+$Source.Substring($extent.EndOffset)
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

function ConvertTo-GreenloopResponsiveReader([string]$Source) {
  $marker="readerTransportVersion = '20261215-cable-reader-recovery-2';"
  if ($Source.Contains($marker)) { return $Source }
  $previousMarker="readerTransportVersion = '20261215-cable-reader-recovery-1';"
  if ($Source.Contains($previousMarker)) { return $Source.Replace($previousMarker,$marker) }

  $start='[void]$process.Start()'
  $stdout='$stdout = $stdoutTask.Result.Trim()'
  $socket='$client.ReceiveTimeout = 5000'
  $health="readerMultiDeviceVersion = '20261214-multi-cable-1';"
  foreach ($needle in @($start,$stdout,$socket,$health)) {
    if (([regex]::Matches($Source,[regex]::Escape($needle))).Count -ne 1) {
      throw 'The installed reader differs from the reviewed transport. Existing files were preserved.'
    }
  }
  $pipeTimeout=@'
$remaining = [int][math]::Max(0, $timeoutMilliseconds - $toolClock.ElapsedMilliseconds)
    $pipes = [System.Threading.Tasks.Task[]]@($stdoutTask,$stderrTask)
    if (-not [System.Threading.Tasks.Task]::WaitAll($pipes, $remaining)) {
      throw "$Tool output timed out."
    }
'@
  $nl=[Environment]::NewLine
  $Source=$Source.Replace($start,('$toolClock = [Diagnostics.Stopwatch]::StartNew()'+$nl+'    '+$start))
  $Source=$Source.Replace($stdout,($pipeTimeout.TrimEnd()+$nl+'    '+$stdout))
  $Source=$Source.Replace($socket,('$client.ReceiveTimeout = 1500'+$nl+'      $client.SendTimeout = 1500'))
  return $Source.Replace($health,$health+' '+$marker)
}

function ConvertTo-GreenloopVerifiedUsbOutput([string]$Source) {
  $marker="readerUsbReadVersion = '20261215-cable-reader-usb-fix-1';"
  if ($Source.Contains($marker)) { return $Source }
  $stderrLine='$stderr = $stderrTask.Result.Trim()'
  $health="readerMultiDeviceVersion = '20261214-multi-cable-1';"
  foreach ($needle in @($stderrLine,$health)) {
    if (([regex]::Matches($Source,[regex]::Escape($needle))).Count -ne 1) {
      throw 'The installed reader USB output could not be verified.'
    }
  }
  $rejectError=@'
    if ($Tool -eq 'ideviceinfo.exe' -and $stdout -match '(?m)^\s*(?:ERROR\s*:|No device (?:found|connected)\b)') {
      throw 'Apple device information could not be read. Unlock the device, accept Trust, or reconnect it.'
    }
'@
  $Source=$Source.Replace($stderrLine,$stderrLine+[Environment]::NewLine+$rejectError.TrimEnd())
  return $Source.Replace($health,$health+' '+$marker)
}
