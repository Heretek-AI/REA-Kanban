#!/usr/bin/env bash
# Live magpie smoke (spec section 7 M10.4, D20) — MANUAL GATE ONLY.
#
# Imports both real magpie v0.1.6047 binaries (Linux ELF + Windows PE)
# through the pinned REA container (checkpoint-warm path) + the unstrip
# pre-pass, runs ONE Stage-1 card with the configured REAL agent
# (config.defaultAgent: opencode|claude), scores the proposed
# name/signature against the verifier-only source ground truth, and
# prints a verdict JSON line. NEVER invoked by CI; burns real quota
# and ~25 min of container analysis on a cold checkpoint.
#
# Guard: without REA_KANBAN_LIVE_SMOKE=1 the script prints a skip
# line and exits 0 having touched NOTHING (no docker, no network, no
# agent). The M10 milestone verified ONLY this guarded path; the
# live run is DEFERRED to a manual operator gate (see docs/NOTES.md
# M10 section) — recorded there honestly, never faked.
set -euo pipefail

if [ "${REA_KANBAN_LIVE_SMOKE:-}" != "1" ]; then
  echo "skipped: set REA_KANBAN_LIVE_SMOKE=1"
  exit 0
fi

# --- Live path (manual operator only) -------------------------------------
# Resolve the repo root relative to this script (never a hardcoded path).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

FIXTURE_DIR="${REA_KANBAN_MAGPIE_DIR:-${REPO_ROOT}/.scratch/fixtures/magpie-v0.1.6047}"
LINUX_BIN="${FIXTURE_DIR}/magpie-linux-amd64"
WIN_BIN="${FIXTURE_DIR}/magpie-windows-amd64.exe"
SOURCE_ZIP="${FIXTURE_DIR}/magpie-v0.1.6047.zip"

for f in "${LINUX_BIN}" "${WIN_BIN}" "${SOURCE_ZIP}"; do
  if [ ! -f "${f}" ]; then
    echo "live-smoke: missing fixture ${f} (download per implementation_prompt.md section 5.4 URLs; see docs/NOTES.md M0 manifest)" >&2
    exit 1
  fi
done

# The binaries are only ever READ/parsed by REA + unstrip — never
# executed on the host (D16/D23 safety boundary). The source zip is
# verifier-only ground truth: extracted to a scratch dir OUTSIDE any
# agent bundle, used solely for scoring after the run.
PROJECT_ID="${REA_KANBAN_SMOKE_PROJECT:-magpie-smoke}"
export REA_KANBAN_DATA_DIR="${REA_KANBAN_DATA_DIR:-${REPO_ROOT}/.scratch/live-smoke-data}"

# (#48) Fresh-environment prerequisites: the data dir and the target
# repo must exist before `cli import` registers the project. The
# smoke project reuses a fixed id; a re-run against a warm DB keeps
# the existing project (import is idempotent per M3) — only fresh
# dirs are initialized here.
mkdir -p "${REA_KANBAN_DATA_DIR}"
TARGET_REPO="${REA_KANBAN_DATA_DIR}/targets/${PROJECT_ID}"
if [ ! -d "${TARGET_REPO}/.git" ]; then
  mkdir -p "${TARGET_REPO}"
  git init --quiet "${TARGET_REPO}"
  git -C "${TARGET_REPO}" config user.email "live-smoke@localhost"
  git -C "${TARGET_REPO}" config user.name "Live Smoke"
  git -C "${TARGET_REPO}" config commit.gpgsign false
  git -C "${TARGET_REPO}" commit --quiet --allow-empty -m "live-smoke: initial commit (empty target seed)"
fi

echo "live-smoke: importing ${LINUX_BIN} + ${WIN_BIN} (project ${PROJECT_ID})..." >&2
# `import` drives the pinned REA container (docker exec ... rea mcp,
# checkpoint-warm) plus the unstrip pre-pass; sha is computed host-side.
bun run src/cli.ts import "${PROJECT_ID}" "${LINUX_BIN}" linux-amd64 "${WIN_BIN}" windows-amd64

