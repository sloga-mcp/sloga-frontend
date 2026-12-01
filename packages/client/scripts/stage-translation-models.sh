#!/bin/bash
#
# Stage the on-device translation models for the web host, and pin them in the
# client's pack manifest.
#
#   bash packages/client/scripts/stage-translation-models.sh           # stage
#   bash packages/client/scripts/stage-translation-models.sh --check   # verify
#
# The models are Mozilla's Firefox Translations models (MPL-2.0). The client
# never talks to Mozilla: it downloads a language pack from our own host and
# refuses any file whose size or SHA-256 is not the one compiled into
# `packManifest.ts`. So this script is the only place where upstream bytes are
# turned into pins, and it is deliberately suspicious of everything it reads.
#
# Staging does this, one file at a time:
#   1. Reads the registry and picks, for each direction, the single
#      `base-memory` entry marked `Release`. No entry, two entries, another
#      file set or another path layout all stop the run. Guessing here would
#      pin a model nobody chose.
#   2. Downloads the three `.gz` files of the direction into the cache
#      directory, or reuses a cached copy. Either way the file must match the
#      size and MD5 the bucket reports for the object and must be a sound gzip
#      stream.
#   3. Decodes it and compares the result with the registry's size and SHA-256
#      where the registry lists them. Today that is the model file only, which
#      is why the shortlist and vocabulary lean on the bucket's MD5 in step 2.
#   4. Writes the decoded file into `<stage>/<version>/` under a name carrying
#      the first 12 hex digits of its own SHA-256, next to a `.gz` sidecar for
#      the web server to send to browsers that accept gzip.
#   5. Writes `PROVENANCE` there and regenerates `packManifest.ts`.
#
# A staged version is immutable. If upstream publishes a new model, the names
# change, and this script refuses to mix them into a version that is already
# staged: builds in the field still ask for the old names. Stage the new set
# under a new TRANSLATION_PACK_VERSION instead.
#
# `--check` needs no network. It rebuilds the manifest from the bytes in the
# staging tree and fails unless that equals the committed file exactly, so it
# catches a damaged file, a missing or stale sidecar, a stray file and a
# hand-edited manifest alike.
#
# The models are about 150MB and must never be committed: the staging tree and
# the cache are refused if they sit inside this repository.
#
# Environment (all optional):
#   TRANSLATION_PACK_VERSION    version directory and manifest version (v1)
#   TRANSLATION_PACK_BASE_URL   manifest baseUrl, must end with "/"
#   TRANSLATION_STAGE_DIR       staging root (/home/mcp/translate-models-stage)
#   TRANSLATION_CACHE_DIR       where the downloaded .gz files are kept
#   TRANSLATION_MANIFEST        manifest to write, or to compare in --check
#   TRANSLATION_REGISTRY_URL    where the registry is fetched from
#   TRANSLATION_REGISTRY_FILE   use this local registry copy instead of fetching
#   TRANSLATION_BUCKET_URL      the bucket the registry is expected to name
#
set -euo pipefail
shopt -s nullglob

usage() {
  echo "usage: $0 [--check]" >&2
  exit 2
}

MODE=stage
[ "$#" -le 1 ] || usage
case "${1:-}" in
  "") ;;
  --check) MODE=check ;;
  *) usage ;;
esac

