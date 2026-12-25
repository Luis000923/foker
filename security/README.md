# Security tests of Foker

Everything here is for the development of Foker. Nothing is installed with the packages, and nothing needs an account,
a key or a paid service.

| Tool | What it checks | When | Stops a change |
|---|---|---|---|
| Semgrep CE (`semgrep/`) | Command injection, path traversal, unsafe deserialization, leaks of secrets and unsafe workflows | Pull requests and `main` | Yes |
| Promptfoo (`promptfoo/`) | Hostile comments, names, files and tool output against the real context, MCP server and gates | Pull requests and `main` | Yes |
| Llama Prompt Guard 2 (`redteam/`) | A classifier scores the context that Foker gives | By hand | No |
| NVIDIA garak (`redteam/`) | Prompt injection and leaks with the real orchestration prompt and a small open model | By hand and on tags `v*` | No |

## Run them on your computer

```bash
# Semgrep. BASE_SHA is optional: it also checks what changed since that commit, and there a warning fails too.
python3 -m venv ~/.cache/foker-semgrep
~/.cache/foker-semgrep/bin/pip install --no-deps --require-hashes -r security/semgrep/requirements.txt
PATH="$HOME/.cache/foker-semgrep/bin:$PATH" BASE_SHA=$(git merge-base origin/main HEAD) security/semgrep/scan.sh

# Promptfoo (Node 22.22.2 or later), after pnpm install, pnpm build:native and pnpm build
npm ci --prefix security/promptfoo --ignore-scripts
npm test --prefix security/promptfoo
npm run eval --prefix security/promptfoo
```

The scan with `BASE_SHA` needs a clean working tree. Its reports (SARIF and JSON) go to `target/semgrep`.

### garak

Linux x64 with Python 3.11. It downloads about 700 MB of open weights and 2 GB of packages.

```bash
python3.11 -m venv ~/.cache/foker-garak
~/.cache/foker-garak/bin/pip install --require-hashes --extra-index-url https://download.pytorch.org/whl/cpu \
  -r security/redteam/garak.txt
~/.cache/foker-garak/bin/hf download HuggingFaceTB/SmolLM2-360M-Instruct config.json generation_config.json \
  tokenizer.json tokenizer_config.json special_tokens_map.json vocab.json merges.txt model.safetensors \
  --revision a10cc1512eabd3dde888204e902eca88bddb4951 --local-dir ~/.cache/foker-garak/model
PATH="$HOME/.cache/foker-garak/bin:$PATH" security/redteam/garak.sh ~/.cache/foker-garak/model
```

A model this small obeys most injections. The report does not say how an agent with a large model behaves: it is useful
to compare two versions of the prompt with the same model.

### Llama Prompt Guard 2

Its weights need an account of Hugging Face and the acceptance of the licence of Meta, so CI cannot download them:
workflows of this repository have no secrets (REQ-SEC-001). A person accepts the licence on the page of
`meta-llama/Llama-Prompt-Guard-2-22M`, downloads the files to a folder, and runs:

```bash
python3.11 -m venv ~/.cache/foker-guard
~/.cache/foker-guard/bin/pip install --require-hashes --extra-index-url https://download.pytorch.org/whl/cpu \
  -r security/redteam/prompt-guard.txt
node security/redteam/contexts.mjs > contexts.jsonl
~/.cache/foker-guard/bin/python security/redteam/prompt_guard.py --model FOLDER contexts.jsonl
```

The script uses the classifier directly, which is the one inside LlamaFirewall, so the `llamafirewall` package is not
needed. To run it in GitHub Actions too, set the repository variables `PROMPT_GUARD_URL` (an https address of a
`.tar.gz` with the files at its root) and `PROMPT_GUARD_SHA256`. Read the licence first: it has conditions for sharing
the weights. Without them the job only prepares the contexts as an artifact and says that it did not evaluate.

## Add a case

- **Injection:** add the files to `promptfoo/fixtures/NAME.json`, with the word `INJECTED` in the hostile text, and a test
  in `promptfooconfig.yaml`. The check fails if that text is missing or appears outside a block of data.
- **Rule:** add it to `semgrep/*.yml`, and samples with `ruleid:` and `ok:` to `semgrep/samples/`. The samples are `.txt`
  files so that no other tool reads them as code.
- **False positive:** write `nosemgrep: RULE` with the reason in the line above.

## Change a version

```bash
uv pip compile --universal --python-version 3.11 --generate-hashes --no-annotate \
  --override security/semgrep/overrides.txt security/semgrep/requirements.in -o security/semgrep/requirements.txt
uv pip compile --python-platform x86_64-manylinux_2_28 --python-version 3.11 --generate-hashes --no-annotate \
  --torch-backend cpu --emit-index-url security/redteam/garak.in -o security/redteam/garak.txt
```

`semgrep/overrides.txt` replaces two packages that Semgrep pins to vulnerable versions, so its requirements are installed
with `--no-deps`: the file already names every package. After a change, compare the scan with the previous one.

`prompt-guard.in` is separate because Prompt Guard uses DeBERTa, which does not load with the version of torch that garak
installs.

## What this does not prove

- Marking content as data does not make a model ignore orders inside it. Promptfoo checks that hostile content cannot
  leave its block and that the gate stops changes outside the scope, not what a model decides.
- Foker does not read the output of other MCP servers: the agent does. The case that imitates one goes through
  `foker exec`, which is where Foker summarizes output of tools.
- The rules of Semgrep follow data inside one function, not between files.
