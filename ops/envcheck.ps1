# Prints only variable NAMES and whether each has a value. Never prints a value.
Get-ChildItem Env: |
  Where-Object { $_.Name -match 'tirion|omega|anthropic|claude|provider|base_model|api' } |
  ForEach-Object { '{0,-40} {1}' -f $_.Name, $(if ($_.Value) { 'set' } else { 'EMPTY' }) }
Write-Output '--- tirion providers (status only) ---'
tirion providers list 2>&1 | Select-String -Pattern 'anthropic|claude_code|ollama|openai ' | ForEach-Object { $_.Line.Substring(0, [Math]::Min(60, $_.Line.Length)) }
