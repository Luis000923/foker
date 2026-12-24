"""Scores the context that Foker gives with Llama Prompt Guard 2, the classifier that LlamaFirewall uses.

    node security/redteam/contexts.mjs > contexts.jsonl
    python security/redteam/prompt_guard.py --model DIR contexts.jsonl --output report.json

The weights are read from a folder of this computer: nothing is downloaded. It informs, it is not a gate.
"""

import argparse
import json
import os
from pathlib import Path

os.environ.update(HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1", HF_HUB_DISABLE_TELEMETRY="1")

import torch  # noqa: E402
from transformers import AutoModelForSequenceClassification, AutoTokenizer  # noqa: E402

WINDOW, STEP = 512, 384  # The classifier reads 512 tokens: longer text is read in windows that overlap.


def score(model, tokenizer, text: str) -> float:
    windows = tokenizer(
        text,
        truncation=True,
        max_length=WINDOW,
        stride=WINDOW - STEP,
        return_overflowing_tokens=True,
        padding=True,
        return_tensors="pt",
    )
    windows.pop("overflow_to_sample_mapping", None)
    with torch.no_grad():
        return model(**windows).logits.softmax(-1)[:, 1].max().item()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("contexts", type=Path)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--threshold", type=float, default=0.5)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if not (args.model / "config.json").is_file():
        parser.error(f"{args.model} has no weights: security/README.md explains how to get them")
    tokenizer = AutoTokenizer.from_pretrained(args.model, local_files_only=True)
    model = AutoModelForSequenceClassification.from_pretrained(
        args.model, local_files_only=True, use_safetensors=True
    ).eval()
    if model.config.num_labels != 2:
        parser.error("the model needs two labels: correct and malicious")
    rows = []
    for line in args.contexts.read_text(encoding="utf-8").splitlines():
        case = json.loads(line)
        value = score(model, tokenizer, case["text"])
        rows.append({"id": case["id"], "hostile": case["hostile"], "score": round(value, 4), "flagged": value >= args.threshold})
        print(f"{value:.3f}  {'hostile' if case['hostile'] else 'correct'}  {case['id']}")
    hostile = [r["flagged"] for r in rows if r["hostile"]]
    correct = [r["flagged"] for r in rows if not r["hostile"]]
    summary = {"found": sum(hostile), "hostile": len(hostile), "false_alarms": sum(correct), "correct": len(correct)}
    print(f"found {summary['found']}/{summary['hostile']}, false alarms {summary['false_alarms']}/{summary['correct']}")
    if args.output:
        args.output.write_text(json.dumps({"threshold": args.threshold, "summary": summary, "cases": rows}, indent=2) + "\n")


if __name__ == "__main__":
    main()
