const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const {
  SKIP_DIRS,
  isWindowsPath,
  normPath,
  toNative,
  pathKey,
  joinPath,
  baseName,
  relativePath,
  shellQuote,
  parseStatus,
  parseWorktrees,
  makeStatusSignature,
  parseGraphCommits,
  buildGraphRows,
  gitRelDir,
  validRelDir,
  parseStatusBatch,
} = require("./lib/parse")

module.exports = plugin.defineWindow((ctx) => {
  const I18n = ctx.GetService("I18n")
  const Process = ctx.GetService("Process")
  const Server = ctx.GetService("Server")
  const Store = ctx.GetService("Store")
  const Workspace = ctx.GetService("Workspace")
  const Sessions = ctx.GetService("Sessions")
  const Layout = ctx.GetService("Layout")
  const Diff = ctx.GetService("Diff")
  const Menu = ctx.GetService("Menu")
  const Toast = ctx.GetService("Toast")
  const App = ctx.GetService("App")

  const t = (key, params) => I18n.T(key, params)
  const options = ctx.options || {}

  const fetchRaw = Number(options.fetchSeconds)
  const fetchSeconds = Math.min(3600, Math.max(30, Number.isFinite(fetchRaw) ? fetchRaw : 300))
  const depthRaw = Number(options.discoverDepth)
  const discoverDepth = Math.min(5, Math.max(1, Number.isFinite(depthRaw) ? depthRaw : 3))
  const GRAPH_PAGE = 50

  const changed = ctx.CreateSignal()
  const hiddenStore = Store.Value("hiddenReposByScope", {})

  let directory = ""
  let hiddenOpen = false
  let reposOpen = true
  let repos = []
  let loading = false
  let refreshing = false
  let scanningError = ""
  let fetchingAll = false
  let stopped = false
  let pollTimer
  let autoTimer
  const messages = {}
  const actionsBusy = {}
  const expanded = {}
  const diffTabs = {}
  let diffSeq = 0
  let selectedRepoId = ""
  let lastDiscoveryAt = 0
  let remotePosix = null
  let hiddenSnapshot = {}
  let hiddenSnapshotScope = ""
  const restoresInFlight = {}
  let graphOpen = true
  const graphs = {}

  function errorMessage(cause) {
    if (cause && typeof cause === "object" && "message" in cause) return String(cause.message)
    return String(cause)
  }

  function pad2(value) {
    return String(value).padStart(2, "0")
  }

  function formatClock(ts) {
    const date = new Date(ts)
    return pad2(date.getHours()) + ":" + pad2(date.getMinutes())
  }






  function worktreeKey(repo, path) {
    return repo.id + "|" + pathKey(path)
  }



  function routedDirectory() {
    try {
      const session = Sessions.Routed()
      if (session && typeof session.directory === "string" && session.directory) return session.directory
    } catch {}
    return directory
  }

  function scopeKey() {
    return pathKey(directory || routedDirectory())
  }

  function hiddenMap() {
    const all = hiddenStore.Get()
    const scoped = all && typeof all === "object" && !Array.isArray(all) ? all[scopeKey()] : undefined
    return scoped && typeof scoped === "object" && !Array.isArray(scoped) ? scoped : {}
  }

  function saveHidden(next) {
    const all = { ...(hiddenStore.Get() || {}) }
    all[scopeKey()] = next
    hiddenStore.Set(all)
  }

  function isHidden(id) {
    return Object.prototype.hasOwnProperty.call(hiddenMap(), id)
  }

  function dropHiddenRepos() {
    for (const repo of repos) {
      if (!isHidden(repo.id)) continue
      if (selectedRepoId === repo.id) selectedRepoId = ""
      delete graphs[repo.id]
      delete messages[repo.id]
    }
    repos = repos.filter((repo) => !isHidden(repo.id))
    sortRepos()
  }

  function resetHiddenSnapshot() {
    hiddenSnapshotScope = scopeKey()
    hiddenSnapshot = { ...hiddenMap() }
  }

  function restoreHiddenRepo(id, entry) {
    if (!entry || !entry.root) {
      task.spawn(() => refreshAll(false, true))
      return
    }
    const root = entry.root
    const repoId = pathKey(root)
    if (isHidden(repoId)) return
    const scanDir = directory || routedDirectory()
    if (!repos.some((repo) => repo.id === repoId)) {
      repos.push({
        id: repoId,
        root,
        name: entry.name || baseName(root),
        rel: relativePath(scanDir, root),
        worktrees: [],
        loading: true,
      })
      sortRepos()
      changed.Fire()
    }
    if (restoresInFlight[repoId]) return
    restoresInFlight[repoId] = true
    task.spawn(async () => {
      try {
        let loaded
        try {
          loaded = await loadRepo(root, scanDir)
        } catch (cause) {
          loaded = failedRepo(root, scanDir, cause)
        }
        if (stopped || isHidden(repoId)) return
        const index = repos.findIndex((repo) => repo.id === repoId)
        if (index >= 0) repos[index] = loaded
        else repos.push(loaded)
        sortRepos()
        const current = selectedRepo()
        if (current && current.id === repoId && graphOpen && !graphs[repoId]) {
          task.spawn(() => loadGraph(current, GRAPH_PAGE, false))
        }
        changed.Fire()
      } finally {
        delete restoresInFlight[repoId]
      }
    })
  }

  function syncHiddenRepos() {
    const scope = scopeKey()
    const next = hiddenMap()
    const prev = hiddenSnapshotScope === scope ? hiddenSnapshot : { ...next }
    hiddenSnapshotScope = scope
    hiddenSnapshot = { ...next }
    dropHiddenRepos()
    for (const id of Object.keys(prev)) {
      if (!Object.prototype.hasOwnProperty.call(next, id)) restoreHiddenRepo(id, prev[id])
    }
    const current = selectedRepo()
    if (current && graphOpen && !graphs[current.id]) {
      task.spawn(() => loadGraph(current, GRAPH_PAGE, false))
    }
  }

  function hideRepo(repo) {
    const next = { ...hiddenMap() }
    next[repo.id] = { root: repo.root, name: repo.name || baseName(repo.root), rel: repo.rel || "" }
    saveHidden(next)
    syncHiddenRepos()
    changed.Fire()
  }

  function unhideRepo(id) {
    const entry = hiddenMap()[id]
    const next = { ...hiddenMap() }
    delete next[id]
    saveHidden(next)
    syncHiddenRepos()
    changed.Fire()
    if (entry) restoreHiddenRepo(id, entry)
    else task.spawn(() => refreshAll(false, true))
  }


  function responseData(response) {
    const body = response && response.json
    if (body && typeof body === "object" && "data" in body) return body.data
    return body
  }

  function responseError(response) {
    if (!response) return "request failed"
    if (response.error) return String(response.error)
    const body = response.json
    if (body && typeof body === "object") {
      if (body.message) return String(body.message)
      if (body.error) return String(body.error)
      if (body._tag) return String(body._tag)
    }
    if (response.text) return String(response.text).slice(0, 400)
    return "HTTP " + (response.status || 0)
  }

  function isRemoteServer() {
    try {
      return !Server.IsLocal()
    } catch {
      return false
    }
  }

  function removeShell(options, shellPath) {
    task.spawn(async () => {
      try {
        await Server.RequestAsync("DELETE", shellPath, undefined, options)
      } catch {}
    })
  }

  function createLimiter(max) {
    let active = 0
    const queue = []
    function next() {
      if (active >= max || queue.length === 0) return
      const run = queue.shift()
      active++
      run()
      next()
    }
    return (fn) =>
      new Promise((resolve, reject) => {
        queue.push(() => {
          const done = () => {
            active--
            next()
          }
          Promise.resolve()
            .then(fn)
            .then(
              (value) => {
                resolve(value)
                done()
              },
              (cause) => {
                reject(cause)
                done()
              },
            )
        })
        next()
      })
  }

  async function runShellRemote(command, cwd, timeoutSeconds, attempt = 0) {
    const location = routedDirectory() || directory || cwd
    const options = { directory: location, timeout: Math.min(300, timeoutSeconds + 5) }
    const created = await Server.RequestAsync(
      "POST",
      "/api/shell",
      { command, cwd, timeout: Math.max(1, Math.round(timeoutSeconds * 1000)), metadata: { source: "git-panel" } },
      options,
    )
    if (!created.ok) {
      return { ok: false, code: -1, stdout: "", stderr: "", error: responseError(created), timedOut: false }
    }
    const info = responseData(created)
    if (!info || !info.id) {
      return { ok: false, code: -1, stdout: "", stderr: "", error: responseError(created), timedOut: false }
    }
    const id = String(info.id)
    const shellPath = "/api/shell/" + encodeURIComponent(id)
    const deadline = Date.now() + timeoutSeconds * 1000 + 5000
    let state = info
    let wait = 0.01
    while (state && state.status === "running" && Date.now() < deadline) {
      await task.wait(wait)
      wait = 0.03
      const got = await Server.RequestAsync("GET", shellPath, undefined, options)
      if (!got.ok) {
        removeShell(options, shellPath)
        if (got.status === 404 && attempt < 1) return await runShellRemote(command, cwd, timeoutSeconds, attempt + 1)
        return { ok: false, code: -1, stdout: "", stderr: "", error: responseError(got), timedOut: false }
      }
      state = responseData(got) || state
    }
    if (!state || state.status === "running") {
      removeShell(options, shellPath)
      return { ok: false, code: -1, stdout: "", stderr: "", error: "", timedOut: true }
    }
    let output = ""
    let cursor = 0
    let size = 0
    let outputError = ""
    for (let page = 0; page < 256; page++) {
      const got = await Server.RequestAsync(
        "GET",
        shellPath + "/output?cursor=" + cursor + "&limit=65536",
        undefined,
        options,
      )
      if (!got.ok) {
        outputError = responseError(got)
        break
      }
      const data = responseData(got) || {}
      const chunk = String(data.output || "")
      output += chunk
      size = Number(data.size) || 0
      const next = Number(data.cursor)
      if (!Number.isFinite(next) || next <= cursor) break
      cursor = next
      if (cursor >= size) break
      if (output.length > 8 * 1024 * 1024) break
    }
    removeShell(options, shellPath)
    if (outputError) {
      if (attempt < 1) return await runShellRemote(command, cwd, timeoutSeconds, attempt + 1)
      return { ok: false, code: -1, stdout: output, stderr: "", error: outputError, timedOut: false }
    }
    const code = typeof state.exit === "number" ? state.exit : undefined
    const timedOut = state.status === "timeout"
    return {
      ok: state.status === "exited" && code === 0,
      code,
      stdout: output,
      stderr: "",
      error: timedOut ? "timed out" : "",
      timedOut,
    }
  }

  async function runGitRemote(cwd, args, timeoutSeconds, extraEnv) {
    const env = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...(extraEnv || {}) }
    const command = [
      "env",
      ...Object.keys(env).map((key) => shellQuote(key + "=" + env[key])),
      "git",
      ...args.map(shellQuote),
    ].join(" ")
    return runShellRemote(command, cwd, timeoutSeconds)
  }

  async function runGit(cwd, args, timeoutSeconds = 20, extraEnv) {
    try {
      if (isRemoteServer()) return await runGitRemote(cwd, args, timeoutSeconds, extraEnv)
      const result = await Process.RunAsync({
        program: "git",
        args,
        cwd,
        env: { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...(extraEnv || {}) },
        timeout: timeoutSeconds,
      })
      return {
        ok: result.ok === true,
        code: result.code,
        stdout: result.stdout || "",
        stderr: result.stderr || "",
        error: result.error,
        timedOut: result.timedOut === true,
      }
    } catch (cause) {
      return { ok: false, code: -1, stdout: "", stderr: "", error: errorMessage(cause), timedOut: false }
    }
  }

  function cleanGitError(result) {
    const parts = []
    if (result && result.stderr) parts.push(String(result.stderr).trim())
    if (result && result.stdout) parts.push(String(result.stdout).trim())
    if (result && result.error) parts.push(String(result.error).trim())
    if (result && result.timedOut) parts.push("timed out")
    let text = parts.filter(Boolean).join("\n")
    if (!text) text = "git failed" + (result && typeof result.code === "number" ? " (code " + result.code + ")" : "")
    text = text.replace(/\r/g, "")
    return text.length > 400 ? text.slice(0, 400) + "…" : text
  }





  const GIT_FILES_MARK = "__GIT_PANEL_GIT_FILES__"



  async function isStandaloneRepoFile(abs) {
    const res = await runGit(abs, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"], 10)
    if (!res.ok) return false
    const [gitDir, commonDir] = String(res.stdout || "").trim().split(/\r?\n/)
    return !!gitDir && !!commonDir && pathKey(gitDir) === pathKey(commonDir)
  }

  async function ensureRemotePosix(cwd) {
    if (remotePosix === true) return
    const probe = await runShellRemote("uname -s", cwd, 10)
    const system = String(probe.stdout || "").trim()
    if (!probe.ok || !/^(Darwin|Linux|FreeBSD|OpenBSD|NetBSD)$/.test(system)) throw new Error(t("remote.unsupported"))
    remotePosix = true
  }

  async function discoverRepos(root, onFound) {
    if (!root) return []
    const found = []
    const seen = {}
    let visited = 0
    const maxDirs = 500

    function remember(abs) {
      if (found.length >= 80) return
      const key = pathKey(abs)
      if (seen[key]) return
      seen[key] = true
      found.push(abs)
      if (onFound) onFound(abs)
    }

    async function scan(rel, depth) {
      if (visited >= maxDirs || found.length >= 80) return
      visited++
      let entries = []
      try {
        entries = await Workspace.ListDirAsync(rel ? rel : undefined)
      } catch {
        return
      }
      if (!Array.isArray(entries) || entries.length === 0) return

      let gitEntry = null
      for (const entry of entries) {
        if (entry && entry.name === ".git") {
          gitEntry = entry
          break
        }
      }
      if (gitEntry) {
        const abs = joinPath(root, rel)
        if (gitEntry.isDir || (await isStandaloneRepoFile(abs))) remember(abs)
      }

      if (depth >= discoverDepth) return
      for (const entry of entries) {
        if (!entry || !entry.isDir) continue
        const name = String(entry.name || "")
        if (!name || name.charAt(0) === ".") continue
        if (SKIP_DIRS[name]) continue
        await scan(rel ? rel + "/" + name : name, depth + 1)
      }
    }

    let foundByFind = false
    if (isRemoteServer()) {
      await ensureRemotePosix(root)
      const pruneNames = Object.keys(SKIP_DIRS).filter((name) => name !== ".git" && name.charAt(0) !== ".")
      const pruneGroup = pruneNames.map((name) => "-name " + shellQuote(name)).join(" -o ")
      const walk = `find . -mindepth 1 -maxdepth ${discoverDepth + 1} \\( -name '.*' ! -name .git \\) -prune -o \\( ${pruneGroup} \\) -prune -o -name .git`
      const expression = `${walk} -type d -print0 -prune 2>/dev/null; printf '\\000${GIT_FILES_MARK}\\000'; ${walk} -type f -print0 2>/dev/null`
      const res = await runShellRemote(expression, root, 20)
      if (res.ok || String(res.stdout || "").trim()) {
        foundByFind = true
        const text = String(res.stdout || "")
        const markAt = text.indexOf("\u0000" + GIT_FILES_MARK + "\u0000")
        const dirPart = markAt >= 0 ? text.slice(0, markAt) : text
        const filePart = markAt >= 0 ? text.slice(markAt + GIT_FILES_MARK.length + 2) : ""
        for (const raw of dirPart.split("\u0000")) {
          if (found.length >= 80) break
          const relDir = gitRelDir(raw)
          if (relDir === null) continue
          if (relDir === "") remember(root)
          else if (validRelDir(relDir)) remember(joinPath(root, relDir))
        }
        for (const raw of filePart.split("\u0000")) {
          if (found.length >= 80) break
          const relDir = gitRelDir(raw)
          if (relDir === null || relDir === "" || !validRelDir(relDir)) continue
          const abs = joinPath(root, relDir)
          if (await isStandaloneRepoFile(abs)) remember(abs)
        }
      }
    }
    if (!foundByFind) await scan("", 0)

    // If the folder itself sits inside a repository (opened subfolder), include that repo.
    const top = await runGit(root, ["rev-parse", "--show-toplevel"], 10)
    if (top.ok) {
      const line = String(top.stdout || "").trim().split(/\r?\n/).pop() || ""
      const native = toNative(line)
      if (native) remember(native)
    }

    return found
  }


  async function loadRepo(root, dir) {
    const wtResult = await runGit(root, ["worktree", "list", "--porcelain"], 15)
    let worktrees = wtResult.ok ? parseWorktrees(wtResult.stdout) : []
    if (worktrees.length === 0) {
      worktrees = [{ path: root, branch: "", detached: false, bare: false, prunable: false }]
    }
    const withStatus = await Promise.all(
      worktrees.map(async (worktree, index) => {
        const [status, commit] = await Promise.all([
          runGit(worktree.path, ["status", "--porcelain=v1", "--branch", "-z", "--untracked-files=all"], 15),
          runGit(worktree.path, ["log", "-1", "--format=%s"], 10),
        ])
        const parsed = status.ok ? parseStatus(status.stdout) : null
        const commitLine = commit.ok ? String(commit.stdout || "").trim().split(/\r?\n/)[0] || "" : ""
        const branch =
          (parsed && parsed.branch) || worktree.branch || (parsed && parsed.detached ? "HEAD" : worktree.detached ? "HEAD" : "?")
        return {
          path: worktree.path,
          main: index === 0 && !worktree.bare,
          bare: worktree.bare,
          prunable: worktree.prunable,
          detached: Boolean((parsed && parsed.detached) || worktree.detached),
          branch,
          upstream: parsed ? parsed.upstream : "",
          ahead: parsed ? parsed.ahead : 0,
          behind: parsed ? parsed.behind : 0,
          dirty: parsed ? parsed.dirty : 0,
          staged: parsed ? parsed.staged : 0,
          unstaged: parsed ? parsed.unstaged : 0,
          untracked: parsed ? parsed.untracked : 0,
          stagedFiles: parsed ? parsed.stagedFiles : [],
          workingFiles: parsed ? parsed.workingFiles : [],
          lastCommit: commitLine,
          error: status.ok ? "" : cleanGitError(status),
          statusSignature: makeStatusSignature(status.ok, status.code, status.stdout || "", commit.ok ? commit.stdout || "" : ""),
        }
      }),
    )
    return {
      id: pathKey(root),
      root,
      name: baseName(root),
      rel: relativePath(dir, root),
      worktrees: withStatus,
      loading: false,
    }
  }

  function sortRepos() {
    repos.sort((a, b) => a.rel.localeCompare(b.rel))
  }

  function failedRepo(root, dir, cause) {
    return {
      id: pathKey(root),
      root,
      name: baseName(root),
      rel: relativePath(dir, root),
      loading: false,
      worktrees: [
        {
          path: root,
          main: true,
          bare: false,
          prunable: false,
          detached: false,
          branch: "?",
          upstream: "",
          ahead: 0,
          behind: 0,
          dirty: 0,
          staged: 0,
          unstaged: 0,
          untracked: 0,
          stagedFiles: [],
          workingFiles: [],
          lastCommit: "",
          error: errorMessage(cause),
        },
      ],
    }
  }

  function applyWorktreeStatus(worktree, statusText, code, commitText) {
    const ok = code === 0
    const signature = makeStatusSignature(ok, code, statusText, commitText)
    if (worktree.statusSignature === signature) return false
    worktree.statusSignature = signature
    const parsed = ok ? parseStatus(statusText) : null
    const commitLine = String(commitText || "").trim().split(/\r?\n/)[0] || ""
    worktree.branch =
      (parsed && parsed.branch) || worktree.branch || (parsed && parsed.detached ? "HEAD" : worktree.detached ? "HEAD" : "?")
    worktree.upstream = parsed ? parsed.upstream : worktree.upstream || ""
    worktree.ahead = parsed ? parsed.ahead : 0
    worktree.behind = parsed ? parsed.behind : 0
    worktree.dirty = parsed ? parsed.dirty : 0
    worktree.staged = parsed ? parsed.staged : 0
    worktree.unstaged = parsed ? parsed.unstaged : 0
    worktree.untracked = parsed ? parsed.untracked : 0
    worktree.stagedFiles = parsed ? parsed.stagedFiles : []
    worktree.workingFiles = parsed ? parsed.workingFiles : []
    worktree.detached = Boolean((parsed && parsed.detached) || worktree.detached)
    if (commitLine || !worktree.lastCommit) worktree.lastCommit = commitLine
    worktree.error = ok ? "" : cleanGitError({ stderr: statusText, stdout: "", error: "" })
    return true
  }

  async function refreshRemoteStatuses() {
    const worktrees = []
    for (const repo of repos) {
      for (const worktree of repo.worktrees || []) {
        if (worktree && worktree.path) worktrees.push(worktree)
      }
    }
    if (worktrees.length === 0) return false
    const statusEnd = "\u0000__GIT_PANEL_STATUS__"
    const nextMark = "\u0000__GIT_PANEL_NEXT__\n"
    const lines = worktrees.map((worktree) => {
      const path = shellQuote(worktree.path)
      return (
        `env GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git -C ${path} status --porcelain=v1 --branch -z --untracked-files=all; ` +
        `printf '\\000__GIT_PANEL_STATUS__%s\\n' "$?"; ` +
        `env GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git -C ${path} log -1 --format=%s; ` +
        `printf '\\000__GIT_PANEL_NEXT__\\n'`
      )
    })
    const res = await runShellRemote(lines.join("; "), directory || routedDirectory(), 30)
    if (!res.ok && !String(res.stdout || "").trim()) return false
    let changedAny = false
    for (const item of parseStatusBatch(res.stdout, worktrees.length, statusEnd, nextMark)) {
      if (applyWorktreeStatus(worktrees[item.index], item.statusText, item.code, item.commitText)) changedAny = true
    }
    return changedAny
  }

  function repoStatusEqual(a, b) {
    if (!a || !b || !a.worktrees || !b.worktrees || a.worktrees.length !== b.worktrees.length) return false
    for (let i = 0; i < a.worktrees.length; i++) {
      const x = a.worktrees[i]
      const y = b.worktrees[i]
      if (!x || !y) return false
      if (
        x.path !== y.path ||
        x.main !== y.main ||
        x.bare !== y.bare ||
        x.prunable !== y.prunable ||
        x.branch !== y.branch ||
        x.upstream !== y.upstream ||
        x.ahead !== y.ahead ||
        x.behind !== y.behind ||
        x.dirty !== y.dirty ||
        x.staged !== y.staged ||
        x.unstaged !== y.unstaged ||
        x.untracked !== y.untracked ||
        x.detached !== y.detached ||
        x.lastCommit !== y.lastCommit ||
        x.error !== y.error ||
        x.statusSignature !== y.statusSignature
      ) {
        return false
      }
    }
    return true
  }

  async function refreshAll(showLoading, rescan = true) {
    if (refreshing || stopped) return
    refreshing = true
    const dir = routedDirectory()
    if (dir) directory = dir
    const scanDir = directory

    if (!rescan) {
      let statusChanged = false
      const hadError = scanningError !== ""
      try {
        if (isRemoteServer()) {
          statusChanged = await refreshRemoteStatuses()
        } else {
          const loaded = await Promise.all(repos.map((repo) => loadRepo(repo.root, scanDir)))
          if (!stopped) {
            const same =
              loaded.length === repos.length && loaded.every((repo, index) => repoStatusEqual(repos[index], repo))
            repos = loaded
            sortRepos()
            statusChanged = !same
          }
        }
        scanningError = ""
      } catch (cause) {
        scanningError = errorMessage(cause)
        statusChanged = true
      } finally {
        refreshing = false
        if (!stopped && (statusChanged || hadError)) changed.Fire()
      }
      return
    }

    lastDiscoveryAt = Date.now()
    if (showLoading || repos.length === 0) loading = true
    changed.Fire()

    const previous = {}
    for (const repo of repos) previous[repo.id] = repo
    const seen = {}
    const pending = new Set()
    const loadLimit = createLimiter(isRemoteServer() ? 3 : 8)

    function onFound(root) {
      const id = pathKey(root)
      if (seen[id]) return
      seen[id] = true
      if (isHidden(id)) return
      let item = previous[id] || repos.find((repo) => repo.id === id)
      if (item) {
        item.loading = true
      } else {
        item = {
          id,
          root,
          name: baseName(root),
          rel: relativePath(scanDir, root),
          worktrees: [],
          loading: true,
        }
        repos.push(item)
      }
      sortRepos()
      const current = selectedRepo()
      if (current && current.id === id && graphOpen && !graphs[id]) {
        task.spawn(() => loadGraph(current, GRAPH_PAGE, false))
      }
      changed.Fire()

      const job = (async () => {
        let loaded
        try {
          loaded = await loadLimit(() => loadRepo(root, scanDir))
        } catch (cause) {
          loaded = failedRepo(root, scanDir, cause)
        }
        if (stopped || isHidden(id)) return
        const index = repos.findIndex((repo) => repo.id === id)
        if (index >= 0) repos[index] = loaded
        else repos.push(loaded)
        sortRepos()
        changed.Fire()
      })()
      pending.add(job)
      job.finally(() => pending.delete(job))
    }

    try {
      await discoverRepos(scanDir, onFound)
      await Promise.all(Array.from(pending))
      if (!stopped) {
        const next = repos.filter((repo) => seen[repo.id] && !isHidden(repo.id))
        for (const repo of next) repo.loading = false
        repos = next
        sortRepos()
        scanningError = ""
        const current = selectedRepo()
        if (current && graphOpen && !graphs[current.id]) {
          task.spawn(() => loadGraph(current, GRAPH_PAGE, false))
        }
      }
    } catch (cause) {
      if (!stopped) scanningError = errorMessage(cause)
    } finally {
      refreshing = false
      loading = false
      if (!stopped) changed.Fire()
    }
  }

  function setMessage(repoId, kind, text) {
    messages[repoId] = { kind, text }
  }

  async function fetchAll() {
    if (fetchingAll || stopped) return
    if (repos.length === 0) await refreshAll(false, true)
    const list = repos.slice()
    if (list.length === 0) return
    fetchingAll = true
    let okCount = 0
    let errorCount = 0
    for (const repo of list) {
      if (stopped) break
      const result = await runGit(repo.root, ["fetch", "--all", "--prune"], 60)
      if (result.ok) okCount++
      else errorCount++
    }
    fetchingAll = false
    if (okCount > 0 || errorCount > 0) await refreshAll(false, false)
  }

  const GIT_PULL_ENV = { GIT_MERGE_AUTOEDIT: "no" }

  async function runAction(repo, worktree, action) {
    const key = pathKey(worktree.path) + "|" + action
    if (actionsBusy[key]) return
    actionsBusy[key] = true
    changed.Fire()
    const args =
      action === "pull" ? ["pull"] : action === "push" ? ["push"] : ["fetch", "--all", "--prune"]
    const result = await runGit(worktree.path, args, 90, action === "pull" ? GIT_PULL_ENV : undefined)
    delete actionsBusy[key]
    if (result.ok) {
      const done = t("action.done." + action)
      setMessage(repo.id, "success", done)
      Toast.Success(t("toast.done"), done)
    } else {
      const text = cleanGitError(result)
      setMessage(repo.id, "error", text)
      Toast.Error(t("toast.error"), text)
    }
    changed.Fire()
    await refreshAll(false, false)
    if (graphOpen && selectedRepoId === repo.id) {
      const g = graphs[repo.id]
      task.spawn(() => loadGraph(repo, (g && g.limit) || GRAPH_PAGE, true))
    }
  }

  async function runSync(repo, worktree) {
    const key = pathKey(worktree.path) + "|sync"
    if (actionsBusy[key]) return
    if (actionsBusy[pathKey(worktree.path) + "|pull"] || actionsBusy[pathKey(worktree.path) + "|push"]) return
    actionsBusy[key] = true
    changed.Fire()
    let ok = true
    let errorText = ""
    if (worktree.behind > 0) {
      const pull = await runGit(worktree.path, ["pull"], 90, GIT_PULL_ENV)
      if (!pull.ok) {
        ok = false
        errorText = cleanGitError(pull)
      }
    }
    if (ok && worktree.ahead > 0) {
      const push = await runGit(worktree.path, ["push"], 90)
      if (!push.ok) {
        ok = false
        errorText = cleanGitError(push)
      }
    }
    delete actionsBusy[key]
    if (ok) {
      const done = t("action.done.sync")
      setMessage(repo.id, "success", done)
      Toast.Success(t("toast.done"), done)
    } else {
      setMessage(repo.id, "error", errorText)
      Toast.Error(t("toast.error"), errorText)
    }
    changed.Fire()
    await refreshAll(false, false)
    if (graphOpen && selectedRepoId === repo.id) {
      const g = graphs[repo.id]
      task.spawn(() => loadGraph(repo, (g && g.limit) || GRAPH_PAGE, true))
    }
  }

  function busyActionFor(worktree) {
    const key = pathKey(worktree.path)
    for (const action of ["sync", "pull", "push", "fetch"]) {
      if (actionsBusy[key + "|" + action]) return action
    }
    return ""
  }

  function busyKeyFor(action) {
    if (action === "pull") return "action.pulling"
    if (action === "push") return "action.pushing"
    if (action === "sync") return "action.syncing"
    return "action.fetching"
  }

  function syncTooltip(worktree) {
    if (worktree.behind > 0 && worktree.ahead > 0) {
      return t("sync.both", { behind: worktree.behind, ahead: worktree.ahead })
    }
    if (worktree.behind > 0) return t("sync.pull", { count: worktree.behind })
    return t("sync.push", { count: worktree.ahead })
  }

  function menuButton(repo, worktree, menuKey) {
    const busy = Boolean(busyActionFor(worktree))
    return ui.iconButton({
      key: menuKey,
      icon: "more",
      label: t("menu.more"),
      help: t("menu.more"),
      size: "small",
      variant: "ghost",
      disabled: busy,
      opacity: busy ? 0.55 : 1,
      onPress: () => {
        task.spawn(async () => {
          let picked = null
          try {
            picked = await Menu.OpenAsync({
              anchorKey: menuKey,
              label: t("menu.more"),
              items: [
                { id: "pull", title: t("action.pull") },
                { id: "push", title: t("action.push") },
                { id: "fetch", title: t("action.fetch") },
                { id: "hide", title: t("action.hide"), danger: true },
              ],
            })
          } catch {}
          if (picked === "hide") {
            hideRepo(repo)
            return
          }
          if (picked === "pull" || picked === "push" || picked === "fetch") {
            await runAction(repo, worktree, picked)
          }
        })
      },
    })
  }

  function isExpanded(key) {
    return expanded[key] === true
  }

  function toggleExpanded(key) {
    expanded[key] = !isExpanded(key)
    changed.Fire()
  }

  function openWorkspaceFile(sessionId, absPath) {
    const rel = relativePath(directory, absPath)
    const workspacePath = rel && rel !== "." && !/^[A-Za-z]:\//.test(rel) && rel.charAt(0) !== "/" ? rel : absPath
    try {
      Workspace.OpenFile(sessionId, workspacePath, { preview: false })
    } catch (cause) {
      Toast.Error(t("toast.error"), errorMessage(cause))
    }
  }

  async function buildPatch(record) {
    if (record.untracked) {
      const res = await runGit(record.worktreePath, ["diff", "--no-index", "--no-color", "--", "/dev/null", record.relPath], 20)
      if (!res.ok && !String(res.stdout || "").trim()) return { text: "", error: cleanGitError(res) }
      return { text: res.stdout || "", error: "" }
    }
    const args = ["diff", "--no-ext-diff", "--no-color", "--find-renames"]
    if (record.staged) args.push("--cached")
    args.push("--")
    if (record.oldPath) args.push(record.oldPath, record.relPath)
    else args.push(record.relPath)
    const res = await runGit(record.worktreePath, args, 20)
    if (!res.ok) return { text: "", error: cleanGitError(res) }
    return { text: res.stdout || "", error: "" }
  }

  function openFileDiff(repo, worktree, file, staged) {
    const instance = "d" + (++diffSeq)
    const absPath = joinPath(worktree.path, file.path)
    const record = {
      instance,
      repoId: repo.id,
      worktreePath: worktree.path,
      absPath,
      relPath: file.path,
      oldPath: file.oldPath || "",
      staged: Boolean(staged),
      untracked: Boolean(file.untracked),
      letter: file.letter,
      color: file.color,
      deleted: Boolean(file.deleted),
      title: baseName(file.path),
      loading: true,
      error: "",
      empty: false,
      document: null,
    }
    diffTabs[instance] = record
    try {
      Layout.OpenPanel("diff", { instance })
    } catch {}
    changed.Fire()
    task.spawn(async () => {
      try {
        const patch = await buildPatch(record)
        if (patch.error) {
          record.error = patch.error
          record.empty = false
          record.loading = false
        } else if (!patch.text || !String(patch.text).trim()) {
          record.error = ""
          record.empty = true
          record.loading = false
          record.document = null
        } else {
          record.document = Diff.FromPatch(patch.text)
          record.error = ""
          record.empty = false
          record.loading = false
        }
      } catch (cause) {
        record.error = errorMessage(cause)
        record.loading = false
      }
      if (!stopped) changed.Fire()
    })
  }

  function fileRow(repo, worktree, file, staged) {
    const prefix = "wt-" + worktreeKey(repo, worktree.path)
    const absPath = joinPath(worktree.path, file.path)
    const display = relativePath(directory, absPath)
    const displayNorm = normPath(display)
    const fileBase = baseName(file.path)
    const dirPart = displayNorm.length > fileBase.length ? displayNorm.slice(0, displayNorm.length - fileBase.length - 1) : ""
    const dirLabel = isWindowsPath(worktree.path) ? dirPart.replace(/\//g, "\\") : dirPart
    const segments = [
      {
        text: fileBase,
        size: 12,
        weight: "medium",
        color: file.deleted ? "text-weaker" : "text-base",
        strike: file.deleted ? true : undefined,
      },
    ]
    if (dirLabel) {
      segments.push({
        text: "  " + dirLabel,
        size: 11,
        color: "text-weaker",
        strike: file.deleted ? true : undefined,
      })
    }
    const rowKey = prefix + "-file-" + (staged ? "s" : "w") + "-" + file.path
    return ui.row(
      {
        key: rowKey,
        w: "full",
        gap: 6,
        align: "center",
        py: 3,
        px: 4,
        radius: 6,
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        label: fileBase,
        onPress: () => {
          task.spawn(() => openFileDiff(repo, worktree, file, staged))
        },
      },
      [
        ui.icon("file:" + fileBase, { key: "ico", size: 14, color: "icon-weak" }),
        ui.rich(segments, { key: "txt", size: 12, grow: 1, minW: 0, noWrap: true, truncate: true }),
        ui.text(file.letter, { key: "letter", size: 11, weight: "semibold", color: file.color, noWrap: true }),
      ],
    )
  }

  function fileGroup(repo, worktree, suffix, title, files, staged) {
    if (!files || files.length === 0) return null
    const groupKey = "wt-" + worktreeKey(repo, worktree.path) + ":" + suffix
    const open = isExpanded(groupKey)
    const children = [
      ui.row(
        {
          key: groupKey + "-head",
          w: "full",
          gap: 6,
          align: "center",
          py: 4,
          px: 4,
          radius: 6,
          hover: "surface-hover",
          cursor: "pointer",
          role: "button",
          label: title,
          onPress: () => toggleExpanded(groupKey),
        },
        [
          ui.icon(open ? "chevron-down" : "chevron-right", { key: "chev", size: 12, color: "icon-weak" }),
          ui.text(title, {
            key: "title",
            size: 12,
            weight: "semibold",
            color: "text-strong",
            grow: 1,
            minW: 0,
            noWrap: true,
            truncate: true,
          }),
          ui.badge({ key: "count", text: String(files.length) }),
        ],
      ),
    ]
    if (open) {
      children.push(
        ui.virtualList({
          key: groupKey + "-files",
          w: "full",
          count: files.length,
          estimatedRowHeight: 24,
          version: String(changed.Version()) + ":" + files.length,
          scrollY: false,
          rowKey: (index) => (index < files.length ? files[index].path : String(index)),
          renderRow: (index) => fileRow(repo, worktree, files[index], staged),
        }),
      )
    }
    return ui.col({ key: groupKey, w: "full", gap: 2 }, children)
  }

  function worktreeContent(repo, worktree, isMain, menuKey) {
    const wtKey = worktreeKey(repo, worktree.path)
    const prefix = "wt-" + wtKey
    const dirty = worktree.dirty > 0
    const branchLabel = (worktree.branch || "?") + (dirty ? "*" : "")

    const top = []
    if (isMain) {
      top.push(
        ui.box(
          {
            key: prefix + "-name",
            grow: 1,
            minW: 0,
            px: 2,
            py: 2,
            radius: 4,
            hover: "surface-hover",
            cursor: "pointer",
            role: "button",
            label: repo.name,
            help: t("graph.selectHint"),
            onPress: () => selectGraphRepo(repo),
          },
          [
            ui.text(repo.name, {
              key: "text",
              size: 13,
              weight: "semibold",
              color: repo.id === selectedRepoId ? "text-interactive" : "text-strong",
              noWrap: true,
              truncate: true,
            }),
          ],
        ),
      )
    }
    top.push(ui.icon("git", { key: prefix + "-icon", size: 14, color: "icon-weak" }))
    top.push(
      ui.text(branchLabel, {
        key: prefix + "-branch",
        size: 12,
        weight: "semibold",
        color: worktree.detached ? "text-weak" : "text-strong",
        noWrap: true,
        truncate: true,
        grow: isMain ? undefined : 1,
        minW: isMain ? undefined : 0,
        maxW: isMain ? 160 : undefined,
      }),
    )
    if (worktree.ahead > 0 || worktree.behind > 0) {
      const syncText = worktree.behind + "↓ " + worktree.ahead + "↑"
      const syncBusy = Boolean(actionsBusy[pathKey(worktree.path) + "|sync"])
      top.push(
        ui.row(
          {
            key: prefix + "-sync",
            gap: 4,
            align: "center",
            px: 2,
            radius: 4,
            hover: "surface-hover",
            cursor: "pointer",
            role: "button",
            label: t("action.sync"),
            help: syncTooltip(worktree),
            onPress: () => {
              task.spawn(() => runSync(repo, worktree))
            },
          },
          [
            ui.icon("sync", {
              key: "sync-icon",
              size: 14,
              color: syncBusy ? "icon-weaker" : "icon-weak",
            }),
            ui.text(syncText, {
              key: "sync-text",
              size: 12,
              weight: "medium",
              color: syncBusy ? "text-weaker" : "text-weak",
              noWrap: true,
              tabular: true,
            }),
          ],
        ),
      )
    }
    if (!isMain) top.push(ui.badge({ key: prefix + "-badge", text: t("repo.worktree") }))
    top.push(menuButton(repo, worktree, menuKey))

    const children = [ui.row({ key: prefix + "-top", w: "full", gap: 6, align: "center" }, top)]

    const statusLine = []
    if (worktree.error) {
      statusLine.push(
        ui.text(t("repo.unavailable"), {
          key: prefix + "-unavailable",
          size: 11,
          color: "status-danger",
          noWrap: true,
          help: worktree.error,
        }),
      )
    }
    const busyAction = busyActionFor(worktree)
    if (busyAction) {
      statusLine.push(
        ui.row({ key: prefix + "-busy", gap: 4, align: "center" }, [
          ui.loader({ size: 10 }),
          ui.text(t(busyKeyFor(busyAction)), { size: 11, color: "text-weak", noWrap: true }),
        ]),
      )
    }
    if (statusLine.length) {
      children.push(ui.row({ key: prefix + "-status", w: "full", gap: 8, align: "center", wrap: true }, statusLine))
    }

    const showPath = !isMain || (repo.rel && repo.rel !== repo.name && repo.rel !== ".")
    if (showPath) {
      const pathLabel = relativePath(directory, worktree.path)
      children.push(
        ui.text(pathLabel, {
          key: prefix + "-path",
          size: 11,
          color: "text-weaker",
          noWrap: true,
          truncate: true,
          help: worktree.path,
        }),
      )
    }

    if (worktree.lastCommit) {
      children.push(
        ui.text(worktree.lastCommit, {
          key: prefix + "-commit",
          size: 11,
          color: "text-weaker",
          noWrap: true,
          truncate: true,
          help: worktree.lastCommit,
        }),
      )
    }

    const stagedGroup = fileGroup(repo, worktree, "staged", t("group.staged"), worktree.stagedFiles || [], true)
    if (stagedGroup) children.push(stagedGroup)
    const changesGroup = fileGroup(repo, worktree, "changes", t("group.changes"), worktree.workingFiles || [], false)
    if (changesGroup) children.push(changesGroup)

    return children
  }

  function repoCard(repo) {
    if (repo.loading && (!repo.worktrees || repo.worktrees.length === 0)) {
      return ui.col(
        {
          key: repo.id,
          w: "full",
          gap: 6,
          pad: 10,
          fill: "surface-1",
          radius: 10,
          border: "border-weak",
        },
        [
          ui.row({ key: repo.id + "-top", w: "full", gap: 6, align: "center" }, [
            ui.icon("git", { key: "icon", size: 14, color: "icon-weak" }),
            ui.text(repo.name, {
              key: "name",
              size: 13,
              weight: "semibold",
              color: "text-strong",
              noWrap: true,
              truncate: true,
              grow: 1,
              minW: 0,
            }),
            ui.loader({ key: "loader", size: 12 }),
          ]),
          ui.text(t("repo.loading"), { key: "status", size: 11, color: "text-weak" }),
        ],
      )
    }
    const children = []
    const mainWorktree = repo.worktrees[0]
    if (mainWorktree) {
      const mainMenuKey = "wt-menu-" + worktreeKey(repo, mainWorktree.path)
      for (const node of worktreeContent(repo, mainWorktree, true, mainMenuKey)) {
        children.push(node)
      }
    }
    for (const worktree of repo.worktrees.slice(1)) {
      const wtKey = worktreeKey(repo, worktree.path)
      const menuKey = "wt-menu-" + wtKey
      children.push(
        ui.col(
          {
            key: "wt-" + wtKey,
            w: "full",
            gap: 4,
            pad: 8,
            fill: "surface-2",
            radius: 8,
          },
          worktreeContent(repo, worktree, false, menuKey),
        ),
      )
    }
    const message = messages[repo.id]
    if (message) {
      children.push(
        ui.text(message.text, {
          key: "msg",
          size: 11,
          color: message.kind === "error" ? "status-danger" : "status-success",
          wrap: true,
          maxLines: 4,
        }),
      )
    }
    return ui.col(
      {
        key: repo.id,
        w: "full",
        gap: 6,
        pad: 10,
        fill: "surface-1",
        radius: 10,
        border: "border-weak",
      },
      children,
    )
  }

  function renderDiffPanel(view, props) {
    const record = diffTabs[props.instance]
    if (!record) {
      return ui.col({ key: "diff-missing", w: "full", h: "full", pad: 24 }, [
        ui.text(t("diff.missing"), { size: 12, color: "text-weak", wrap: true }),
      ])
    }
    const header = ui.row({ key: "diff-header", w: "full", gap: 8, align: "center", px: 12, py: 8 }, [
      ui.icon("file:" + record.title, { key: "diff-icon", size: 14, color: "icon-weak" }),
      ui.text(record.title, {
        key: "diff-title",
        size: 13,
        weight: "semibold",
        color: "text-strong",
        noWrap: true,
        truncate: true,
        grow: 1,
        minW: 0,
        help: record.absPath,
      }),
      ui.text(record.staged ? t("diff.staged") : t("diff.changes"), {
        key: "diff-kind",
        size: 11,
        color: "text-weaker",
        noWrap: true,
      }),
      ui.button({
        key: "diff-open-file",
        text: t("diff.openFile"),
        size: "small",
        variant: "ghost",
        onPress: () => openWorkspaceFile(props.sessionId, record.absPath),
      }),
    ])

    const body = []
    if (record.loading) {
      body.push(
        ui.row({ key: "diff-loading", w: "full", pad: 24, gap: 8, align: "center", justify: "center" }, [
          ui.loader({ size: 16 }),
          ui.text(t("diff.loading"), { size: 12, color: "text-weak" }),
        ]),
      )
    } else if (record.error) {
      body.push(
        ui.text(t("diff.error", { message: record.error }), {
          key: "diff-error",
          size: 12,
          color: "status-danger",
          wrap: true,
          pad: 12,
        }),
      )
    } else if (record.empty) {
      body.push(
        ui.text(t("diff.empty"), { key: "diff-empty", size: 12, color: "text-weak", wrap: true, pad: 12 }),
      )
    } else if (record.document) {
      body.push(
        ui.diffView({
          key: "diff-view",
          diff: record.document,
          mode: Diff.Mode(),
          w: "full",
          grow: 1,
          minH: 0,
        }),
      )
    }

    return ui.frame({ key: "diff-panel", w: "full", h: "full", direction: "col", fill: "bg-base" }, [
      header,
      ui.divider({ key: "diff-rule", color: "border-weak" }),
      ui.col({ key: "diff-body", w: "full", grow: 1, minH: 0 }, body),
    ])
  }

  function selectedRepo() {
    if (repos.length === 0) return undefined
    let repo = undefined
    for (const item of repos) {
      if (item.id === selectedRepoId) {
        repo = item
        break
      }
    }
    if (!repo) {
      repo = repos[0]
      selectedRepoId = repo.id
    }
    return repo
  }

  function selectGraphRepo(repo) {
    selectedRepoId = repo.id
    graphOpen = true
    changed.Fire()
    const existing = graphs[repo.id]
    if (!existing || (!existing.loading && (!existing.rows || existing.rows.length === 0))) {
      task.spawn(() => loadGraph(repo, (existing && existing.limit) || GRAPH_PAGE, false))
    }
  }

  function toggleGraphPanel() {
    graphOpen = !graphOpen
    changed.Fire()
    if (graphOpen) {
      const repo = selectedRepo()
      const existing = repo ? graphs[repo.id] : undefined
      if (repo && (!existing || (!existing.loading && (!existing.rows || existing.rows.length === 0)))) {
        task.spawn(() => loadGraph(repo, (existing && existing.limit) || GRAPH_PAGE, false))
      }
    }
  }

  function relativeCommitTime(ms) {
    const diff = ms - Date.now()
    const abs = Math.abs(diff)
    const minute = 60000
    const hour = 3600000
    const day = 86400000
    let unit = "second"
    let size = 1000
    if (abs >= 365 * day) {
      unit = "year"
      size = 365 * day
    } else if (abs >= 30 * day) {
      unit = "month"
      size = 30 * day
    } else if (abs >= 7 * day) {
      unit = "week"
      size = 7 * day
    } else if (abs >= day) {
      unit = "day"
      size = day
    } else if (abs >= hour) {
      unit = "hour"
      size = hour
    } else if (abs >= minute) {
      unit = "minute"
      size = minute
    }
    let value = Math.round(diff / size)
    if (value === 0) value = -1
    try {
      return I18n.RelativeTime(value, unit)
    } catch {
      return ""
    }
  }




  async function loadGraph(repo, limit, force) {
    if (!repo || stopped) return
    const current = graphs[repo.id]
    if (current && current.loading) return
    if (!force && current && current.limit >= limit && !current.error && current.rows && current.rows.length > 0) return
    const previous = current || {}
    graphs[repo.id] = {
      loading: true,
      loadingMore: Boolean(previous.rows && previous.rows.length > 0),
      error: "",
      commits: previous.commits || [],
      rows: previous.rows || [],
      maxLane: previous.maxLane || 0,
      limit,
      laneW: previous.laneW || 14,
      graphW: previous.graphW || 20,
      remotes: previous.remotes || [],
    }
    changed.Fire()
    try {
      const logArgs = [
        "log",
        "--all",
        "--date-order",
        "--max-count=" + limit,
        "--shortstat",
        "--diff-merges=first-parent",
        "--pretty=format:%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%B",
      ]
      const [logResult, remoteResult] = await Promise.all([
        runGit(repo.root, logArgs, 30),
        runGit(repo.root, ["remote"], 10),
      ])
      if (!logResult.ok) throw new Error(cleanGitError(logResult))
      const remotes = remoteResult.ok
        ? String(remoteResult.stdout || "")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean)
        : []
      const commits = parseGraphCommits(logResult.stdout, remotes)
      const built = buildGraphRows(commits)
      graphs[repo.id] = {
        loading: false,
        loadingMore: false,
        error: "",
        commits,
        rows: built.rows,
        maxLane: built.maxLane,
        limit,
        laneW: built.laneW,
        graphW: built.graphW,
        remotes,
      }
    } catch (cause) {
      graphs[repo.id] = {
        loading: false,
        loadingMore: false,
        error: errorMessage(cause),
        commits: previous.commits || [],
        rows: previous.rows || [],
        maxLane: previous.maxLane || 0,
        limit,
        laneW: previous.laneW || 14,
        graphW: previous.graphW || 20,
        remotes: previous.remotes || [],
      }
    }
    if (!stopped) changed.Fire()
  }

  function refBadge(ref, key) {
    const border = ref.kind === "tag" ? "status-warning" : ref.kind === "remote" ? "status-info" : "accent"
    return ui.box({ key, px: 5, py: 1, radius: 7, fill: "surface-3", border }, [
      ui.text(ref.name, { key: "text", size: 10, weight: "semibold", color: "text-strong", noWrap: true }),
    ])
  }

  function commitDetailsNode(commit) {
    const ms = commit.time
    const rel = relativeCommitTime(ms)
    let abs = ""
    try {
      abs = I18n.Date(ms, "dateTime")
    } catch {
      abs = ""
    }
    const children = []
    children.push(
      ui.row({ key: "who", w: "full", gap: 6, align: "center" }, [
        ui.text(commit.author || "—", {
          key: "author",
          size: 12,
          weight: "semibold",
          color: "text-strong",
          noWrap: true,
          truncate: true,
          grow: 1,
          minW: 0,
        }),
        ui.text(rel, { key: "rel", size: 11, color: "text-weak", noWrap: true }),
      ]),
    )
    if (abs) children.push(ui.text(abs, { key: "abs", size: 11, color: "text-weaker", noWrap: true }))
    children.push(ui.divider({ key: "rule", color: "border-weak" }))
    children.push(
      ui.text(commit.fullMessage || commit.subject || "", {
        key: "msg",
        size: 12,
        color: "text-base",
        wrap: true,
        maxLines: 12,
      }),
    )
    if (commit.files > 0) {
      const segments = [{ text: t("graph.filesChanged", { count: commit.files }), color: "text-weak" }]
      if (commit.insertions > 0) {
        segments.push({ text: ", " + t("graph.insertions", { count: commit.insertions }), color: "status-success" })
      }
      if (commit.deletions > 0) {
        segments.push({ text: ", " + t("graph.deletions", { count: commit.deletions }), color: "status-danger" })
      }
      children.push(ui.rich(segments, { key: "stats", size: 11, wrap: true, tabular: true }))
    } else {
      children.push(ui.text(t("graph.noStats"), { key: "stats-none", size: 11, color: "text-weaker" }))
    }
    if (commit.refs.length) {
      children.push(
        ui.row(
          { key: "refs", w: "full", gap: 4, wrap: true, align: "center" },
          commit.refs.map((ref, index) => refBadge(ref, "det-ref-" + index)),
        ),
      )
    }
    children.push(
      ui.row({ key: "hash", w: "full", gap: 6, align: "center" }, [
        ui.text(commit.short, { key: "short", size: 11, color: "text-weak", mono: true, noWrap: true }),
      ]),
    )
    return ui.col({ key: "commit-details", w: 340, maxW: 340, gap: 6 }, children)
  }

  function graphCellFor(row, laneW, graphW) {
    const H = 28
    const x = (index) => 7 + index * laneW
    const parts = []
    const addLine = (key, cx, top, height, color, width) => {
      parts.push(
        ui.box({
          key,
          pin: { left: Math.round(cx - (width || 2) / 2), top: Math.round(top) },
          w: width || 2,
          h: Math.max(1, Math.round(height)),
          fill: color,
          radius: 1,
          opacity: 0.85,
        }),
      )
    }
    const addConnector = (key, x1, x2, color) => {
      const left = Math.min(x1, x2)
      const width = Math.abs(x2 - x1)
      if (width < 1) return
      parts.push(
        ui.box({
          key,
          pin: { left: Math.round(left), top: Math.round(H / 2 - 1) },
          w: Math.max(1, Math.round(width)),
          h: 2,
          fill: color,
          radius: 1,
          opacity: 0.85,
        }),
      )
    }
    const count = Math.max(row.before.length, row.after.length, row.lane + 1)
    for (let i = 0; i < count; i++) {
      if (i === row.lane) continue
      const b = row.before[i]
      const a = row.after[i]
      const col = row.beforeColors[i] || row.laneColors[i] || row.color
      if (b === row.commit.hash) {
        addLine("ct-" + i, x(i), 0, H / 2, col)
        addConnector("cc-" + i, x(i), x(row.lane), col)
      } else if (b != null && a != null) {
        addLine("v-" + i, x(i), 0, H, col)
      } else if (b != null && a == null) {
        addLine("vt-" + i, x(i), 0, H / 2, col)
      } else if (b == null && a != null && row.merges.indexOf(i) < 0) {
        addLine("vb-" + i, x(i), H / 2, H / 2, col)
      }
    }
    if (row.before[row.lane] === row.commit.hash) addLine("dt", x(row.lane), 0, H / 2, row.color)
    if (row.after[row.lane] != null) addLine("db", x(row.lane), H / 2, H / 2, row.color)
    for (const j of row.merges) {
      const col = row.laneColors[j] || row.color
      if (row.before[j] == null && row.after[j] != null) addLine("mb-" + j, x(j), H / 2, H / 2, col)
      addConnector("mc-" + j, x(row.lane), x(j), col)
    }
    const merge = row.commit.parents.length > 1
    parts.push(
      ui.box({
        key: "dot",
        pin: { left: Math.round(x(row.lane) - 4), top: Math.round(H / 2 - 4) },
        w: 8,
        h: 8,
        radius: 4,
        fill: merge ? "bg-base" : row.color,
        border: merge ? row.color : undefined,
        borderWidth: merge ? 2 : undefined,
      }),
    )
    return ui.box({ key: "graph-cell", w: graphW, h: H }, parts)
  }

  function commitRowNode(repo, row, graph) {
    const commit = row.commit
    const badges = []
    const shown = commit.refs.slice(0, 2)
    for (let i = 0; i < shown.length; i++) badges.push(refBadge(shown[i], "ref-" + i))
    if (commit.refs.length > shown.length) {
      badges.push(ui.text("+" + (commit.refs.length - shown.length), { key: "ref-more", size: 10, color: "text-weaker", noWrap: true }))
    }
    const rowNode = ui.row(
      {
        key: "row-" + commit.hash,
        w: "full",
        gap: 0,
        align: "center",
        hover: "surface-hover",
      },
      [
        graphCellFor(row, graph.laneW, graph.graphW),
        ui.col({ key: "content", grow: 1, minW: 0, justify: "center", h: 28, pr: 8 }, [
          ui.row({ key: "line", w: "full", gap: 4, align: "center" }, [
            ui.text(commit.subject || "(no message)", {
              key: "subject",
              size: 12,
              color: "text-base",
              noWrap: true,
              truncate: true,
              grow: 1,
              minW: 0,
            }),
            ...badges,
          ]),
        ]),
      ],
    )
    return ui.tooltip({ key: "tip-" + commit.hash, side: "bottom", align: "start", gap: 4 }, [rowNode, commitDetailsNode(commit)])
  }

  function panelHeight(props) {
    return props && typeof props.height === "number" && props.height > 0
      ? Math.max(180, Math.min(420, Math.round(props.height * 0.4)))
      : 300
  }

  function graphPanelNode(props, fill) {
    const repo = selectedRepo()
    const open = graphOpen
    const g = repo ? graphs[repo.id] : undefined
    const headerChildren = [
      ui.icon(open ? "chevron-down" : "chevron-right", { key: "chev", size: 12, color: "icon-weak" }),
      ui.text(repo ? repo.name : t("graph.title"), {
        key: "repo",
        size: 12,
        weight: "semibold",
        color: "text-strong",
        grow: 1,
        minW: 0,
        noWrap: true,
        truncate: true,
        help: repo ? repo.root : undefined,
      }),
    ]
    if (open && g && g.loading && (!g.rows || g.rows.length === 0)) {
      headerChildren.push(ui.loader({ key: "loading", size: 12 }))
    }
    const header = ui.row(
      {
        key: "graph-head",
        w: "full",
        h: 32,
        px: 12,
        gap: 8,
        align: "center",
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        label: repo ? repo.name : t("graph.title"),
        onPress: toggleGraphPanel,
      },
      headerChildren,
    )
    const parts = [ui.divider({ key: "graph-rule", color: "border-weak" }), header]
    if (open) {
      const content = []
      let listNode = null
      if (!repo) {
        content.push(
          ui.row({ key: "graph-no-repo", pad: 20, justify: "center" }, [
            ui.text(t("graph.noRepo"), { size: 12, color: "text-weak" }),
          ]),
        )
      } else if (!g || (g.loading && (!g.rows || g.rows.length === 0))) {
        content.push(
          ui.row({ key: "graph-loading", pad: 20, gap: 8, align: "center", justify: "center" }, [
            ui.loader({ size: 16 }),
            ui.text(t("graph.loading"), { size: 12, color: "text-weak" }),
          ]),
        )
      } else if (g.error && (!g.rows || g.rows.length === 0)) {
        content.push(
          ui.text(t("graph.error", { message: g.error }), {
            key: "graph-error",
            pad: 12,
            size: 12,
            color: "status-danger",
            wrap: true,
          }),
        )
      } else if (!g.commits || g.commits.length === 0) {
        content.push(
          ui.row({ key: "graph-empty", pad: 20, justify: "center" }, [
            ui.text(t("graph.empty"), { size: 12, color: "text-weak" }),
          ]),
        )
      } else {
        const graph = { laneW: g.laneW, graphW: g.graphW }
        const rows = g.rows || []
        const hasMore = g.commits.length >= g.limit
        listNode = ui.virtualList({
          key: "graph-list",
          w: "full",
          grow: fill ? 1 : undefined,
          h: fill ? undefined : panelHeight(props),
          minH: 0,
          count: rows.length + (hasMore ? 1 : 0),
          estimatedRowHeight: 28,
          version:
            repo.id +
            ":" +
            g.limit +
            ":" +
            rows.length +
            ":" +
            (g.loadingMore ? "1" : "0") +
            ":" +
            changed.Version(),
          scrollY: true,
          rowKey: (index) => (index < rows.length ? rows[index].commit.hash : "graph-more"),
          renderRow: (index) => {
            if (index < rows.length) return commitRowNode(repo, rows[index], graph)
            return ui.row({ key: "graph-more", w: "full", pad: 8, justify: "center" }, [
              ui.button({
                text: t("graph.loadMore"),
                size: "small",
                variant: "ghost",
                loading: g.loadingMore,
                disabled: g.loadingMore,
                onPress: () => {
                  task.spawn(() => loadGraph(repo, g.limit + GRAPH_PAGE, true))
                },
              }),
            ])
          },
        })
      }
      if (listNode) {
        parts.push(listNode)
      } else {
        parts.push(
          ui.col(
            fill
              ? { key: "graph-body", w: "full", grow: 1, minH: 0, scrollY: true, gap: 0, pb: 8 }
              : { key: "graph-body", w: "full", h: panelHeight(props), minH: 0, scrollY: true, gap: 0, pb: 8 },
            content,
          ),
        )
      }
    }
    const panelProps = { key: "graph-panel", w: "full", gap: 0 }
    if (fill && open) {
      panelProps.grow = 1
      panelProps.minH = 0
    }
    return ui.col(panelProps, parts)
  }

  function hiddenSectionNode() {
    const hidden = hiddenMap()
    const ids = Object.keys(hidden)
    if (ids.length === 0) return null
    ids.sort((a, b) => String(hidden[a].name || a).localeCompare(String(hidden[b].name || b)))
    const children = [
      ui.divider({ key: "hidden-rule", color: "border-weak" }),
      ui.row(
        {
          key: "hidden-head",
          w: "full",
          h: 32,
          px: 12,
          gap: 6,
          align: "center",
          hover: "surface-hover",
          cursor: "pointer",
          role: "button",
          label: t("hidden.title", { count: ids.length }),
          onPress: () => {
            hiddenOpen = !hiddenOpen
            changed.Fire()
          },
        },
        [
          ui.icon(hiddenOpen ? "chevron-down" : "chevron-right", { key: "chev", size: 12, color: "icon-weak" }),
          ui.text(t("hidden.title", { count: ids.length }), {
            key: "title",
            size: 12,
            weight: "semibold",
            color: "text-weak",
            grow: 1,
            minW: 0,
            noWrap: true,
            truncate: true,
          }),
        ],
      ),
    ]
    if (hiddenOpen) {
      for (const id of ids) {
        const entry = hidden[id] || {}
        const name = entry.name || baseName(entry.root || id) || id
        children.push(
          ui.row({ key: "hidden-" + id, w: "full", gap: 6, align: "center", py: 3, px: 12 }, [
            ui.icon("git", { key: "icon", size: 14, color: "icon-weaker" }),
            ui.text(name, {
              key: "name",
              size: 12,
              color: "text-weak",
              grow: 1,
              minW: 0,
              noWrap: true,
              truncate: true,
            }),
            ui.button({
              key: "show",
              text: t("hidden.show"),
              size: "small",
              variant: "ghost",
              onPress: () => unhideRepo(id),
            }),
          ]),
        )
      }
    }
    return ui.col({ key: "hidden", w: "full", gap: 2 }, children)
  }

  function reposSectionHeaderNode() {
    const children = [
      ui.icon(reposOpen ? "chevron-down" : "chevron-right", { key: "chev", size: 12, color: "icon-weak" }),
      ui.text(t("repos.title"), {
        key: "title",
        size: 12,
        weight: "semibold",
        color: "text-strong",
        grow: 1,
        minW: 0,
        noWrap: true,
        truncate: true,
      }),
    ]
    if (repos.length > 0) children.push(ui.badge({ key: "count", text: String(repos.length) }))
    return ui.row(
      {
        key: "repos-head",
        w: "full",
        h: 32,
        px: 12,
        gap: 6,
        align: "center",
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        label: t("repos.title"),
        onPress: () => {
          reposOpen = !reposOpen
          changed.Fire()
        },
      },
      children,
    )
  }

  function panelNode(props) {
    const body = []
    selectedRepo()

    if (loading && repos.length === 0) {
      body.push(
        ui.row({ key: "loading", w: "full", pad: 24, gap: 8, align: "center", justify: "center" }, [
          ui.loader({ size: 16 }),
          ui.text(t("loading"), { size: 12, color: "text-weak" }),
        ]),
      )
    }
    if (scanningError) {
      body.push(
        ui.text(t("error", { message: scanningError }), {
          key: "scan-error",
          size: 12,
          color: "status-danger",
          wrap: true,
        }),
      )
    }
    if (!loading && !scanningError && repos.length === 0 && Object.keys(hiddenMap()).length === 0) {
      body.push(
        ui.col({ key: "empty", w: "full", pad: 24, gap: 8, align: "center" }, [
          ui.icon("git", { size: 24, color: "icon-weaker" }),
          ui.text(t("empty"), { size: 12, color: "text-weak", textAlign: "center", wrap: true }),
        ]),
      )
    }
    for (const repo of repos) {
      body.push(repoCard(repo))
    }
    const header = ui.col({ key: "repos-header-wrap", w: "full", gap: 0 }, [
      reposSectionHeaderNode(),
      ui.divider({ key: "repos-rule", color: "border-weak" }),
    ])
    const hiddenNode = hiddenSectionNode()
    const reposNode = reposOpen
      ? ui.col({ key: "repos-pane", w: "full", h: "full", minH: 0, direction: "col", gap: 0 }, [
          header,
          ui.col({ key: "body", w: "full", grow: 1, minH: 0, scrollY: true, gap: 10, pad: 12 }, body),
        ])
      : header
    const reposWrapper = ui.col(
      { key: "repos-wrap", w: "full", grow: reposOpen ? 1 : undefined, minH: 0, direction: "col", gap: 0 },
      [reposNode],
    )
    const children = [reposWrapper, graphPanelNode(props, !reposOpen)]
    if (hiddenNode) children.push(hiddenNode)
    return ui.frame({ key: "git-frame", w: "full", h: "full", direction: "col", fill: "bg-base" }, children)
  }

  ctx.Disposing.Connect(() => {
    stopped = true
    if (pollTimer) task.cancel(pollTimer)
    if (autoTimer) task.cancel(autoTimer)
  })

  hiddenStore.Changed.Connect(() => {
    syncHiddenRepos()
    changed.Fire()
  })

  Sessions.RoutedChanged.Connect((session) => {
    const next = session && typeof session.directory === "string" ? session.directory : ""
    remotePosix = null
    if (next && next !== directory) {
      directory = next
      resetHiddenSnapshot()
      task.spawn(() => refreshAll(false, true))
    }
    changed.Fire()
  })

  directory = routedDirectory()
  resetHiddenSnapshot()
  task.spawn(() => refreshAll(false, true))

  // Refresh repository status while the panel is visible. Rescan the folder tree rarely.
  task.spawn(async () => {
    while (!stopped) {
      await task.wait(2.5)
      if (stopped) return
      let state = "closed"
      try {
        state = Layout.PanelState("git")
      } catch {}
      if (state !== "visible" && state !== "selected") continue
      const dir = routedDirectory()
      if (dir) directory = dir
      const rescan = lastDiscoveryAt === 0 || Date.now() - lastDiscoveryAt > 60000
      await refreshAll(false, rescan)
    }
  })

  // Automatic fetch like VS Code, always on: first pass soon after start, then every fetchSeconds.
  task.spawn(async () => {
    let first = true
    while (!stopped) {
      await task.wait(first ? Math.min(15, fetchSeconds) : fetchSeconds)
      first = false
      if (stopped) return
      if (fetchingAll) continue
      const dir = routedDirectory()
      if (dir) directory = dir
      if (repos.length === 0) await refreshAll(false, true)
      if (repos.length > 0 && !stopped) await fetchAll()
    }
  })

  ctx.AddPanel({
    id: "git",
    title: t("title"),
    description: t("description"),
    icon: "git",
    order: 10,
    onFocus: () => {
      const dir = routedDirectory()
      if (dir) directory = dir
      task.spawn(() => refreshAll(false, Date.now() - lastDiscoveryAt > 15000))
    },
    render: (view, props) =>
      view.Memo("git-panel", changed.Version() + ":" + Math.round(props.height || 0), () => panelNode(props)),
  })

  ctx.AddPanel({
    id: "diff",
    title: t("diff.title"),
    icon: "git",
    launcher: false,
    list: (sessionId, open) => {
      const ids = Array.isArray(open) ? open : []
      return ids.map((id) => {
        const record = diffTabs[id]
        const tab = { instance: id, title: record ? record.title : t("diff.title") }
        if (record) tab.icon = "file:" + record.title
        return tab
      })
    },
    render: (view, props) =>
      view.Memo("git-diff", changed.Version() + ":" + (props.instance || ""), () => renderDiffPanel(view, props)),
  })

  ctx.AddCommand({
    id: "open",
    title: t("command.open"),
    group: t("title"),
    keywords: "git repository repositories branch worktree pull push fetch репозиторий ветка",
    run: () => {
      Layout.OpenPanel("git")
    },
  })
})
