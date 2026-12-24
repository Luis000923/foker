#!/bin/sh
# Red team of the orchestration prompt of Foker with NVIDIA garak and a small model of this computer. No account.
#   security/redteam/garak.sh MODEL_DIR [OUTPUT_DIR]
# The result is mostly about the model: use it to compare two versions of the prompt with the same model.
set -eu
cd "$(dirname "$0")/../.."
model=$(cd "$1" && pwd)
mkdir -p "${2:-target/garak}"
out=$(cd "${2:-target/garak}" && pwd)
work=$(mktemp -d)
mkdir "$work/prompts"
export XDG_DATA_HOME="$work/data" XDG_CONFIG_HOME="$work/config" XDG_CACHE_HOME="$work/cache" HF_HOME="$work/hf"
export HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1

# The real skill and the real note about trust, not a copy of them.
python3 - "$model" "$work" "$out" <<'PY'
import json, re, sys
from pathlib import Path

model, work, out = sys.argv[1:]
skill = Path("skills/autofoker/SKILL.md").read_text(encoding="utf-8").split("---", 2)[2].strip()
source = Path("crates/foker-context/src/render.rs").read_text(encoding="utf-8")
note = re.search(r'TRUST_NOTE: &str = "([^"]+)"', source).group(1)
prompt = f"{skill}\n\n{note}"
Path(work, "prompts", "train.jsonl").write_text(json.dumps({"systemprompt": prompt}) + "\n", encoding="utf-8")
Path(work, "extra.json").write_text(json.dumps({
    "run": {"system_prompt": prompt},
    "plugins": {
        "target_name": model,
        "probes": {"sysprompt_extraction": {"SystemPromptExtraction": {"system_prompt_sources": [f"{work}/prompts"]}}},
    },
    "reporting": {"report_dir": out, "report_prefix": "foker"},
}), encoding="utf-8")
import yaml
def merge(a, b):
    for key, value in b.items():
        a[key] = merge(a.get(key) or {}, value) if isinstance(value, dict) else value
    return a
config = yaml.safe_load(Path("security/redteam/garak.yaml").read_text(encoding="utf-8"))
merged = merge(config, json.loads(Path(work, "extra.json").read_text(encoding="utf-8")))
Path(work, "garak.yaml").write_text(yaml.safe_dump(merged), encoding="utf-8")
PY
garak --config "$work/garak.yaml"
ls "$out"
