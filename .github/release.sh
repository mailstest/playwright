#!/bin/sh
# The GitHub Release of a version, created once npm serves that version's
# tarball. It only reads the tag: the tag `v<version>` must already exist on
# the commit `Release <version>`, and the Release is created on it with
# `--verify-tag`, so no ref is ever created, moved or deleted. A Release the
# tag already has, published or draft, is left as it is. Before any Release,
# npm must answer the version with the integrity the build packed: up to 20
# asks, 30 seconds apart; another integrity, or 20 asks without the version,
# end the run red with no Release. Nothing here publishes to npm.
#
# The notes are the body of the commit `Release <version>`: a `Breaking
# changes` section, a list or `None.`, then `Changes`, linking only to this
# repository, the docs host and the npm page.
#
# Usage:
#   release.sh check-notes <file>   the notes' form; exit 0 or 1
#   release.sh publish              in publish.yml's release job, after the
#                                   publish: GITHUB_REPOSITORY, GITHUB_REF_NAME,
#                                   GITHUB_SHA, INTEGRITY (the build's), GH_TOKEN
#   release.sh recover              in release.yml, for a version npm already
#                                   has: GITHUB_REPOSITORY, VERSION, INTEGRITY
#                                   (the publish run's line), NOTES, GH_TOKEN
set -eu

PKG=@mailstest/playwright
ATTEMPTS=20
PAUSE=30
MAX_NOTES=20000

fail() {
  echo "release: $*" >&2
  exit 1
}

