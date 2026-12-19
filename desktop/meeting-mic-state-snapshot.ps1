param(
  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 2147483647)]
  [int]$TargetWindowId,
  [Parameter(Mandatory = $true)]
  [ValidateRange(1, 2147483647)]
  [int]$TargetProcessId,
  [Parameter(Mandatory = $true)]
  [ValidateSet('zoom', 'teams', 'webex')]
  [string]$Provider
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'

$result = [ordered]@{
  inspected = $false
  state = 'unknown'
  windowsScanned = 0
  controlsScanned = 0
  muteLikeControls = 0
  legacyControls = 0
  toggleControls = 0
  textPatternControls = 0
  classifiedStates = 0
  controlTypeCounts = [ordered]@{}
  classNameCounts = [ordered]@{}
  error = $null
  errorMessage = $null
}

try {
  Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
  Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop

  # This script is called repeatedly from the same long-lived PowerShell host.
  # Add-Type cannot compile the same public type twice in one AppDomain, so
  # reuse the enumerator when an earlier probe invocation already loaded it.
  $enumeratorType = 'ContexaMuteChildWindowEnumerator' -as [type]
  if ($null -eq $enumeratorType) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class ContexaMuteChildWindowEnumerator {
  public delegate bool EnumChildWindowsCallback(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")]
  public static extern bool EnumChildWindows(IntPtr hWndParent, EnumChildWindowsCallback callback, IntPtr lParam);
  public static List<IntPtr> GetChildren(IntPtr parent) {
    var handles = new List<IntPtr>();
    EnumChildWindows(parent, delegate(IntPtr hWnd, IntPtr lParam) {
      handles.Add(hWnd);
      return true;
    }, IntPtr.Zero);
    return handles;
  }
}
'@ -ErrorAction Stop
  }

  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $processCondition = New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
    [int]$TargetProcessId
  )
  $windows = @($root.FindAll(
    [System.Windows.Automation.TreeScope]::Children,
    $processCondition
  ))
  $targetWindow = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$TargetWindowId)
  if ($null -ne $targetWindow -and $targetWindow.Current.ProcessId -eq $TargetProcessId) {
    $windows = @($targetWindow) + @($windows | Where-Object {
      $_.Current.NativeWindowHandle -ne $TargetWindowId
    })
  }
  if ($windows.Count -eq 0) { throw 'meeting-window-unavailable' }

  $scanWindows = @{}
  foreach ($window in $windows) {
    $handle = [Int64]$window.Current.NativeWindowHandle
    if ($handle -gt 0) { $scanWindows[$handle] = $window }
  }
  foreach ($window in $windows) {
    $parentHandle = [IntPtr]$window.Current.NativeWindowHandle
    if ($parentHandle -eq [IntPtr]::Zero) { continue }
    foreach ($childHandle in [ContexaMuteChildWindowEnumerator]::GetChildren($parentHandle)) {
      $child = [System.Windows.Automation.AutomationElement]::FromHandle($childHandle)
      if ($null -ne $child) {
        $scanWindows[$childHandle.ToInt64()] = $child
      }
    }
  }
  if ($scanWindows.Count -eq 0) { throw 'meeting-window-unavailable' }

  $result.inspected = $true
  $result.windowsScanned = $scanWindows.Count
  $states = New-Object 'System.Collections.Generic.HashSet[string]'
  $controlTypeCounts = @{}
  $classNameCounts = @{}
  foreach ($window in $scanWindows.Values) {
    $matches = $window.FindAll(
      [System.Windows.Automation.TreeScope]::Descendants,
      [System.Windows.Automation.Condition]::TrueCondition
    )
    $result.controlsScanned += $matches.Count + 1
    foreach ($element in (@($window) + @($matches))) {
      try {
        $className = [string]$element.Current.ClassName
        $controlTypeName = [string]$element.Current.ControlType.ProgrammaticName
        if ($controlTypeName -match '^ControlType\.([A-Za-z0-9_]+)$') {
          $controlTypeName = $Matches[1]
          if (-not $controlTypeCounts.ContainsKey($controlTypeName)) { $controlTypeCounts[$controlTypeName] = 0 }
          $controlTypeCounts[$controlTypeName] += 1
        }
        if ($className -match '^[A-Za-z0-9_.#-]{1,80}$') {
          if (-not $classNameCounts.ContainsKey($className)) { $classNameCounts[$className] = 0 }
          $classNameCounts[$className] += 1
        }
        if (-not $element.Current.IsEnabled) { continue }
        $automationName = [string]$element.Current.Name
        $automationId = [string]$element.Current.AutomationId
        $labels = @(
          $automationName
          [string]$element.Current.HelpText
          [string]$element.Current.ItemStatus
        ) | ForEach-Object { $_.Trim().ToLowerInvariant() -replace '\s+', ' ' } | Where-Object { $_ } | Select-Object -Unique
        $valuePattern = $null
        if ($element.TryGetCurrentPattern(
          [System.Windows.Automation.ValuePattern]::Pattern,
          [ref]$valuePattern
        )) {
          $labels += [string]$valuePattern.Current.Value
        }
        # Use the documented UI Automation property identifiers for the
        # LegacyIAccessible pattern. The managed LegacyIAccessiblePattern
        # wrapper is not present in every Windows PowerShell UIAutomation
        # assembly set; referencing that type throws before the remaining
        # mute classification runs. Reading the properties by ID avoids that
        # optional wrapper dependency while preserving the same data.
        $legacyAvailableProperty = [System.Windows.Automation.AutomationProperty]::LookupById(30090)
        $legacyAvailable = $false
        try {
          $legacyAvailable = [bool]$element.GetCurrentPropertyValue($legacyAvailableProperty, $true)
        } catch {
          $legacyAvailable = $false
        }
        if ($legacyAvailable) {
          $result.legacyControls += 1
          foreach ($legacyPropertyId in @(30092, 30093, 30094, 30097, 30100)) {
            try {
              $legacyProperty = [System.Windows.Automation.AutomationProperty]::LookupById([int]$legacyPropertyId)
              $legacyValue = $element.GetCurrentPropertyValue($legacyProperty, $true)
              if ($null -ne $legacyValue -and $legacyValue -ne [System.Windows.Automation.AutomationElement]::NotSupported) {
                $legacyText = [string]$legacyValue
                if (-not [string]::IsNullOrWhiteSpace($legacyText)) {
                  $labels += $legacyText.Trim().ToLowerInvariant() -replace '\s+', ' '
                }
              }
            } catch {
              # A provider may expose only a subset of legacy properties.
            }
          }
        }
        $labels = @($labels | Select-Object -Unique)
        $controlIdentity = "$automationName $automationId $className"
        $muteIdentity = $controlIdentity -match '(?i)mute|unmute'
        $microphoneIdentity = $controlIdentity -match '(?i)microphone|(^|[^a-z])mic([^a-z]|$)'
        if ((($labels -join ' ') -match '\b(?:mute|unmute|microphone|mic|audio)\b') -or $muteIdentity -or $microphoneIdentity) {
          $result.muteLikeControls += 1
        }
        $classifiedControl = $false
        foreach ($label in $labels) {
          $name = $label -replace '\s*(?:\([^)]*\)|[·—-]\s*(?:press|shortcut|ctrl|control|command|alt|option|⌘).*)$', ''
          $name = $name -replace '[\s.!,:;]+$', '' -replace '\s+(?:toggle )?(?:button|control)$', ''
          if ($name -match '\b(?:currently|is(?:\s+currently)?|are(?:\s+currently)?)\s+muted\b') {
            [void]$states.Add('muted')
            $classifiedControl = $true
            break
          } elseif ($name -match '\b(?:currently|is(?:\s+currently)?|are(?:\s+currently)?)\s+unmuted\b') {
            [void]$states.Add('unmuted')
            $classifiedControl = $true
            break
          } elseif ($name -match '^(?:unmute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|click to unmute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|turn on (?:the )?(?:my )?(?:microphone|mic|audio)|enable (?:the )?(?:my )?(?:microphone|mic|audio)|(?:you(?: are|''re)|(?:audio|microphone|mic)(?:\s+is)?)\s+muted|muted\s+(?:audio|microphone|mic)|(?:audio|microphone|mic)(?:\s+is)?\s+(?:off|disabled)|(?:audio|microphone|mic)\s*:\s*(?:off|disabled)|muted)$') {
            [void]$states.Add('muted')
            $classifiedControl = $true
            break
          } elseif ($name -match '^(?:mute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|click to mute(?:\s+(?:my|your|the))?(?:\s+(?:audio|microphone|mic))?|turn off (?:the )?(?:my )?(?:microphone|mic|audio)|disable (?:the )?(?:my )?(?:microphone|mic|audio)|(?:you(?: are|''re)|(?:audio|microphone|mic)(?:\s+is)?)\s+unmuted|unmuted\s+(?:audio|microphone|mic)|(?:audio|microphone|mic)(?:\s+is)?\s+(?:on|enabled)|(?:audio|microphone|mic)\s*:\s*(?:on|enabled)|unmuted)$') {
            [void]$states.Add('unmuted')
            $classifiedControl = $true
            break
          }
        }
        if (-not $classifiedControl) {
          $togglePattern = $null
          if ($element.TryGetCurrentPattern(
            [System.Windows.Automation.TogglePattern]::Pattern,
            [ref]$togglePattern
          )) {
            if ($muteIdentity -or $microphoneIdentity) {
              $result.toggleControls += 1
              if ($togglePattern.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::On) {
                [void]$states.Add($(if ($muteIdentity) { 'muted' } else { 'unmuted' }))
              } elseif ($togglePattern.Current.ToggleState -eq [System.Windows.Automation.ToggleState]::Off) {
                [void]$states.Add($(if ($muteIdentity) { 'unmuted' } else { 'muted' }))
              }
            }
          }
        }
        $textPattern = $null
        if ($element.TryGetCurrentPattern(
          [System.Windows.Automation.TextPattern]::Pattern,
          [ref]$textPattern
        )) {
          $result.textPatternControls += 1
          $range = $textPattern.DocumentRange
          if ($null -ne $range.FindText('currently muted', $false, $true)) {
            [void]$states.Add('muted')
          }
          if ($null -ne $range.FindText('currently unmuted', $false, $true)) {
            [void]$states.Add('unmuted')
          }
        }
      } catch {
        # A stale UI Automation element is not evidence of either mute state.
      }
    }
  }
  $result.classifiedStates = $states.Count
  foreach ($name in ($controlTypeCounts.Keys | Sort-Object)) {
    $result.controlTypeCounts[$name] = $controlTypeCounts[$name]
  }
  foreach ($name in ($classNameCounts.Keys | Sort-Object | Select-Object -First 20)) {
    $result.classNameCounts[$name] = $classNameCounts[$name]
  }
  if ($states.Count -eq 1) {
    $result.state = [string](@($states)[0])
  }
} catch {
  $result.error = $_.Exception.GetType().Name
  $result.errorMessage = $_.Exception.Message
}

[Console]::Out.WriteLine((ConvertTo-Json -InputObject ([PSCustomObject]$result) -Compress -Depth 3))
