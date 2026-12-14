$python = Join-Path $PSScriptRoot '../.venv/Scripts/python.exe'; if (!(Test-Path $python)) { $python = (Get-Command python -ErrorAction Stop).Source }
$miner = Join-Path $PSScriptRoot '../examples/custom_miner_template.py'; & $python $miner --self-test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& $python $miner --serve --port 8104 @args; exit $LASTEXITCODE