die() {
  echo "ERROR: $*" >&2
  exit 1
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUCKET_DEFAULT="https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data"

VERSION="${TRANSLATION_PACK_VERSION:-v1}"
BASE_URL="${TRANSLATION_PACK_BASE_URL:-https://app.sloga.gg/translate-models/}"
STAGE_ROOT="${TRANSLATION_STAGE_DIR:-/home/mcp/translate-models-stage}"
CACHE_DIR="${TRANSLATION_CACHE_DIR:-/home/mcp/translate-probe/dl/models}"
MANIFEST="${TRANSLATION_MANIFEST:-$SCRIPT_DIR/../components/common/lib/deviceTranslation/packManifest.ts}"
BUCKET_URL="${TRANSLATION_BUCKET_URL:-$BUCKET_DEFAULT}"
REGISTRY_URL="${TRANSLATION_REGISTRY_URL:-$BUCKET_URL/db/models.json}"
REGISTRY_FILE="${TRANSLATION_REGISTRY_FILE:-}"

# Every language pairs with the pivot in both directions. Spanish <-> Portuguese
# has no model of its own; the client runs two hops through the pivot.
PIVOT=en
PACK_LANGS=(es pt)
KINDS=(model lex vocab)

# Both values are written into TypeScript source and into paths, so they are
# held to a shape that cannot break out of either.
[[ "$VERSION" =~ ^[a-z0-9][a-z0-9._-]*$ ]] ||
  die "TRANSLATION_PACK_VERSION '$VERSION' is not a plain version name"
[[ "$BASE_URL" =~ ^https://[A-Za-z0-9._/-]+/$ ]] ||
  die "TRANSLATION_PACK_BASE_URL must be an https URL ending with '/'"

DEST="$STAGE_ROOT/$VERSION"

# The models must stay out of git. A path inside this repository is refused
# before anything is written to it.
REPO_ROOT="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
refuse_inside_repo() {
  [ -n "$REPO_ROOT" ] || return 0
  local resolved root
  resolved="$(realpath -m "$1")"
  root="$(realpath -m "$REPO_ROOT")"
  case "$resolved/" in
    "$root"/*) die "$2 ($1) is inside the repository; models never enter git" ;;
  esac
}

sha256_of() {
  sha256sum "$1" | cut -d' ' -f1
}

size_of() {
  stat -c %s "$1"
}

declare -A REC_NAME REC_BYTES REC_SHA REC_SIDE_BYTES REC_SOURCE_BYTES EXPECTED

# Prints the manifest for the files recorded in REC_*. The layout is the one
# the formatter produces, and the order is fixed (languages, then the direction
# into the pivot before the one out of it, then model, shortlist, vocabulary),
# so the same staged bytes always give the same file.
render_manifest() {
  local lang pair from to kind key
  cat <<'EOF'
// Generated by packages/client/scripts/stage-translation-models.sh from the
// staged model files. Do not edit by hand: re-run the script, and check a
// staging tree against this file with its `--check` mode.
//
// `bytes` and `sha256` describe the decoded file, which is what the pack
// store hashes before it trusts a download. Each name carries the first 12
// hex digits of that hash, so a changed model can never be served under a
// name that an older build still accepts.
import type { PackManifest } from "./protocol";

export const PACK_MANIFEST: PackManifest = {
EOF
  printf '  version: "%s",\n' "$VERSION"
  printf '  baseUrl: "%s",\n' "$BASE_URL"
  printf '  packs: [\n'
  for lang in "${PACK_LANGS[@]}"; do
    printf '    {\n'
    printf '      lang: "%s",\n' "$lang"
    printf '      directions: [\n'
    for pair in "$lang-$PIVOT" "$PIVOT-$lang"; do
      from="${pair%-*}"
      to="${pair#*-}"
      printf '        {\n'
      printf '          from: "%s",\n' "$from"
      printf '          to: "%s",\n' "$to"
      printf '          files: [\n'
      for kind in "${KINDS[@]}"; do
        key="$from-$to-$kind"
        printf '            {\n'
        printf '              kind: "%s",\n' "$kind"
        printf '              name: "%s",\n' "${REC_NAME[$key]}"
        printf '              bytes: %s,\n' "${REC_BYTES[$key]}"
        printf '              sha256:\n'
        printf '                "%s",\n' "${REC_SHA[$key]}"
        printf '            },\n'
      done
      printf '          ],\n'
      printf '        },\n'
    done
    printf '      ],\n'
    printf '    },\n'
  done
  printf '  ],\n'
  printf '};\n'
}

# Prints every entry of the version directory that is not an expected file,
# its sidecar, or PROVENANCE. Dotfiles count: the web server would serve them.
stray_entries() {
  local entry base
  for entry in "$DEST"/* "$DEST"/.[!.]*; do
    base="${entry##*/}"
    [ "$base" = PROVENANCE ] && continue
    [ -n "${EXPECTED[$base]:-}" ] && continue
    echo "$base"
  done
}

print_summary() {
  local lang pair from to kind key decoded side
  echo "==> manifest files"
  printf '  %-32s %10s  %s\n' "name" "bytes" "sha256"
  for lang in "${PACK_LANGS[@]}"; do
    decoded=0
    side=0
    for pair in "$lang-$PIVOT" "$PIVOT-$lang"; do
      from="${pair%-*}"
      to="${pair#*-}"
      for kind in "${KINDS[@]}"; do
        key="$from-$to-$kind"
        printf '  %-32s %10s  %s\n' "${REC_NAME[$key]}" "${REC_BYTES[$key]}" "${REC_SHA[$key]:0:12}"
        decoded=$((decoded + REC_BYTES[$key]))
        side=$((side + REC_SIDE_BYTES[$key]))
      done
    done
    printf '  pack %-27s %10s  decoded, %s gzipped\n' "$lang" "$decoded" "$side"
  done
}

# ---------------------------------------------------------------------------
# --check: the staging tree against the committed manifest, read-only.
# ---------------------------------------------------------------------------
if [ "$MODE" = check ]; then
  FAILED=0
  differs() {
    echo "DIFFERS: $*" >&2
    FAILED=1
  }

  [ -d "$DEST" ] || die "no staging tree at $DEST"
  [ -f "$MANIFEST" ] || die "no manifest at $MANIFEST"

  complete=1
  for lang in "${PACK_LANGS[@]}"; do
    for pair in "$lang-$PIVOT" "$PIVOT-$lang"; do
      from="${pair%-*}"
      to="${pair#*-}"
      for kind in "${KINDS[@]}"; do
        key="$from-$to-$kind"
        matches=("$DEST/$from$to.$kind."*.bin)
        if [ "${#matches[@]}" -ne 1 ]; then
          differs "$pair $kind: expected exactly one staged file, found ${#matches[@]}"
          complete=0
          continue
        fi
        file="${matches[0]}"
        name="${file##*/}"
        bytes="$(size_of "$file")"
        sha="$(sha256_of "$file")"
        REC_NAME[$key]="$name"
        REC_BYTES[$key]="$bytes"
        REC_SHA[$key]="$sha"
        REC_SIDE_BYTES[$key]=0
        EXPECTED[$name]=1
        EXPECTED[$name.gz]=1

        # The name is a promise about the content. A file that no longer
        # hashes to its own name was damaged or swapped after staging.
        if [ "$name" != "$from$to.$kind.${sha:0:12}.bin" ]; then
          differs "$name: content hashes to ${sha:0:12}, not to the hash in its name"
        fi

        side="$file.gz"
        if [ ! -f "$side" ]; then
          differs "$name.gz: sidecar missing"
        else
          REC_SIDE_BYTES[$key]="$(size_of "$side")"
          side_sha="$(gzip -dc "$side" 2>/dev/null | sha256sum | cut -d' ' -f1)" || side_sha=""
          if [ "$side_sha" != "$sha" ]; then
            differs "$name.gz: sidecar does not decode to the staged file"
          fi
        fi

        if [ ! -f "$DEST/PROVENANCE" ]; then
          :
        elif ! grep -Fqx "sha256: $sha" "$DEST/PROVENANCE"; then
          differs "$name: PROVENANCE has no entry with its SHA-256"
        fi
      done
    done
  done

  [ -f "$DEST/PROVENANCE" ] || differs "PROVENANCE missing"

  while IFS= read -r stray; do
    [ -n "$stray" ] || continue
    differs "$stray: not a file this version should hold"
  done < <(stray_entries)

  if [ "$complete" -eq 1 ]; then
    if ! diff <(render_manifest) "$MANIFEST" >&2; then
      differs "the manifest built from $DEST is not $MANIFEST"
    fi
  fi

  if [ "$FAILED" -ne 0 ]; then
    echo "check FAILED: $DEST does not match $MANIFEST" >&2
    exit 1
  fi
  print_summary
  echo "check passed: $DEST matches $MANIFEST"
  exit 0
fi

# ---------------------------------------------------------------------------
# Staging.
# ---------------------------------------------------------------------------
for tool in curl gzip sha256sum md5sum base64 od python3 realpath; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

refuse_inside_repo "$STAGE_ROOT" "the staging tree"
refuse_inside_repo "$CACHE_DIR" "the download cache"

# No redirects are followed and nothing but https is spoken: a redirect to
# another host is a surprise, and surprises stop the run. The user agent is
# the bare tool name; these requests carry nothing about who is asking.
CURL=(curl --fail --silent --show-error --proto "=https" --tlsv1.2
  --user-agent curl --retry 3 --retry-delay 2 --connect-timeout 30)

SMALL_TMP="$(mktemp -d)"
WORK=""
cleanup() {
  rm -rf "$SMALL_TMP"
  if [ -n "$WORK" ]; then
    rm -rf "$WORK"
  fi
}
trap cleanup EXIT

# --- 1. the registry ---------------------------------------------------------
if [ -n "$REGISTRY_FILE" ]; then
  [ -f "$REGISTRY_FILE" ] || die "TRANSLATION_REGISTRY_FILE $REGISTRY_FILE does not exist"
  REGISTRY="$REGISTRY_FILE"
  REGISTRY_ORIGIN="$REGISTRY_FILE (local copy)"
  echo "==> registry: $REGISTRY_FILE"
else
  REGISTRY="$SMALL_TMP/models.json"
  REGISTRY_ORIGIN="$REGISTRY_URL"
  echo "==> registry: $REGISTRY_URL"
  "${CURL[@]}" --max-time 120 --output "$REGISTRY" "$REGISTRY_URL" ||
    die "could not fetch the registry"
fi

DIRECTIONS=()
for lang in "${PACK_LANGS[@]}"; do
  DIRECTIONS+=("$lang-$PIVOT" "$PIVOT-$lang")
done

# Prints one `generated` line and one `file` line per (direction, kind), tab
# separated, or fails. Registry paths become URLs and cache file names, so a
# path is only accepted in the exact layout and with the exact file name this
# script expects for that direction.
resolve_registry() {
  python3 - "$REGISTRY" "$BUCKET_URL" "${DIRECTIONS[@]}" <<'PY'
import json
import re
import sys

path, bucket, directions = sys.argv[1], sys.argv[2], sys.argv[3:]


def die(message):
    sys.stderr.write("ERROR: registry: %s\n" % message)
    sys.exit(1)


try:
    with open(path, encoding="utf-8") as handle:
        registry = json.load(handle)
except (OSError, ValueError) as error:
    die("unreadable (%s)" % type(error).__name__)

if not isinstance(registry, dict) or not isinstance(registry.get("models"), dict):
    die("unexpected top-level shape")
if registry.get("baseUrl") != bucket:
    die("baseUrl is not the expected bucket %s" % bucket)

generated = registry.get("generated")
if not isinstance(generated, str) or not re.fullmatch(r"[0-9A-Za-z:.+-]{1,40}", generated):
    generated = "unknown"
print("generated\t%s" % generated)

KINDS = (
    ("model", "model", "model.%s.intgemm.alphas.bin.gz"),
    ("lex", "lexicalShortlist", "lex.50.50.%s.s2t.bin.gz"),
    ("vocab", "vocab", "vocab.%s.spm.gz"),
)

for direction in directions:
    source, target = direction.split("-")
    records = registry["models"].get(direction)
    if not isinstance(records, list):
        die("no entry for %s" % direction)
    picked = [
        record
        for record in records
        if isinstance(record, dict)
        and record.get("architecture") == "base-memory"
        and record.get("releaseStatus") == "Release"
    ]
    if len(picked) != 1:
        die(
            "%s has %d base-memory Release entries, expected exactly 1"
            % (direction, len(picked))
        )
    record = picked[0]
    if record.get("sourceLanguage") != source or record.get("targetLanguage") != target:
        die("%s entry names other languages" % direction)
    files = record.get("files")
    if not isinstance(files, dict) or sorted(files) != sorted(key for _, key, _ in KINDS):
        die("%s does not have exactly the model, shortlist and vocabulary files" % direction)

    runs = set()
    lines = []
    for kind, key, pattern in KINDS:
        entry = files[key]
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str):
            die("%s %s has no path" % (direction, kind))
        expected_name = pattern % (source + target)
        match = re.fullmatch(
            r"models/%s/([A-Za-z0-9_-]{1,120})/exported/%s"
            % (re.escape(direction), re.escape(expected_name)),
            entry["path"],
        )
        if not match:
            die("%s %s path is not in the expected layout" % (direction, kind))
        runs.add(match.group(1))

        size = entry.get("uncompressedSize")
        digest = entry.get("uncompressedHash")
        if size is not None and (isinstance(size, bool) or not isinstance(size, int) or size <= 0):
            die("%s %s has a malformed size" % (direction, kind))
        if digest is not None and (
            not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest)
        ):
            die("%s %s has a malformed hash" % (direction, kind))
        lines.append(
            "\t".join(
                [
                    "file",
                    source,
                    target,
                    kind,
                    match.group(1),
                    expected_name,
                    "-" if size is None else str(size),
                    "-" if digest is None else digest,
                ]
            )
        )
    if len(runs) != 1:
        die("%s files come from more than one training run" % direction)
    print("\n".join(lines))
PY
}