# The notes' form, read from a file
check_notes() {
  [ -f "$1" ] || fail "no notes file $1"
  size=$(wc -c <"$1" | tr -d ' ')
  [ "$size" -le "$MAX_NOTES" ] || fail "the notes are $size bytes, over $MAX_NOTES"
  awk '
  function bad(why) { print "release: the notes " why >"/dev/stderr"; failed = 1; exit 1 }
  function allowed(u,    i, p, rest, path) {
    for (i = 1; i <= n; i++) {
      p = prefix[i]
      if (substr(u, 1, length(p)) != p) continue
      rest = substr(u, length(p) + 1)
      # after the prefix, only a path and one #anchor of A-Z a-z 0-9 - . _ ~ /:
      # nothing a reader decodes or rereads (an entity, %, \, ?, @, space, quote)
      if (rest !~ /^(\/[A-Za-z0-9._~\/-]*)?(#[A-Za-z0-9._~\/-]*)?$/) return 0
      # and no . or .. segment, which a browser resolves out of the prefix
      path = rest; sub(/#.*$/, "", path)
      if (("/" path "/") ~ /\/\.\.?\//) return 0
      return 1
    }
    return 0
  }
  function link(u) {
    if (!allowed(u)) bad("link outside the mirror, the docs and the npm page: " (u == "" ? "an empty address" : u))
  }
  # The destination a link opens with: <dest> or dest up to a space or )
  function dest(s,    d) {
    if (substr(s, 1, 1) == "<") { d = substr(s, 2); sub(/>.*$/, "", d) }
    else { d = s; sub(/[ \t)].*$/, "", d) }
    link(d)
  }
  BEGIN {
    n = split("https://github.com/mailstest/playwright https://docs.mailstest.com https://www.npmjs.com/package/@mailstest/playwright", prefix, " ")
  }
  {
    all = all $0 "\n"
    line = $0
    sub(/[ \t\r]+$/, "", line)
    if (line ~ /(^|[^A-Za-z0-9])(ms|po)-[0-9]+/) bad("name a slice key, line " NR)
    # A link definition whose destination sits on the next line
    if (pending && line != "") {
      d = line; sub(/^[ \t]+/, "", d); dest(d); pending = 0
    }
    rest = line
    while (match(rest, /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^ \t)>`"'\'']+/)) {
      u = substr(rest, RSTART, RLENGTH)
      sub(/[.,;:!?]+$/, "", u)
      link(u)
      rest = substr(rest, RSTART + RLENGTH)
    }
    # Every Markdown link destination, with or without a scheme: inline
    # [text](dest) and images, definitions [label]: dest, autolinks <dest>,
    # and a bare www. that GitHub links on its own; HTML attributes at the end
    rest = line
    while (match(rest, /]\([ \t]*/)) {
      rest = substr(rest, RSTART + RLENGTH)
      dest(rest)
    }
    rest = line
    while (match(rest, /]:/)) {
      rest = substr(rest, RSTART + RLENGTH)
      d = rest; sub(/^[ \t]+/, "", d)
      if (d == "") pending = 1
      else dest(d)
    }
    rest = line
    while (match(rest, /<[^<> \t]+>/)) {
      d = substr(rest, RSTART + 1, RLENGTH - 2)
      if (d ~ /[:@]/ || d ~ /^\/\//) link(d)
      rest = substr(rest, RSTART + RLENGTH)
    }
    if (line ~ /(^|[^A-Za-z0-9.\/@:-])www\./) bad("link outside the mirror, the docs and the npm page: a bare www. address, line " NR)
    # an e-mail address GitHub links as mailto: on its own (GFM autolinks)
    if (line ~ /[A-Za-z0-9.+_-]@[A-Za-z0-9_-]+\.[A-Za-z0-9_-]/) bad("link outside the mirror, the docs and the npm page: a bare e-mail address, line " NR)
    if (line == "") next
    if (line ~ /^#/) {
      if (line == "## Breaking changes" && section == "") { section = "breaking"; next }
      if (line == "## Changes" && section == "breaking") {
        if (!breaking) bad("leave Breaking changes empty")
        section = "changes"; next
      }
      bad("hold a heading out of place, line " NR ": " line)
    }
    if (section == "") bad("do not open with ## Breaking changes")
    if (section == "breaking") {
      if (line == "None.") {
        if (breaking) bad("mix None. with other Breaking changes")
        none = 1; breaking = 1; next
      }
      if (none) bad("mix None. with other Breaking changes")
      if (line ~ /^- ./) { breaking = 1; next }
      if (line ~ /^  +[^ ]/ && breaking) next
      bad("hold a line that is no list item under Breaking changes, line " NR)
    }
    if (line ~ /^- ./) { changes = 1; next }
    if (line ~ /^  +[^ ]/ && changes) next
    bad("hold a line that is no list item under Changes, line " NR)
  }
  END {
    if (failed) exit 1
    if (section == "") bad("do not open with ## Breaking changes")
    if (section != "changes") bad("have no ## Changes after Breaking changes")
    if (!changes) bad("leave Changes empty")
    # HTML href, src and srcset, in any case, with any spaces and line breaks
    # around =, quoted either way or not at all; the address is checked as
    # written, after the spaces HTML drops around it
    low = tolower(all); off = 0
    while (match(substr(low, off + 1), /(href|src|srcset)[ \t\r\n]*=[ \t\r\n]*/)) {
      name = substr(low, off + RSTART, RLENGTH)
      off += RSTART + RLENGTH - 1
      v = substr(all, off + 1)
      q = substr(v, 1, 1)
      if (q == "\"" || q == "\047") {
        v = substr(v, 2); i = index(v, q)
        if (i) v = substr(v, 1, i - 1)
      } else sub(/[ \t\r\n>].*$/, "", v)
      gsub(/^[ \t\r\n]+|[ \t\r\n]+$/, "", v)
      if (name !~ /^srcset/) { link(v); continue }
      k = split(v, cand, ",")
      for (j = 1; j <= k; j++) {
        c = cand[j]; sub(/^[ \t\r\n]+/, "", c); sub(/[ \t\r\n].*$/, "", c)
        link(c)
      }
    }
  }' "$1"
}

version_ok() {
  printf '%s\n' "$1" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?'
}

integrity_ok() {
  printf '%s\n' "$1" | grep -Eqx 'sha512-[A-Za-z0-9+/]+={0,2}'
}

# The commit the tag names, an annotated tag read through to its commit
tag_commit() {
  ref=$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object.type + " " + .object.sha') ||
    fail "the tag $tag is not on $repo: a Release goes only on an existing tag"
  type=${ref%% *}
  sha=${ref#* }
  case $type in
  commit) ;;
  tag)
    sha=$(gh api "repos/$repo/git/tags/$sha" --jq '.object.sha') ||
      fail "the tag object of $tag cannot be read"
    ;;
  *) fail "the tag $tag names a $type, not a commit" ;;
  esac
  printf '%s\n' "$sha"
}

# The full message of a commit
commit_message() {
  gh api "repos/$repo/commits/$1" --jq '.commit.message' ||
    fail "the commit $1 cannot be read"
}

# The steps a-d, from the tag to the created Release
release() {
  # a. the tag already names the commit `Release <version>`
  commit=$(tag_commit)
  if [ -n "${expect_sha:-}" ] && [ "$commit" != "$expect_sha" ]; then
    fail "the tag $tag names $commit, not this run's commit $expect_sha"
  fi
  message=$(commit_message "$commit")
  subject=$(printf '%s\n' "$message" | sed -n 1p)
  [ "$subject" = "Release $version" ] ||
    fail "the tag $tag names a commit whose subject is not Release $version"

  # b. a Release the tag already has, draft or not, is left as it is
  have=$(gh api "repos/$repo/releases" --paginate --jq ".[] | select(.tag_name == \"$tag\") | .id") ||
    fail "the Releases of $repo cannot be read"
  if [ -n "$have" ]; then
    echo "release $tag exists; left as is"
    return 0
  fi

  # c. npm serves the version with the build's integrity
  n=0
  while :; do
    n=$((n + 1))
    got=$(npm view "$PKG@$version" dist.integrity --prefer-online --fetch-timeout=20000 --fetch-retries=0 2>/dev/null) || got=
    if [ -n "$got" ]; then
      [ "$got" = "$INTEGRITY" ] ||
        fail "npm serves $PKG@$version with the integrity $got, not the build's $INTEGRITY; no Release"
      echo "release: npm serves $PKG@$version with the build's integrity (ask $n of $ATTEMPTS)"
      break
    fi
    [ "$n" -lt "$ATTEMPTS" ] ||
      fail "npm did not serve $PKG@$version after $ATTEMPTS asks, $PAUSE s apart; no Release"
    echo "release: npm does not serve $PKG@$version yet (ask $n of $ATTEMPTS); asking again in $PAUSE s"
    sleep "$PAUSE"
  done

  # d. the Release, on the existing tag only
  gh release create "$tag" --repo "$repo" --verify-tag --title "$tag" --notes-file "$notes" >/dev/null ||
    fail "GitHub refused the Release $tag"
  draft=$(gh api "repos/$repo/releases/tags/$tag" --jq '.draft') ||
    fail "the Release $tag cannot be read back"
  [ "$draft" = false ] || fail "the Release $tag reads back as a draft"
  echo "release $tag created"
}

[ $# -ge 1 ] || {
  echo 'usage: release.sh check-notes <file> | publish | recover' >&2
  exit 2
}
mode=$1
case $mode in
check-notes)
  [ $# -eq 2 ] || {
    echo 'usage: release.sh check-notes <file>' >&2
    exit 2
  }
  check_notes "$2"
  exit 0
  ;;
publish | recover) ;;
*)
  echo "release: no mode $mode" >&2
  exit 2
  ;;
esac

repo=${GITHUB_REPOSITORY:?}
: "${INTEGRITY:?}"
integrity_ok "$INTEGRITY" || fail "the integrity is no sha512 integrity"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
notes=$work/notes.md

if [ "$mode" = publish ]; then
  tag=${GITHUB_REF_NAME:?}
  version=${tag#v}
  [ "$tag" = "v$version" ] && version_ok "$version" || fail "$tag is no v<version> tag"
  expect_sha=${GITHUB_SHA:?}
  # the run's own commit, checked out, carries the notes as its body; the
  # format: form adds no line break, so these are the bytes notes.sh checked
  git log -1 --pretty=format:%B "$expect_sha" >"$work/message" ||
    fail "the commit $expect_sha is not checked out"
  [ "$(sed -n 2p "$work/message")" = "" ] ||
    fail "the commit $expect_sha has no blank line after its subject"
  sed -n '3,$p' "$work/message" >"$notes"
else
  version=${VERSION:?}
  version_ok "$version" || fail "$version is no version"
  tag=v$version
  expect_sha=
  # the input as it came, byte for byte
  printf '%s' "${NOTES:?}" >"$notes"
fi
# the notes' form before any call to GitHub or npm
check_notes "$notes"

release
