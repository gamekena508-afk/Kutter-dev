param([Parameter(Mandatory)][ValidateSet('inspect', 'probeToggle')][string]$Action)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, UIAutomationClient, UIAutomationTypes

# Keep the WPF message loop responsive while the UIA client reads patterns.
# The only handle shared with the client belongs to this short-lived process.
$state = [hashtable]::Synchronized(@{ Ready = [Threading.ManualResetEventSlim]::new($false) })
$space = [runspacefactory]::CreateRunspace()
$space.ApartmentState = 'STA'
$space.ThreadOptions = 'ReuseThread'
$space.Open()
$space.SessionStateProxy.SetVariable('state', $state)
$ui = [powershell]::Create()
$ui.Runspace = $space
[void]$ui.AddScript({
    $ErrorActionPreference = 'Stop'
    try {
        $window = [Windows.Window]::new()
        $window.Title = 'Kutter UIA fixture'
        $window.ShowActivated = $false
        $window.ShowInTaskbar = $false
        $window.WindowStartupLocation = 'Manual'
        $window.Left = -30000
        $window.Top = -30000
        $window.Width = 220
        $window.Height = 90
        $box = [Windows.Controls.CheckBox]::new()
        $box.Content = 'Fixture checkbox'
        [Windows.Automation.AutomationProperties]::SetAutomationId($box, 'fixtureCheck')
        $window.Content = $box
        $window.Show()
        $state.Handle = ([Windows.Interop.WindowInteropHelper]::new($window)).Handle
        $state.Dispatcher = $window.Dispatcher
        $state.Ready.Set()
        [Windows.Threading.Dispatcher]::Run()
    } finally { $state.Ready.Set() }
})
$job = $ui.BeginInvoke()
try {
    if (!$state.Ready.Wait(5000) -or !$state.Handle) { throw 'Fixture window unavailable' }
    $root = [Windows.Automation.AutomationElement]::FromHandle($state.Handle)
    if ($root.Current.ProcessId -ne $PID) { throw 'Unexpected fixture process' }
    $filter = [Windows.Automation.PropertyCondition]::new(
        [Windows.Automation.AutomationElement]::AutomationIdProperty, 'fixtureCheck')
    $control = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $filter)
    if (!$control -or $control.Current.ProcessId -ne $PID) { throw 'Fixture checkbox unavailable' }
    $toggle = $control.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern)
    function Read-Checked {
        $value = $toggle.Current.ToggleState
        if ($value -eq 'Indeterminate') { throw 'Unexpected checkbox state' }
        return ($value -eq 'On')
    }
    $before = Read-Checked
    $result = @{ before = $before }
    if ($Action -eq 'probeToggle') {
        try {
            $toggle.Toggle()
            $result.changed = Read-Checked
            if ($result.changed -eq $before) { throw 'Toggle was ineffective' }
        } finally {
            if ((Read-Checked) -ne $before) { $toggle.Toggle() }
        }
    }
    $result.after = Read-Checked
    if ($result.after -ne $before) { throw 'Fixture restoration failed' }
    $result | ConvertTo-Json -Compress
} finally {
    if ($state.Dispatcher) { $state.Dispatcher.BeginInvokeShutdown('Send') }
    if ($job.AsyncWaitHandle.WaitOne(3000)) { $ui.EndInvoke($job) }
    $ui.Dispose()
    $space.Dispose()
    $state.Ready.Dispose()
}