PLAN="$(resolve_registry)" || exit 1
REGISTRY_GENERATED="$(printf '%s\n' "$PLAN" | sed -n 's/^generated\t//p')"
echo "  registry generated: $REGISTRY_GENERATED"

mkdir -p "$DEST" "$CACHE_DIR"
WORK="$(mktemp -d "$STAGE_ROOT/.staging.XXXXXX")"
TODAY="$(date -u +%Y-%m-%d)"

# Sets REMOTE_BYTES and REMOTE_MD5 (hex, or empty when the bucket gives none)
# from a HEAD request.
remote_facts() {
  local headers md5_b64
  headers="$("${CURL[@]}" --max-time 60 --head "$1" | tr -d '\r')" ||
    die "HEAD failed for $1"
  REMOTE_BYTES="$(printf '%s\n' "$headers" |
    awk -F': *' 'tolower($1) == "content-length" { value = $2 } END { print value }')"
  [[ "$REMOTE_BYTES" =~ ^[1-9][0-9]*$ ]] || die "no usable content-length for $1"
  md5_b64="$(printf '%s\n' "$headers" |
    sed -n 's/^[Xx]-[Gg]oog-[Hh]ash:.*md5=\([A-Za-z0-9+\/=]*\).*$/\1/p' | tail -n 1)"
  REMOTE_MD5=""
  if [ -n "$md5_b64" ]; then
    REMOTE_MD5="$(printf '%s' "$md5_b64" | base64 -d | od -An -tx1 | tr -d ' \n')"
    [[ "$REMOTE_MD5" =~ ^[0-9a-f]{32}$ ]] || die "malformed object MD5 for $1"
  fi
}

