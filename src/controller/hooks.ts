// Git hooks for swarm members: the guard reads a member's command, these see what git is about to
// write, so a script, an alias or a variable cannot move a ref the run's rules keep. They reach the
// member's git through GIT_CONFIG_* (core.hooksPath), leave the repository's config alone, and hand
// on to the hooks it already had. Other repositories (a test's own) are left alone.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Every client-side hook: core.hooksPath replaces the whole folder, so each one is handed on. */
const HOOKS = [
	"applypatch-msg",
	"pre-applypatch",
	"post-applypatch",
	"pre-commit",
	"pre-merge-commit",
	"prepare-commit-msg",
	"commit-msg",
	"post-commit",
	"pre-rebase",
	"post-checkout",
	"post-merge",
	"pre-push",
	"pre-auto-gc",
	"post-rewrite",
	"post-index-change",
	"reference-transaction",
];

const HOOK = `#!/bin/sh
# pi-swarm: hooks of a swarm member's git (see src/controller/hooks.ts).
name=\${0##*/}
input=
case $name in pre-push | reference-transaction | post-rewrite) input=$(cat) ;; esac

# The git directory every worktree of the repository in folder $1 shares.
common() {
	(
		cd "$1" 2>/dev/null || exit 1
		[ "$1" = . ] || unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
		d=$(git rev-parse --git-common-dir 2>/dev/null) && cd "$d" && pwd -P
	)
}

zero() { case $1 in *[!0]*) return 1 ;; esac; }

# May this member set ref $1, now at $2 (empty: not there), to $3?
allowed() {
	case $1 in
	refs/bisect/* | refs/worktree/* | refs/rewritten/*) return 0 ;;
	refs/heads/"$PI_SWARM_REFS"?*) ;;
	*/*) return 1 ;;
	*[!A-Z_]*) return 1 ;;
	*) return 0 ;;
	esac
	b=\${1#refs/heads/}
	if [ "$b" = "$PI_SWARM_TEAM_BRANCH" ]; then
		# Landing: a fast-forward by a member with a branch of its own.
		[ -n "\${PI_SWARM_OWN_BRANCH:-}" ] && [ -n "$2" ] && ! zero "$3" && git merge-base --is-ancestor "$2" "$3" 2>/dev/null
		return
	fi
	if [ "$b" = "\${PI_SWARM_OWN_BRANCH:-}" ]; then
		! zero "$3"
		return
	fi
	case " \${PI_SWARM_BRANCHES:-} " in *" $b "*) return 1 ;; esac
	return 0
}

refuse() {
	echo "pi-swarm: refused: $1 is not yours to change. Work on your own branch and land with git push . HEAD:$PI_SWARM_TEAM_BRANCH." >&2
	exit 1
}

if [ -n "\${PI_SWARM_COMMON_DIR:-}" ]; then
	here=$(common .)
	if [ "$name" = reference-transaction ] && [ "\${1:-}" = prepared ] && [ "$here" = "$PI_SWARM_COMMON_DIR" ]; then
		while read -r old new ref; do
			[ -n "$ref" ] || continue
			cur=$(git rev-parse --verify -q "$ref" 2>/dev/null)
			# Nothing changes (pack-refs writing a ref down as it is).
			[ "$new" = "$cur" ] && continue
			if zero "$new"; then
				[ -z "$cur" ] && continue
				# pack-refs removing the loose copy of a packed ref: no lock on packed-refs is held,
				# as one is while a ref is being deleted.
				[ ! -e "$here/packed-refs.lock" ] && grep -qxF "$old $ref" "$here/packed-refs" 2>/dev/null && continue
			fi
			allowed "$ref" "$cur" "$new" || refuse "$ref"
		done <<END
$input
END
	fi
	if [ "$name" = pre-push ]; then
		url=\${2#file://}
		there=$(common "$url")
		if [ "$there" = "$PI_SWARM_COMMON_DIR" ]; then
			while read -r _ new ref old; do
				[ -n "$ref" ] || continue
				zero "$old" && old=
				[ "$new" = "$old" ] && continue
				allowed "$ref" "$old" "$new" || refuse "$ref"
			done <<END
$input
END
		elif [ "$here" = "$PI_SWARM_COMMON_DIR" ]; then
			# Out of the run's repository: only into one of the member's own folders.
			to=$(cd "$url" 2>/dev/null && pwd -P)
			case "$to/" in
			"\${PI_SWARM_WORKTREE:-/nowhere}"/* | "\${PI_SWARM_SCRATCH_DIR:-/nowhere}"/*) ;;
			*) refuse "a push to $2" ;;
			esac
		fi
	fi
fi

# Hand on to the hook the repository had.
dir=$(unset GIT_CONFIG_COUNT; git config --path --get core.hooksPath 2>/dev/null)
[ -n "$dir" ] || dir=$(git rev-parse --git-common-dir)/hooks
hook=$dir/$name
[ -x "$hook" ] && [ ! "$hook" -ef "$0" ] || exit 0
case $name in
pre-push | reference-transaction | post-rewrite)
	if [ -n "$input" ]; then
		printf '%s\\n' "$input" | "$hook" "$@"
	else
		"$hook" "$@" </dev/null
	fi
	;;
*) exec "$hook" "$@" ;;
esac
`;

/** Write the members' hooks into `<runDir>/hooks` and return that folder; undefined on Windows. */
export function gitHooks(runDir: string): string | undefined {
	if (process.platform === "win32") return undefined;
	const dir = join(runDir, "hooks");
	mkdirSync(dir, { recursive: true });
	for (const name of HOOKS) writeFileSync(join(dir, name), HOOK, { mode: 0o755 });
	return dir;
}

/** The variables that point git at `dir` for hooks, after any config `env` already passes. */
export function hookConfig(dir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const n = Number(env.GIT_CONFIG_COUNT) || 0;
	return { GIT_CONFIG_COUNT: String(n + 1), [`GIT_CONFIG_KEY_${n}`]: "core.hooksPath", [`GIT_CONFIG_VALUE_${n}`]: dir };
}
