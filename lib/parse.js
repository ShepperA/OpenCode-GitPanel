const LANE_COLORS = ["avatar-blue", "avatar-green", "avatar-orange", "avatar-purple", "avatar-red", "avatar-cyan", "avatar-yellow", "avatar-pink"]

const SKIP_DIRS = {
  node_modules: true,
  dist: true,
  build: true,
  out: true,
  target: true,
  vendor: true,
  coverage: true,
  ".git": true,
  ".cache": true,
  ".idea": true,
  ".vs": true,
  ".venv": true,
  venv: true,
  bin: true,
  obj: true,
}

function isWindowsPath(path) {
  return /^[A-Za-z]:[\\/]/.test(path) || path.indexOf("\\") >= 0
}

function normPath(path) {
  return String(path || "").replace(/\\/g, "/").replace(/\/+$/, "")
}

function toNative(path) {
  const value = String(path || "").trim()
  if (!value) return ""
  if (isWindowsPath(value)) return value.replace(/\//g, "\\")
  return value
}

function pathKey(path) {
  const normalized = normPath(path)
  return isWindowsPath(path) ? normalized.toLowerCase() : normalized
}

function joinPath(root, rel) {
  if (!rel) return root
  const sep = isWindowsPath(root) ? "\\" : "/"
  return root.replace(/[\\/]+$/, "") + sep + rel.replace(/\//g, sep)
}

function baseName(path) {
  const normalized = normPath(path)
  const parts = normalized.split("/")
  return parts[parts.length - 1] || normalized
}

function relativePath(root, target) {
  const rootNorm = normPath(root)
  const targetNorm = normPath(target)
  const rootKey = pathKey(root)
  const targetKey = pathKey(target)
  if (targetKey === rootKey) return "."
  if (targetKey.indexOf(rootKey + "/") === 0) {
    return targetNorm.slice(rootNorm.length + 1) || "."
  }
  return targetNorm
}

function shellQuote(value) {
  const text = String(value)
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text
  return "'" + text.replace(/'/g, "'\\''") + "'"
}

function statusInfo(code) {
  if (code === "M") return { letter: "M", color: "status-warning", deleted: false }
  if (code === "A") return { letter: "A", color: "status-success", deleted: false }
  if (code === "D") return { letter: "D", color: "status-danger", deleted: true }
  if (code === "R") return { letter: "R", color: "status-info", deleted: false }
  if (code === "C") return { letter: "C", color: "status-info", deleted: false }
  if (code === "T") return { letter: "T", color: "status-info", deleted: false }
  if (code === "?") return { letter: "U", color: "status-success", deleted: false }
  return { letter: code || "?", color: "text-weak", deleted: false }
}

function parseStatus(stdout) {
  const tokens = String(stdout || "").split("\0")
  const out = {
    branch: "",
    upstream: "",
    ahead: 0,
    behind: 0,
    detached: false,
    dirty: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    stagedFiles: [],
    workingFiles: [],
  }
  let index = 0
  if (tokens.length && tokens[0].indexOf("## ") === 0) {
    let info = tokens[0].slice(3).trim()
    index = 1
    let bracket = ""
    const bracketAt = info.lastIndexOf(" [")
    if (bracketAt >= 0 && info.charAt(info.length - 1) === "]") {
      bracket = info.slice(bracketAt + 2, -1)
      info = info.slice(0, bracketAt).trim()
    }
    if (bracket) {
      for (const part of bracket.split(", ")) {
        if (part.indexOf("ahead ") === 0) out.ahead = parseInt(part.slice(6), 10) || 0
        else if (part.indexOf("behind ") === 0) out.behind = parseInt(part.slice(7), 10) || 0
      }
    }
    if (info.indexOf("HEAD (no branch)") === 0) {
      out.branch = "HEAD"
      out.detached = true
    } else {
      if (info.indexOf("No commits yet on ") === 0) info = info.slice("No commits yet on ".length)
      const dots = info.indexOf("...")
      if (dots >= 0) {
        out.branch = info.slice(0, dots).trim()
        out.upstream = info.slice(dots + 3).trim()
      } else {
        out.branch = info.trim()
      }
    }
  }
  for (; index < tokens.length; index++) {
    const token = tokens[index]
    if (!token) continue
    if (token.indexOf("## ") === 0) continue
    if (token.length < 3) continue
    const xy = token.slice(0, 2)
    const path = token.slice(3)
    let oldPath = ""
    if (xy.charAt(0) === "R" || xy.charAt(0) === "C") {
      const next = tokens[index + 1]
      if (next !== undefined) {
        oldPath = next
        index++
      }
    }
    out.dirty++
    if (xy === "??") {
      out.untracked++
      const info = statusInfo("?")
      out.workingFiles.push({
        path,
        oldPath,
        code: "?",
        letter: info.letter,
        color: info.color,
        deleted: false,
        untracked: true,
      })
      continue
    }
    const conflict = xy === "DD" || xy === "AU" || xy === "UD" || xy === "UA" || xy === "DU" || xy === "AA" || xy === "UU"
    if (conflict) {
      out.unstaged++
      out.workingFiles.push({
        path,
        oldPath,
        code: "!",
        letter: "!",
        color: "status-danger",
        deleted: false,
        conflict: true,
      })
      continue
    }
    if (xy.charAt(0) !== " " && xy.charAt(0) !== "?") {
      out.staged++
      const info = statusInfo(xy.charAt(0))
      out.stagedFiles.push({
        path,
        oldPath,
        code: xy.charAt(0),
        letter: info.letter,
        color: info.color,
        deleted: info.deleted,
      })
    }
    if (xy.charAt(1) !== " " && xy.charAt(1) !== "?") {
      out.unstaged++
      const info = statusInfo(xy.charAt(1))
      out.workingFiles.push({
        path,
        oldPath,
        code: xy.charAt(1),
        letter: info.letter,
        color: info.color,
        deleted: info.deleted,
        untracked: false,
      })
    }
  }
  return out
}

function parseWorktrees(stdout) {
  const raw = String(stdout || "").replace(/\r\n/g, "\n").trim()
  if (!raw) return []
  const result = []
  for (const block of raw.split(/\n\n+/)) {
    const lines = block.split("\n")
    let path = ""
    let branch = ""
    let detached = false
    let bare = false
    let prunable = false
    for (const line of lines) {
      if (line.indexOf("worktree ") === 0) path = toNative(line.slice(9).trim())
      else if (line.indexOf("branch ") === 0) branch = line.slice(7).trim().replace(/^refs\/heads\//, "")
      else if (line === "detached") detached = true
      else if (line === "bare") bare = true
      else if (line.indexOf("prunable") === 0) prunable = true
    }
    if (!path) continue
    result.push({ path, branch, detached, bare, prunable })
  }
  return result
}

function makeStatusSignature(ok, code, statusText, commitText) {
  return (
    (ok ? "ok" : "err") +
    "|" +
    (code === undefined || code === null ? "" : String(code)) +
    "|" +
    String(statusText || "") +
    "|" +
    String(commitText || "")
  )
}

function parseDecorations(text, remotes) {
  const refs = []
  const raw = String(text || "").trim()
  if (!raw) return refs
  const remoteSet = {}
  for (const remote of remotes || []) remoteSet[remote] = true
  for (const piece of raw.split(", ")) {
    let name = piece.trim()
    if (!name) continue
    let kind = "local"
    let head = false
    if (name.indexOf("HEAD -> ") === 0) {
      head = true
      name = name.slice(8).trim()
    } else if (name === "HEAD") {
      kind = "head"
      head = true
    }
    if (name.indexOf("tag: ") === 0) {
      kind = "tag"
      name = name.slice(5).trim()
    } else if (kind !== "head") {
      const slash = name.indexOf("/")
      if (slash > 0 && remoteSet[name.slice(0, slash)]) kind = "remote"
    }
    if (name) refs.push({ name, kind, head })
  }
  return refs
}

function parseGraphCommits(stdout, remotes) {
  const parts = String(stdout || "").split("\x1e")
  const commits = []
  for (const part of parts) {
    const raw = part.replace(/^\n+/, "")
    if (!raw) continue
    const fields = raw.split("\x1f")
    const hash = fields[0]
    if (!hash) continue
    const parents = fields[1] && fields[1].trim() ? fields[1].trim().split(/\s+/) : []
    const author = fields[2] || ""
    const email = fields[3] || ""
    const timestamp = parseInt(fields[4], 10)
    const decorations = fields[5] || ""
    let message = fields.slice(6).join("\x1f").replace(/\r\n/g, "\n")
    let files = 0
    let insertions = 0
    let deletions = 0
    const cleaned = message.replace(/\s+$/, "")
    const statMatch = /(?:^|\n)\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?\s*$/.exec(cleaned)
    if (statMatch) {
      files = parseInt(statMatch[1], 10) || 0
      insertions = parseInt(statMatch[2] || "0", 10) || 0
      deletions = parseInt(statMatch[3] || "0", 10) || 0
      message = cleaned.slice(0, statMatch.index).replace(/\s+$/, "")
    } else {
      message = cleaned
    }
    const lines = message.split("\n")
    const subject = lines[0] || ""
    const body = lines.slice(1).join("\n").trim()
    commits.push({
      hash,
      short: hash.slice(0, 7),
      parents,
      author,
      email,
      time: Number.isFinite(timestamp) ? timestamp * 1000 : 0,
      refs: parseDecorations(decorations, remotes),
      subject,
      body,
      fullMessage: message,
      files,
      insertions,
      deletions,
    })
  }
  return commits
}

function buildGraphRows(commits) {
  const rows = []
  const heads = []
  const colors = []
  let colorSeq = 0
  const nextColor = () => LANE_COLORS[colorSeq++ % LANE_COLORS.length]
  for (const commit of commits) {
    const before = heads.slice()
    const beforeColors = colors.slice()
    const matches = []
    for (let i = 0; i < heads.length; i++) {
      if (heads[i] === commit.hash) matches.push(i)
    }
    let lane = matches.length ? matches[0] : -1
    if (lane < 0) {
      lane = heads.indexOf(null)
      if (lane < 0) {
        lane = heads.length
        heads.push(null)
        colors.push(nextColor())
        before.push(null)
        beforeColors.push(colors[lane])
      }
      heads[lane] = commit.hash
    }
    if (!colors[lane]) colors[lane] = nextColor()
    const laneColor = colors[lane]
    const converge = []
    for (const i of matches) {
      if (i !== lane) {
        converge.push(i)
        heads[i] = null
      }
    }
    const parents = commit.parents || []
    const merges = []
    if (parents.length === 0) {
      heads[lane] = null
    } else {
      heads[lane] = parents[0]
      for (let p = 1; p < parents.length; p++) {
        const parent = parents[p]
        let target = -1
        for (let i = 0; i < heads.length; i++) {
          if (heads[i] === parent) {
            target = i
            break
          }
        }
        if (target < 0) {
          target = heads.indexOf(null)
          if (target < 0) {
            target = heads.length
            heads.push(null)
            colors.push(nextColor())
            before.push(null)
            beforeColors.push(colors[target])
          }
          heads[target] = parent
        }
        if (target !== lane) merges.push(target)
      }
    }
    while (before.length < heads.length) {
      before.push(null)
      beforeColors.push(colors[before.length - 1] || laneColor)
    }
    while (colors.length < heads.length) colors.push(laneColor)
    rows.push({
      commit,
      lane,
      color: laneColor,
      before,
      after: heads.slice(),
      beforeColors,
      laneColors: colors.slice(),
      converge,
      merges,
    })
  }
  let maxLane = 0
  for (const row of rows) {
    if (row.lane > maxLane) maxLane = row.lane
    if (row.before.length - 1 > maxLane) maxLane = row.before.length - 1
    if (row.after.length - 1 > maxLane) maxLane = row.after.length - 1
    for (const i of row.converge) if (i > maxLane) maxLane = i
    for (const i of row.merges) if (i > maxLane) maxLane = i
  }
  const laneW = maxLane > 7 ? Math.max(8, Math.floor(100 / (maxLane + 1))) : 14
  const graphW = 7 + maxLane * laneW + 9
  return { rows, maxLane, laneW, graphW }
}

function gitRelDir(raw) {
  let rel = normPath(raw)
  if (!rel) return null
  if (rel.indexOf("./") === 0) rel = rel.slice(2)
  if (rel === ".git") return ""
  if (!rel.endsWith("/.git")) return null
  return rel.slice(0, -5)
}

function validRelDir(relDir) {
  if (!relDir || relDir.charAt(0) === "/") return false
  return !relDir.split("/").some((part) => !part || part === "." || part === ".." || part.charAt(0) === "." || SKIP_DIRS[part])
}
function parseStatusBatch(stdout, count, statusEnd, nextMark) {
  const blocks = String(stdout || "").split(nextMark)
  const out = []
  for (let i = 0; i < count; i++) {
    const block = blocks[i]
    if (block === undefined) break
    const at = block.lastIndexOf(statusEnd)
    if (at < 0) continue
    const statusText = block.slice(0, at)
    const rest = block.slice(at + statusEnd.length)
    const nl = rest.indexOf("\n")
    const code = parseInt(nl >= 0 ? rest.slice(0, nl) : rest, 10)
    const commitText = nl >= 0 ? rest.slice(nl + 1) : ""
    out.push({ index: i, statusText, code, commitText })
  }
  return out
}

module.exports = {
  parseStatusBatch,
  LANE_COLORS,
  SKIP_DIRS,
  isWindowsPath,
  normPath,
  toNative,
  pathKey,
  joinPath,
  baseName,
  relativePath,
  shellQuote,
  statusInfo,
  parseStatus,
  parseWorktrees,
  makeStatusSignature,
  parseDecorations,
  parseGraphCommits,
  buildGraphRows,
  gitRelDir,
  validRelDir,
}