# Fails unless the compressed file is the object the bucket describes.
verify_download() {
  local file="$1" label="$2" bytes md5
  bytes="$(size_of "$file")"
  [ "$bytes" = "$REMOTE_BYTES" ] ||
    die "$label is $bytes bytes, the bucket says $REMOTE_BYTES"
  if [ -n "$REMOTE_MD5" ]; then
    md5="$(md5sum "$file" | cut -d' ' -f1)"
    [ "$md5" = "$REMOTE_MD5" ] || die "$label does not match the bucket's MD5"
  fi
  gzip -t "$file" 2>/dev/null || die "$label is not a sound gzip stream"
}

PROVENANCE_BODY=""

while IFS=$'\t' read -r tag from to kind run base reg_bytes reg_sha; do
  [ "$tag" = file ] || continue
  key="$from-$to-$kind"
  url="$BUCKET_URL/models/$from-$to/$run/exported/$base"
  cached="$CACHE_DIR/$base"

  # --- 2. the compressed file, cached or fresh -------------------------------
  remote_facts "$url"
  if [ -f "$cached" ]; then
    # A cached file that is not the bucket's object is not quietly replaced:
    # somebody should look at why it is there.
    verify_download "$cached" "cached $base (delete it to download again)"
    echo "==> $from-$to $kind: cached $base"
  else
    echo "==> $from-$to $kind: downloading $base ($REMOTE_BYTES bytes)"
    rm -f "$cached.part"
    "${CURL[@]}" --max-time 1800 --output "$cached.part" "$url" ||
      die "download failed for $url"
    verify_download "$cached.part" "downloaded $base"
    mv "$cached.part" "$cached"
  fi

  # --- 3. decode, then hold the result to the registry ------------------------
  decoded="$WORK/decoded"
  gzip -dc "$cached" >"$decoded"
  bytes="$(size_of "$decoded")"
  sha="$(sha256_of "$decoded")"
  [ "$bytes" -gt 0 ] || die "$base decodes to nothing"
  if [ "$reg_bytes" != "-" ] && [ "$reg_bytes" != "$bytes" ]; then
    die "$base decodes to $bytes bytes, the registry says $reg_bytes"
  fi
  if [ "$reg_sha" != "-" ] && [ "$reg_sha" != "$sha" ]; then
    die "$base does not decode to the registry's SHA-256"
  fi

  # --- 4. into the version directory ------------------------------------------
  name="$from$to.$kind.${sha:0:12}.bin"
  for other in "$DEST/$from$to.$kind."*.bin; do
    if [ "${other##*/}" != "$name" ]; then
      die "$VERSION already holds ${other##*/}; upstream now gives $name. A staged version is immutable: stage this set under a new TRANSLATION_PACK_VERSION"
    fi
  done

  target="$DEST/$name"
  if [ -f "$target" ]; then
    [ "$(sha256_of "$target")" = "$sha" ] ||
      die "$target exists but does not hash to its own name"
    rm -f "$decoded"
  else
    mv "$decoded" "$target"
  fi

  # `-n` leaves the name and timestamp out of the gzip header, so the same
  # input always compresses to the same sidecar.
  side="$target.gz"
  if [ -f "$side" ]; then
    side_sha="$(gzip -dc "$side" 2>/dev/null | sha256sum | cut -d' ' -f1)" || side_sha=""
    [ "$side_sha" = "$sha" ] || die "$side exists but does not decode to $name"
  else
    gzip -n -9 -c "$target" >"$WORK/sidecar.gz"
    side_sha="$(gzip -dc "$WORK/sidecar.gz" | sha256sum | cut -d' ' -f1)"
    [ "$side_sha" = "$sha" ] || die "the new sidecar for $name does not decode to it"
    mv "$WORK/sidecar.gz" "$side"
  fi

  REC_NAME[$key]="$name"
  REC_BYTES[$key]="$bytes"
  REC_SHA[$key]="$sha"
  REC_SIDE_BYTES[$key]="$(size_of "$side")"
  REC_SOURCE_BYTES[$key]="$REMOTE_BYTES"
  EXPECTED[$name]=1
  EXPECTED[$name.gz]=1

  if [ "$reg_sha" = "-" ]; then
    reg_note="none (the registry lists no hash for this file)"
  else
    reg_note="$reg_sha (verified)"
  fi
  if [ -n "$REMOTE_MD5" ]; then
    md5_note="$REMOTE_MD5 (verified)"
  else
    md5_note="none reported"
  fi
  PROVENANCE_BODY+="
