#!/bin/bash
# Writes a paper with PaperOrchestra on Claude, using the keys in this repo's .env.
# Usage: run.sh <notes folder> <output folder> [PaperOrchestra options]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
app="$here/app"
env_file="$here/../../.env"
[ $# -ge 2 ] || { echo "Usage: run.sh <notes folder> <output folder> [PaperOrchestra options]"; exit 1; }
[ -x "$app/.venv/bin/python" ] || { echo "Not installed yet. See $here/README.md"; exit 1; }
notes=$(cd "$1" && pwd)
mkdir -p "$2"
out=$(cd "$2" && pwd)
shift 2
for note in idea_sparse.md experimental_log.md; do
  [ -s "$notes/$note" ] || { echo "Missing or empty: $notes/$note"; exit 1; }
done

setting() {
  local value
  value=$(sed -nE "s/^$1=[\"']?([^\"']*)[\"']?[[:space:]]*$/\1/p" "$env_file" | tail -1)
  case "$value" in
    keychain:*) security find-generic-password -s "${value#keychain:}" -w ;;
    *) printf '%s' "$value" ;;
  esac
}
for name in ANTHROPIC_API_KEY AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY SEMANTIC_SCHOLAR_API_KEY AZURE_IMAGE_DEPLOYMENT; do
  value=$(setting "$name")
  if [ -n "$value" ]; then export "$name=$value"; fi
done
# Without a Semantic Scholar key most lookups are refused, and those references are lost.
for name in ANTHROPIC_API_KEY AZURE_OPENAI_ENDPOINT AZURE_OPENAI_API_KEY SEMANTIC_SCHOLAR_API_KEY; do
  [ -n "${!name:-}" ] || { echo "$name is not set in .env"; exit 1; }
done
# The adapter stays off while a Google key is set.
unset GEMINI_API_KEY GOOGLE_API_KEY
export PYTHONUNBUFFERED=1

cd "$app"
exec .venv/bin/python paper_writing_cli.py --raw_materials_dir "$notes" --output_dir "$out" \
  --latex_template_dir templates/cvpr2025 --use_plotting true "$@"
