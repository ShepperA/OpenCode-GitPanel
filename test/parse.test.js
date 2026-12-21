const test = require("node:test")
const assert = require("node:assert/strict")
const {
  shellQuote,
  pathKey,
  relativePath,
  parseStatus,
  parseWorktrees,
  parseDecorations,
  parseGraphCommits,
  parseStatusBatch,
  gitRelDir,
  validRelDir,
} = require("../lib/parse")

const STATUS_END = "\u0000__GIT_PANEL_STATUS__"
const NEXT_MARK = "\u0000__GIT_PANEL_NEXT__\n"

test("shellQuote leaves safe words bare and quotes the rest", () => {
  assert.equal(shellQuote("plain/path"), "plain/path")
  assert.equal(shellQuote("a b"), "'a b'")
  assert.equal(shellQuote("it's"), "'it'\\''s'")
})

test("pathKey lowercases Windows paths and trims trailing slashes", () => {
  assert.equal(pathKey("C:\\Repo\\A"), "c:/repo/a")
  assert.equal(pathKey("/Users/x/Repo/"), "/Users/x/Repo")
})

test("relativePath returns the path below the root", () => {
  assert.equal(relativePath("/a/b", "/a/b/c/d"), "c/d")
  assert.equal(relativePath("/a/b", "/a/b"), ".")
})

test("parseStatus reads branch, ahead/behind and file lists", () => {
  const status = parseStatus(
    "## main...origin/main [ahead 1, behind 2]\u0000 M a.js\u0000?? new.txt\u0000R  new2.js\u0000old2.js\u0000",
  )
  assert.equal(status.branch, "main")
  assert.equal(status.upstream, "origin/main")
  assert.equal(status.ahead, 1)
  assert.equal(status.behind, 2)
  assert.equal(status.detached, false)
  assert.equal(status.workingFiles.length, 2)
  assert.equal(status.workingFiles[0].path, "a.js")
  assert.equal(status.workingFiles[1].untracked, true)
  assert.equal(status.stagedFiles.length, 1)
  assert.equal(status.stagedFiles[0].path, "new2.js")
  assert.equal(status.stagedFiles[0].oldPath, "old2.js")
})

test("parseWorktrees reads each worktree and detached HEAD", () => {
  const list = parseWorktrees(
    "worktree /repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /repo-wt\nHEAD def\ndetached\n",
  )
  assert.equal(list.length, 2)
  assert.equal(list[0].path, "/repo")
  assert.equal(list[0].branch, "main")
  assert.equal(list[1].detached, true)
})

test("parseDecorations separates local branches, remote branches and tags", () => {
  const refs = parseDecorations("HEAD -> main, origin/main, tag: v1.0", ["origin"])
  assert.deepEqual(
    refs.map((ref) => [ref.name, ref.kind, ref.head]),
    [
      ["main", "local", true],
      ["origin/main", "remote", false],
      ["v1.0", "tag", false],
    ],
  )
})

test("parseStatusBatch splits per-worktree output by marks", () => {
  const stdout = STATUS_END + "0\nabc\n" + NEXT_MARK + " x" + STATUS_END + "1\nsubj\n" + NEXT_MARK
  const items = parseStatusBatch(stdout, 2, STATUS_END, NEXT_MARK)
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], { index: 0, statusText: "", code: 0, commitText: "abc\n" })
  assert.deepEqual(items[1], { index: 1, statusText: " x", code: 1, commitText: "subj\n" })
})

test("parseStatusBatch skips blocks without the status mark and stops at count", () => {
  const stdout = "garbage" + NEXT_MARK + STATUS_END + "0\nok\n" + NEXT_MARK
  const items = parseStatusBatch(stdout, 1, STATUS_END, NEXT_MARK)
  assert.equal(items.length, 0)
})

test("gitRelDir maps find output to repository directories", () => {
  assert.equal(gitRelDir("./.git"), "")
  assert.equal(gitRelDir("./apps/web/.git"), "apps/web")
  assert.equal(gitRelDir("apps/web/.git"), "apps/web")
  assert.equal(gitRelDir("./apps/web/readme.md"), null)
  assert.equal(gitRelDir(""), null)
})

test("validRelDir rejects hidden, skipped and parent-escaping paths", () => {
  assert.equal(validRelDir("apps/web"), true)
  assert.equal(validRelDir("/etc"), false)
  assert.equal(validRelDir("../x"), false)
  assert.equal(validRelDir(".hidden/x"), false)
  assert.equal(validRelDir("node_modules/pkg"), false)
  assert.equal(validRelDir(""), false)
})

test("parseGraphCommits reads hash, parents, author, subject, body and diff stats", () => {
  const record = (fields) => fields.join("\x1f")
  const stdout =
    "\x1e" +
    record([
      "a1b2c3d4e5f6",
      "0123456789ab fedcba987654",
      "Ann",
      "ann@example.com",
      "1700000000",
      "HEAD -> main",
      "Fix parser\n\nLonger body text\n 2 files changed, 3 insertions(+), 1 deletion(-)",
    ]) +
    "\x1e" +
    record(["ffeeddccbbaa", "", "Bob", "bob@example.com", "1690000000", "", "Initial commit"])
  const commits = parseGraphCommits(stdout, ["origin"])
  assert.equal(commits.length, 2)
  assert.equal(commits[0].hash, "a1b2c3d4e5f6")
  assert.equal(commits[0].short, "a1b2c3d")
  assert.deepEqual(commits[0].parents, ["0123456789ab", "fedcba987654"])
  assert.equal(commits[0].author, "Ann")
  assert.equal(commits[0].subject, "Fix parser")
  assert.equal(commits[0].body, "Longer body text")
  assert.equal(commits[0].files, 2)
  assert.equal(commits[0].insertions, 3)
  assert.equal(commits[0].deletions, 1)
  assert.deepEqual(commits[1].parents, [])
  assert.equal(commits[1].subject, "Initial commit")
  assert.equal(commits[1].files, 0)
})
