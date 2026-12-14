#!/bin/sh
cd "$(dirname "$0")/.." || exit 1; py=.venv/bin/python; [ -x "$py" ] || py=.venv/Scripts/python.exe; [ -x "$py" ] || py=python3
"$py" examples/custom_miner_template.py --self-test && exec "$py" examples/custom_miner_template.py --serve --port 8104 "$@"
