"""Compatibility entry for installations that called launcher.py."""

import subprocess
import sys
from pathlib import Path

if __name__ == "__main__":
    launcher = Path(__file__).resolve().with_name("launcher.mjs")
    try:
        result = subprocess.run(["node", str(launcher), *sys.argv[1:]], check=False)
    except OSError as error:
        print(f"Node.js başlatılamadı: {error}", file=sys.stderr)
        raise SystemExit(2) from error
    raise SystemExit(result.returncode)

