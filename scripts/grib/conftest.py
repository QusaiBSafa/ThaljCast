"""Make the flat modules in this folder importable from any working directory (the scripts are run as plain
files, not as a package)."""
import sys
from pathlib import Path

HERE = str(Path(__file__).resolve().parent)
if HERE not in sys.path:
    sys.path.insert(0, HERE)
