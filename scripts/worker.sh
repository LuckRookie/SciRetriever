#!/usr/bin/env bash
# Hand work to an executor's worktree and take it back (docs/development/
# agent-dispatch.md §4). Each round of an executor's work becomes a commit on
# its own branch; landing cherry-picks those commits into this checkout
# without committing, for review and one final commit on master.
#
#   worker.sh status                      every worktree: branch, base, ahead, dirty
#   worker.sh prepare <worktree>          reset it to master; refuses unlanded work
#   worker.sh snapshot <worktree> <msg> [allowed path prefix…]
#                                         commit the executor's round on its branch
#   worker.sh land <worktree>             stage its commits here (no commit)
#   worker.sh cleanup [--apply]           list (or remove) spent worktrees and
#                                         old candidate builds
set -euo pipefail
repo=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
main=$(git -C "$repo" rev-parse --verify -q master)
die() { printf '%s\n' "$*" >&2; exit 1; }

# Worktrees that stay: the long-lived executors. Builds that stay: the ones the
# Owner named (2026-12-15) and the one serving 4174.
KEEP_WORKTREES='/t3-backend-worker(-2)?-[0-9a-f]+$'
KEEP_BUILDS='candidate-(9dfee6b5|97c84ac0)$'
BUILDS="$repo/sandbox/runs/2026-11-24-web-redesign"
RECENT_BUILDS=3

# Each worktree works on its own branch. A detached worktree gets
# worker/<directory>, never a shared name: on 2026-12-21 both backend
# worktrees ended up on one branch literally called "(detached)", so one
# worker's prepare moved the other's base under its uncommitted round.
branch_of() { git -C "$1" symbolic-ref -q --short HEAD || echo "worker/$(basename "$1")"; }
dirty() { git -C "$1" status --porcelain --untracked-files=normal | wc -l; }
# Commits on the worktree's branch that master does not have.
ahead() { git -C "$repo" rev-list --count "master..$(git -C "$1" rev-parse HEAD)"; }

cmd=${1:-}; shift || true
case $cmd in
status)
  git -C "$repo" worktree list --porcelain | awk '/^worktree /{print $2}' |
    while read -r wt; do
      [[ $wt == "$repo" ]] && continue
      if [[ ! -d $wt ]]; then printf '%-8s %s\n' missing "$wt"; continue; fi
      printf '%-8s ahead=%-3s dirty=%-4s %-40s %s\n' \
        "$(git -C "$wt" rev-parse --short HEAD)" "$(ahead "$wt")" "$(dirty "$wt")" \
        "$(branch_of "$wt")" "$wt"
    done
  ;;
prepare)
  wt=${1:?worktree}
  [[ $(dirty "$wt") -eq 0 ]] || die "refused: $wt has uncommitted changes (snapshot and land them, or clean it by hand)"
  tip=$(git -C "$wt" rev-parse HEAD)
  # Landed rounds are squashed into one master commit, so the branch tip is
  # not an ancestor of master: land records the tip it took (refs/worker-landed).
  landed=$(git -C "$repo" rev-parse -q --verify "refs/worker-landed/$(branch_of "$wt")" || true)
  [[ $(ahead "$wt") -eq 0 || $tip == "$landed" ]] ||
    die "refused: $wt has commits master lacks (land them first): $(git -C "$repo" log --oneline "master..$tip" | head -5)"
  git -C "$wt" reset -q                     # also drops intent-to-add marks
  git -C "$wt" checkout -q -B "$(branch_of "$wt")" master
  [[ $(git -C "$wt" rev-parse HEAD) == "$main" && $(dirty "$wt") -eq 0 ]] || die "prepare failed: $wt is not at master"
  echo "ready: $wt at $(git -C "$wt" rev-parse --short HEAD)"
  ;;
snapshot)
  wt=${1:?worktree}; msg=${2:?message}; shift 2
  git -C "$wt" add -A
  files=$(git -C "$wt" diff --cached --name-only)
  [[ -n $files ]] || { echo "nothing to snapshot in $wt"; exit 0; }
  bad=$(grep -xE 'scripts/quality/ratchet-baseline\.json|pnpm-lock\.yaml' <<<"$files" || true)
  if (($#)); then
    outside=$(grep -vE "^($(IFS='|'; echo "$*"))" <<<"$files" || true)
    bad=$(printf '%s\n%s' "$bad" "$outside" | sed '/^$/d')
  fi
  if [[ -n $bad ]]; then
    git -C "$wt" reset -q
    die "refused, the change touches:"$'\n'"$bad"
  fi
  git -C "$wt" commit -q -m "wip: $msg" -m "Design-Change: none"
  git -C "$wt" log --oneline -1
  ;;
land)
  wt=${1:?worktree}
  [[ -z $(git -C "$repo" status --porcelain --untracked-files=no) ]] || die "refused: this checkout has uncommitted changes"
  tip=$(git -C "$wt" rev-parse HEAD)
  n=$(git -C "$repo" rev-list --count "master..$tip")
  ((n > 0)) || die "nothing to land from $wt"
  git -C "$repo" cherry-pick --no-commit "master..$tip"
  git -C "$repo" update-ref "refs/worker-landed/$(branch_of "$wt")" "$tip"
  git -C "$repo" diff --cached --stat | tail -1
  echo "staged $n commit(s) from $wt; review, then commit here and run: worker.sh prepare $wt"
  ;;
cleanup)
  apply=${1:-}
  echo "# worktrees: branch already in master, or missing on disk"
  git -C "$repo" worktree list --porcelain | awk '/^worktree /{print $2}' |
    while read -r wt; do
      [[ $wt == "$repo" || $wt =~ $KEEP_WORKTREES ]] && continue
      if [[ ! -d $wt ]]; then
        echo "prune  $wt (missing)"; continue
      fi
      landed=$(git -C "$repo" rev-parse -q --verify "refs/worker-landed/$(branch_of "$wt")" || true)
      if [[ $(dirty "$wt") -eq 0 && ($(ahead "$wt") -eq 0 || $(git -C "$wt" rev-parse HEAD) == "$landed") ]]; then
        echo "remove $wt [$(branch_of "$wt")]"
        if [[ $apply == --apply ]]; then
          b=$(branch_of "$wt"); git -C "$repo" worktree remove "$wt"
          [[ $b == worker/* && -z $(git -C "$repo" rev-parse -q --verify "refs/heads/$b") ]] || { git -C "$repo" branch -D -q "$b"; git -C "$repo" update-ref -d "refs/worker-landed/$b" 2>/dev/null || true; }
        fi
      else
        echo "keep   $wt [$(branch_of "$wt")] ahead=$(ahead "$wt") dirty=$(dirty "$wt")"
      fi
    done
  [[ $apply == --apply ]] && git -C "$repo" worktree prune
  echo "# candidate builds: keep the serving one, the newest $RECENT_BUILDS and the named ones"
  serving=$(readlink -f "/proc/$(pgrep -f 'web --port 4174' | head -1)/cwd" 2>/dev/null || true)
  ls -1dt "$BUILDS"/candidate-* 2>/dev/null | tail -n +$((RECENT_BUILDS + 1)) |
    while read -r b; do
      [[ $b == "$serving" || $b =~ $KEEP_BUILDS ]] && continue
      echo "remove $b"
      [[ $apply == --apply ]] && rm -rf -- "$b"
    done
  [[ $apply == --apply ]] || echo "(dry run; add --apply to remove)"
  ;;
*) sed -n '2,14p' "$0"; exit 2 ;;
esac