file: $name
direction: $from-$to
kind: $kind
run: $run
source: $url
source-bytes: $REMOTE_BYTES
source-md5: $md5_note
licence: MPL-2.0
registry-sha256: $reg_note
bytes: $bytes
sha256: $sha
sidecar: $name.gz, ${REC_SIDE_BYTES[$key]} bytes (gzip -n -9)
staged: $TODAY
registry-generated: $REGISTRY_GENERATED
"
done <<<"$PLAN"

for direction in "${DIRECTIONS[@]}"; do
  for kind in "${KINDS[@]}"; do
    [ -n "${REC_NAME[$direction-$kind]:-}" ] || die "$direction $kind was never staged"
  done
done

STRAYS="$(stray_entries)"
[ -z "$STRAYS" ] ||
  die "$DEST holds files this version should not: $(printf '%s' "$STRAYS" | tr '\n' ' ')"

# --- 5. PROVENANCE and the manifest ------------------------------------------
{
  cat <<EOF
Translation model files served from $BASE_URL$VERSION/

These are Mozilla's Firefox Translations models, redistributed under the
Mozilla Public License 2.0 (https://www.mozilla.org/MPL/2.0/). The content of
each file is exactly what Mozilla publishes: it is only decompressed, renamed
after its own SHA-256, and compressed again for transfer. Nothing is modified.

Source code and training pipeline: https://github.com/mozilla/translations
Registry: $REGISTRY_ORIGIN
Written by packages/client/scripts/stage-translation-models.sh in the client
repository; do not edit by hand.

"bytes" and "sha256" are of the decoded file. "source-md5" is the bucket's
checksum of the compressed object as downloaded. The registry lists a SHA-256
for some files only; where it lists none, the download was held to the
bucket's MD5 and the pin below is the hash computed here.
EOF
  printf '%s' "$PROVENANCE_BODY"
} >"$SMALL_TMP/PROVENANCE"

# The date and the registry stamp move from one run to the next. When nothing
# else did, the existing file stands, so a re-run leaves the tree untouched.
stable_lines() {
  sed -E '/^(staged|registry-generated|Registry): /d' "$1"
}
if [ -f "$DEST/PROVENANCE" ]; then
  if [ "$(stable_lines "$DEST/PROVENANCE")" = "$(stable_lines "$SMALL_TMP/PROVENANCE")" ]; then
    echo "==> PROVENANCE unchanged"
  else
    die "$DEST/PROVENANCE describes other files or sources than this run found; inspect it, and remove it to rewrite"
  fi
else
  cp "$SMALL_TMP/PROVENANCE" "$WORK/PROVENANCE"
  mv "$WORK/PROVENANCE" "$DEST/PROVENANCE"
  echo "==> PROVENANCE written"
fi

render_manifest >"$SMALL_TMP/packManifest.ts"
if [ -f "$MANIFEST" ] && cmp -s "$SMALL_TMP/packManifest.ts" "$MANIFEST"; then
  echo "==> manifest unchanged: $MANIFEST"
else
  [ -d "$(dirname "$MANIFEST")" ] || die "no directory for the manifest: $(dirname "$MANIFEST")"
  cp "$SMALL_TMP/packManifest.ts" "$MANIFEST"
  echo "==> manifest written: $MANIFEST"
fi

print_summary
echo "staged: $DEST"
