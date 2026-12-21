const test = require("node:test")
const assert = require("node:assert/strict")
const {
  shellQuote,
  pathKey,
  relativePath,
  parseStatus,
  parseWorktrees,
  parseDecorations,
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