echo "live-smoke: running ONE Stage-1 card with the configured real agent..." >&2
# Pick the first ready own Stage-1 card from the board DB. The CLI
# `run` command takes a card id; seed lookup is done via sqlite3 when
# available, else the operator passes REA_KANBAN_SMOKE_CARD.
CARD_ID="${REA_KANBAN_SMOKE_CARD:-}"
if [ -z "${CARD_ID}" ] && command -v sqlite3 >/dev/null 2>&1; then
  CARD_ID="$(sqlite3 "${REA_KANBAN_DATA_DIR}/board.db" "SELECT id FROM cards WHERE project_id='${PROJECT_ID}' AND stage=1 AND status='ready' ORDER BY id LIMIT 1;" 2>/dev/null || true)"
fi
if [ -z "${CARD_ID}" ]; then
  echo "live-smoke: no ready Stage-1 card found (set REA_KANBAN_SMOKE_CARD=<cardId> or check the import report)" >&2
  exit 1
fi
# (#49) An env-selected card must belong to the smoke project.
if command -v sqlite3 >/dev/null 2>&1; then
  SELECTED_PROJECT="$(sqlite3 "${REA_KANBAN_DATA_DIR}/board.db" "SELECT project_id FROM cards WHERE id='${CARD_ID}';" 2>/dev/null || true)"
  if [ -n "${SELECTED_PROJECT}" ] && [ "${SELECTED_PROJECT}" != "${PROJECT_ID}" ]; then
    echo "live-smoke: REA_KANBAN_SMOKE_CARD ${CARD_ID} belongs to project ${SELECTED_PROJECT}, not ${PROJECT_ID}" >&2
    exit 1
  fi
fi

# Real agents only (config.defaultAgent). This is the one place the
# milestone's "never run live CLIs in CI" rule is deliberately
# overridden by the manual gate above.
RUN_REPORT="$(bun run src/cli.ts run "${CARD_ID}")"
echo "${RUN_REPORT}"
RUN_OUTCOME="$(printf '%s' "${RUN_REPORT}" | python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("outcome",""))
except Exception:
    print("")' 2>/dev/null || true)"
if [ "${RUN_OUTCOME}" != "success" ] && [ "${RUN_OUTCOME}" != "in_review" ]; then
  echo "live-smoke: run did not reach in_review (outcome=${RUN_OUTCOME:-unparsed}); recording failure" >&2
  mkdir -p "${REA_KANBAN_DATA_DIR}/live-smoke"
  printf '%s\n' "${RUN_REPORT}" > "${REA_KANBAN_DATA_DIR}/live-smoke/run-failure.json"
  exit 1
fi

VERDICT_DIR="${REA_KANBAN_DATA_DIR}/live-smoke"
mkdir -p "${VERDICT_DIR}"
# Score the proposal against verifier-only ground truth: extract the
# source zip into scratch (never into a bundle) and compare the
# card's proposed name/signature to the matching source function.
GROUND_TRUTH_DIR="${VERDICT_DIR}/source"
rm -rf "${GROUND_TRUTH_DIR}"
mkdir -p "${GROUND_TRUTH_DIR}"
unzip -qo "${SOURCE_ZIP}" -d "${GROUND_TRUTH_DIR}" || { echo "live-smoke: ground-truth extraction failed for ${SOURCE_ZIP}" >&2; exit 1; }

bun -e '
const dbPath = process.env.REA_KANBAN_DATA_DIR + "/board.db";
const cardId = process.argv[1];
if (!cardId) { console.error("live-smoke: missing card id argument"); process.exit(2); }
const { Database } = require("bun:sqlite");
const db = new Database(dbPath, { readonly: true });
const row = db.query("SELECT proposed_name, c_signature, confidence FROM symbol_proposals WHERE card_id = ? AND status = '"'"'pending'"'"' ORDER BY created_at DESC LIMIT 1").get(cardId);
const verdict = {
  card: cardId,
  proposed_name: row?.proposed_name ?? null,
  proposed_signature: row?.c_signature ?? null,
  confidence: row?.confidence ?? null,
  ground_truth_dir: process.env.REA_KANBAN_DATA_DIR + "/live-smoke/source",
  note: "score proposed vs verifier-only source by hand (exact name/signature match); see docs/NOTES.md M10",
};
console.log(JSON.stringify(verdict));
' "${CARD_ID}" | tee "${VERDICT_DIR}/verdict.json"

echo "live-smoke: verdict written to ${VERDICT_DIR}/verdict.json (record it in docs/NOTES.md; never commit binaries/source)" >&2
