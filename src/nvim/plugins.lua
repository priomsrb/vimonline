-- Vim Online: running programs, for plugin managers.
--
-- There are no programs in the browser, and starting one never finishes: uv.spawn "succeeds" but
-- never exits, so vim.system():wait() hangs Neovim. This replaces the ways Lua code starts
-- programs (vim.uv.spawn, vim.system, vim.fn.jobstart/system/systemlist):
--   * `git` runs in the page (src/plugins/git.ts), which downloads repositories from GitHub;
--   * `fd` (and `fdfind`) and `rg` run here, in Lua (search.lua), for pickers and search plugins;
--   * anything else fails at once, as if it wasn't installed, and the user is told once.
-- Vimscript calls to system()/jobstart() can't be intercepted; vim-plug and Vundle are replaced
-- instead (plug.vim).
--
-- Runs right after bootstrap.lua, before the user's config.

local chan, plug_vim, search_lua, goto_lua = ...
local search = assert(loadstring(search_lua, '@vimonline/search.lua'))()
local goto51 = assert(loadstring(goto_lua, '@vimonline/goto.lua'))()
local rewrite_goto = goto51.goto_continue
local uv = vim.uv
_G.VimOnline = _G.VimOnline or {}
local M = {}
VimOnline.proc = M

-- This Neovim is built with PUC Lua 5.1, not LuaJIT. Many plugins only use LuaJIT to ask for the
-- OS (jit.os), and lazy.nvim refuses to start without `jit` and a loadable `ffi`. Provide both;
-- ffi calls fail, so code that tries ffi first falls back (lazy.nvim's startup timer does).
if not jit then
  _G.jit = {
    version = 'LuaJIT 2.1 (Vim Online stand-in: this is PUC Lua 5.1)',
    version_num = 20100,
    os = 'Linux',
    arch = 'wasm32',
    status = function() return false end,
    on = function() end,
    off = function() end,
    flush = function() end,
    opt = { start = function() end },
  }
  package.preload.ffi = function()
    local function unavailable()
      error("Vim Online: LuaJIT's ffi isn't available (this Neovim uses PUC Lua 5.1)", 2)
    end
    -- Declarations succeed (cdef only describes C types); calling into C fails. Plugins declare
    -- first and then try the call in pcall, falling back to Lua (plenary.nvim does, unguarded cdef).
    local C = setmetatable({}, { __index = function() unavailable() end })
    return setmetatable({
      os = 'Linux', arch = 'wasm32', abi = function() return false end, C = C, cdef = function() end,
    }, {
      __index = function() return unavailable end,
    })
  end

  -- LuaJIT's string.buffer (snacks.nvim builds picker text and saves its history with it). A buffer
  -- is a userdata, so `#buf` works (Lua 5.1 only calls __len for userdata); encode/decode use
  -- msgpack instead of LuaJIT's own format.
  package.preload['string.buffer'] = function()
    local state = setmetatable({}, { __mode = 'k' }) ---@type table<userdata, { s: string[], n: integer }>
    local B = {}
    local function str(self)
      local st = state[self]
      if #st.s > 1 then st.s = { table.concat(st.s) } end
      return st.s[1] or ''
    end
    function B:put(...)
      local st = state[self]
      for i = 1, select('#', ...) do
        local v = select(i, ...)
        v = type(v) == 'string' and v or tostring(v)
        st.s[#st.s + 1] = v
        st.n = st.n + #v
      end
      return self
    end
    function B:putf(fmt, ...) return self:put(string.format(fmt, ...)) end
    function B:set(s)
      state[self].s, state[self].n = { s }, #s
      return self
    end
    function B:reset() return self:set('') end
    B.free = B.reset
    function B:tostring() return str(self) end
    function B:get(...)
      local s = str(self)
      local n = select('#', ...) > 0 and select(1, ...) or #s
      local out = s:sub(1, n)
      self:set(s:sub(n + 1))
      return out
    end
    function B:skip(n)
      self:set(str(self):sub(n + 1))
      return self
    end
    function B:encode(obj) return self:put(vim.mpack.encode(obj)) end
    function B:decode() return vim.mpack.decode(self:get()) end
    local M = {}
    function M.new()
      local p = newproxy(true)
      local mt = getmetatable(p)
      mt.__index = B
      mt.__len = function(self) return state[self].n end
      mt.__tostring = str
      mt.__concat = function(a, b) return tostring(a) .. tostring(b) end
      state[p] = { s = {}, n = 0 }
      return p
    end
    M.encode = function(obj) return vim.mpack.encode(obj) end
    M.decode = function(s) return vim.mpack.decode(s) end
    return M
  end

  -- noice.nvim (LazyVim's message UI) reads a few Neovim internals through ffi, from its UI event
  -- handler, and keeps them in _G.noice_C. Without them every message raised an error, the error
  -- raised a "Press ENTER" prompt, and that prompt swallowed every key. Stand-ins:
  local probe -- a hidden scratch buffer: changing text fails while text is locked (E565)
  _G.noice_C = setmetatable({
    cmdpreview = false,
    setcursor_mayforce = function() end,
    -- Only used when a message chunk has no highlight id (current Neovim always sends one):
    -- -1 colours and no attributes make an empty highlight.
    syn_attr2entry = function()
      return {
        rgb_ae_attr = 0, cterm_ae_attr = 0, rgb_fg_color = -1, rgb_bg_color = -1, rgb_sp_color = -1,
        cterm_fg_color = 0, cterm_bg_color = 0, hl_blend = -1,
      }
    end,
  }, {
    __index = function(_, key)
      if key ~= 'textlock' then return nil end
      if not (probe and vim.api.nvim_buf_is_valid(probe)) then
        local ok, buf = pcall(vim.api.nvim_create_buf, false, true)
        if not ok then return 1 end
        probe = buf
      end
      return pcall(vim.api.nvim_buf_set_lines, probe, 0, -1, false, {}) and 0 or 1
    end,
  })
end
-- LuaJIT also has a few Lua 5.2 library extensions plugins rely on. (Syntax such as `goto` or
-- "\x1b" escapes can't be added: plugins using it fail to load.)
table.unpack = table.unpack or unpack
table.pack = table.pack or function(...) return { n = select('#', ...), ... } end
if not jit.version:find('^LuaJIT 2%.1 %(Vim Online') then
  -- Real LuaJIT: nothing more to do.
else
  local load51, loadfile51, xpcall51, format51, log51, rep51 = load, loadfile, xpcall, string.format, math.log, string.rep
  local loadstring51 = loadstring
  -- `goto continue` doesn't parse in Lua 5.1: when code fails to load, rewrite those loops
  -- (goto.lua) and try again. Modules come through loadfile (vim._load_package, vim.loader).
  local function retry_goto(src, name, err)
    local fixed = src and rewrite_goto(src)
    if not fixed then return nil, err end
    local f = loadstring51(fixed, name)
    if f then return f end
    return nil, err
  end
  _G.loadstring = function(s, name)
    local f, err = loadstring51(s, name)
    if f or type(s) ~= 'string' then return f, err end
    return retry_goto(s, name or s, err)
  end
  -- load(string [, name, mode, env])
  _G.load = function(chunk, name, mode, env)
    local f, err
    if type(chunk) == 'string' then
      f, err = loadstring(chunk, name)
    else
      f, err = load51(chunk, name)
    end
    if f and env then setfenv(f, env) end
    return f, err
  end
  local dofile51 = dofile
  _G.dofile = function(path)
    if path == nil then return dofile51() end
    local f, err = _G.loadfile(path)
    if not f then error(err, 2) end
    return f()
  end
  -- Code that may yield inside a `for … in` iterator (goto.lua's yielding_for): only files that
  -- use coroutines at all are rewritten, to keep loading fast for everything else.
  local function may_yield_in_for(src)
    return (src:find('coroutine', 1, true) or src:find('async', 1, true) or src:find('yield', 1, true))
      and src:find('%f[%w]for%f[%W].-%f[%w]in%f[%W]') ~= nil
  end
  _G.loadfile = function(path, mode, env)
    local f, err
    local h = type(path) == 'string' and io.open(path, 'rb')
    if h then
      local src = h:read('*a')
      h:close()
      -- loadfile skips a #! line; keep it as an empty line so line numbers stay.
      if src:sub(1, 1) == '#' then src = src:gsub('^[^\n]*', '', 1) end
      local name = '@' .. path
      local fixed = may_yield_in_for(src) and goto51.yielding_for(src) or nil
      if fixed then
        f, err = loadstring51(fixed, name)
        if not f then f, err = retry_goto(fixed, name, err) end
      end
      if not f then
        f, err = loadstring51(src, name)
        if not f then f, err = retry_goto(src, name, err) end
      end
    else
      f, err = loadfile51(path)
    end
    if f and env then setfenv(f, env) end
    return f, err
  end
  -- vim.loader keeps compiled modules: drop what it compiled before these rewrites existed (or
  -- changed), so those modules are read again through loadfile above.
  do
    local stamp = vim.fn.stdpath('cache') .. '/vimonline-lua51-rewrites-2'
    if vim.fn.filereadable(stamp) == 0 then
      vim.fn.delete(vim.fn.stdpath('cache') .. '/luac', 'rf')
      vim.fn.mkdir(vim.fn.stdpath('cache'), 'p')
      vim.fn.writefile({}, stamp)
    end
  end
  -- xpcall(f, handler, args...)
  _G.xpcall = function(f, handler, ...)
    if select('#', ...) == 0 then return xpcall51(f, handler) end
    local args = table.pack(...)
    return xpcall51(function() return f(unpack(args, 1, args.n)) end, handler)
  end
  -- string.format('%s', non-string) calls tostring() in LuaJIT.
  string.format = function(fmt, ...)
    local ok, res = pcall(format51, fmt, ...)
    if ok then return res end
    local args = table.pack(...)
    for i = 1, args.n do
      if type(args[i]) ~= 'string' and type(args[i]) ~= 'number' then args[i] = tostring(args[i]) end
    end
    return format51(fmt, unpack(args, 1, args.n))
  end
  math.log = function(x, base)
    if base then return log51(x) / log51(base) end
    return log51(x)
  end
  string.rep = function(s, n, sep)
    if not sep or sep == '' or n <= 1 then return rep51(s, n) end
    return rep51(s .. sep, n - 1) .. s
  end

  -- LuaJIT can yield from inside pcall(); Lua 5.1 can't ("attempt to yield across
  -- metamethod/C-call boundary"), and async code (lazy.nvim's tasks) does exactly that. Inside a
  -- coroutine, pcall/xpcall run the function in a helper coroutine and pass its yields on, and
  -- coroutine.running() reports the coroutine the code logically runs in (like coxpcall).
  local co_create, co_resume, co_status, co_running, co_yield =
    coroutine.create, coroutine.resume, coroutine.status, coroutine.running, coroutine.yield
  local pcall51 = pcall
  local parent = setmetatable({}, { __mode = 'k' })

  local function finish(co, handler, ok, ...)
    if co_status(co) == 'dead' then
      if ok or not handler then return ok, ... end
      return false, handler(...)
    end
    -- The function yielded: yield the same values from here, then resume it with the answer.
    return finish(co, handler, co_resume(co, co_yield(...)))
  end

  local function run(f, handler, ...)
    -- A Lua closure: 5.1 coroutines can't start with a C function (pcall(require, …)).
    local co = co_create(function(...) return f(...) end)
    parent[co] = co_running()
    return finish(co, handler, co_resume(co, ...))
  end

  _G.pcall = function(f, ...)
    if not co_running() then return pcall51(f, ...) end
    return run(f, nil, ...)
  end
  local xpcall52 = _G.xpcall
  _G.xpcall = function(f, handler, ...)
    if not co_running() then return xpcall52(f, handler, ...) end
    return run(f, handler, ...)
  end
  coroutine.running = function()
    local co = co_running()
    while co and parent[co] do co = parent[co] end
    return co
  end
end

local function notify(event, ...)
  vim.rpcnotify(chan, 'vimonline_' .. event, ...)
end

--- Split a shell command line into words (quotes and backslashes only).
local function shell_words(s)
  local words, cur, quote, i, any = {}, {}, nil, 1, false
  while i <= #s do
    local c = s:sub(i, i)
    if quote then
      if c == quote then
        quote = nil
      elseif c == '\\' and quote == '"' and i < #s then
        i = i + 1
        cur[#cur + 1] = s:sub(i, i)
      else
        cur[#cur + 1] = c
      end
    elseif c == "'" or c == '"' then
      quote, any = c, true
    elseif c == '\\' and i < #s then
      i = i + 1
      cur[#cur + 1] = s:sub(i, i)
      any = true
    elseif c:match('%s') then
      if #cur > 0 or any then words[#words + 1] = table.concat(cur) end
      cur, any = {}, false
    else
      cur[#cur + 1] = c
    end
    i = i + 1
  end
  if #cur > 0 or any then words[#words + 1] = table.concat(cur) end
  return words
end

--- A command as a list of words. Strings go through a shell normally: strip `sh -c` wrappers
--- and `cd dir &&` prefixes (returned as cwd).
local function argv(cmd, cwd)
  local words = type(cmd) == 'table' and vim.deepcopy(cmd) or shell_words(tostring(cmd))
  if #words >= 3 and vim.fs.basename(words[1]):match('^[bz]?a?sh$') and words[2]:match('^%-%a*c$') then
    words = shell_words(words[3])
  end
  while words[1] == 'cd' and words[3] == '&&' do
    cwd = words[2]
    words = vim.list_slice(words, 4)
  end
  return words, cwd
end

local function program(words)
  return words[1] and vim.fs.basename(tostring(words[1])):gsub('%.exe$', '') or ''
end

--- Programs run in Lua, here: name -> function(args, cwd) -> { code, stdout, stderr }.
local lua_programs = {
  fd = search.fd, fdfind = search.fd, rg = search.rg,
  -- The shell built-in, for `sh -c 'ulimit -n'` (Neovim's :checkhealth). Emscripten allows 4096
  -- open files.
  ulimit = function() return { code = 0, stdout = '4096\n', stderr = '' } end,
}

--- Can we run this (git in the page, or one of lua_programs)?
local function can_run(words)
  local name = program(words)
  return name == 'git' or lua_programs[name] ~= nil
end

--- A Lua program's result, or a failed run's if it throws.
local function run_lua(words, cwd)
  local ok, r = pcall(lua_programs[program(words)], vim.list_slice(words, 2), cwd or uv.cwd())
  if ok then return r end
  return { code = 1, stdout = '', stderr = tostring(r) }
end

local told = {} ---@type table<string, string> program -> where it was first asked for (for debugging)
M.told = told
local untold = {} ---@type string[] programs asked for since the last message
--- Tell the user (once per program) that something wanted a program we don't have. Programs asked
--- for together (curl, wget, gh by one plugin) share one message.
local function unavailable(words)
  local name = program(words)
  if told[name] then return end
  told[name] = debug.traceback('', 3)
  table.insert(untold, '`' .. name .. '`')
  if #untold > 1 then return end
  vim.defer_fn(function()
    local names = untold
    untold = {}
    local list = #names == 1 and names[1]
      or table.concat(names, ', ', 1, #names - 1) .. ' and ' .. names[#names]
    VimOnline.notify(
      ("Vim Online: %s %s available in the browser (there are no programs here; only git, fd and rg are emulated)."):format(
        list, #names == 1 and "isn't" or "aren't"
      ),
      vim.log.levels.WARN
    )
  end, 100)
end

--- The commit lazy-lock.json pins a plugin to, for `git clone … <dir>` run by lazy.nvim.
--- lazy.nvim clones the branch and then checks out the locked commit. Once GitHub's API limit is
--- used up, the page can only list a branch through jsDelivr, whose copy can be months old, but it
--- can still list an exact commit. So the page clones the locked commit instead (Repos.clone).
--- This covers configs bootstrapping lazy.nvim itself too (lazy isn't loaded yet: default paths).
local function lazy_locked_commit(args)
  if args[1] ~= 'clone' or #args < 3 then return nil end
  local config = package.loaded['lazy.core.config']
  local opts = config and type(config.options) == 'table' and config.options or {}
  local root = type(opts.root) == 'string' and opts.root or vim.fn.stdpath('data') .. '/lazy'
  local file = type(opts.lockfile) == 'string' and opts.lockfile or vim.fn.stdpath('config') .. '/lazy-lock.json'
  local dir = vim.fs.normalize(args[#args])
  if vim.fs.dirname(dir) ~= vim.fs.normalize(root) then return nil end
  local ok, lock = pcall(function() return vim.json.decode(table.concat(vim.fn.readfile(file), '\n')) end)
  local entry = ok and type(lock) == 'table' and lock[vim.fs.basename(dir)]
  local sha = type(entry) == 'table' and entry.commit
  return type(sha) == 'string' and sha:match('^%x+$') and #sha == 40 and sha or nil
end

--- The arguments to send to the page's git.
local function git_args(words)
  local args = vim.list_slice(words, 2)
  local sha = lazy_locked_commit(args)
  if sha then table.insert(args, 2, '--vimonline-commit=' .. sha) end
  return args
end

local pending = {}
local next_id = 0

--- Run git in the page (or a Lua program here). `cb({code, stdout, stderr})` is called on the
--- main loop.
local function run(words, cwd, cb)
  if program(words) ~= 'git' then
    vim.schedule(function() cb(run_lua(words, cwd)) end)
    return
  end
  next_id = next_id + 1
  pending[next_id] = cb
  notify('git', next_id, git_args(words), cwd or uv.cwd())
end

--- Does this git command download (and so take a while)? Global options before the subcommand
--- (-C dir, -c x=y, --git-dir dir, …) are skipped.
local SLOW_GIT = {
  clone = true, fetch = true, pull = true, checkout = true, switch = true, reset = true, merge = true,
  ['ls-remote'] = true, submodule = true, rebase = true, restore = true,
}
local function git_downloads(words)
  local i = 2
  while words[i] and words[i]:sub(1, 1) == '-' do
    local a = words[i]
    i = i + ((a == '-C' or a == '-c' or a == '--git-dir' or a == '--work-tree' or a == '--namespace') and 2 or 1)
  end
  return SLOW_GIT[words[i] or ''] == true
end

--- Called by the page when a git command finishes.
function M.done(id, result)
  local cb = pending[id]
  pending[id] = nil
  if cb then vim.schedule(function() cb(result) end) end
end

--- Run git and wait for it (blocks Neovim; the page keeps working), or a Lua program.
local function run_sync(words, cwd)
  if program(words) ~= 'git' then return run_lua(words, cwd) end
  return vim.rpcrequest(chan, 'vimonline_git_sync', git_args(words), cwd or uv.cwd())
end

local function lines(s)
  return vim.split(s or '', '\n', { plain = true })
end

-- v:shell_error is read-only, so Lua code sees our exit codes through a wrapped vim.v.
local shell_error
do
  local real_v = vim.v
  vim.v = setmetatable({}, {
    __index = function(_, k)
      if k == 'shell_error' and shell_error ~= nil then return shell_error end
      return real_v[k]
    end,
    __newindex = function(_, k, v) real_v[k] = v end,
  })
end

-- vim.fn.system / systemlist ----------------------------------------------------------------

local real_system, real_systemlist = vim.fn.system, vim.fn.systemlist

vim.fn.system = function(cmd, ...)
  local words, cwd = argv(cmd)
  if not can_run(words) then
    shell_error = nil
    unavailable(words)
    return real_system(cmd, ...)
  end
  local r = run_sync(words, cwd)
  shell_error = r.code
  return r.stdout .. r.stderr
end

vim.fn.systemlist = function(cmd, ...)
  local words, cwd = argv(cmd)
  if not can_run(words) then
    shell_error = nil
    unavailable(words)
    return real_systemlist(cmd, ...)
  end
  local r = run_sync(words, cwd)
  shell_error = r.code
  local out = lines(r.stdout .. r.stderr)
  if out[#out] == '' then out[#out] = nil end
  return out
end

local real_executable = vim.fn.executable
vim.fn.executable = function(name)
  if name == 'git' or lua_programs[name] then return 1 end
  return real_executable(name)
end
-- And a path to go with it (callers run `exepath('rg')`; the name is what's matched when it runs).
local real_exepath = vim.fn.exepath
vim.fn.exepath = function(name)
  if name == 'git' or lua_programs[name] then return '/usr/bin/' .. name end
  return real_exepath(name)
end

-- io.popen ---------------------------------------------------------------------------------------
-- Lua's own way to run a program (grug-far asks `rg --version` this way). There's no shell to run
-- it in: what we can run gives its output as a file to read; anything else fails, as before.
local real_popen = io.popen
io.popen = function(cmd, mode)
  local words, cwd = argv(cmd)
  if (mode or 'r'):find('w') or not can_run(words) then
    unavailable(words)
    return real_popen(cmd, mode)
  end
  local r = run_sync(words, cwd)
  local data, pos = r.stdout or '', 1
  local f = {}
  local function read_one(fmt)
    fmt = type(fmt) == 'string' and fmt:gsub('^%*', '') or fmt
    if pos > #data and fmt ~= 'a' then return nil end
    if fmt == 'a' then
      local s = data:sub(pos)
      pos = #data + 1
      return s
    elseif type(fmt) == 'number' then
      local s = data:sub(pos, pos + fmt - 1)
      pos = pos + fmt
      return s
    elseif fmt == 'n' then
      local s, e = data:find('^%s*[-+]?%d+%.?%d*[eE]?[-+]?%d*', pos)
      if not s then return nil end
      pos = e + 1
      return tonumber(data:sub(s, e))
    end
    local nl = data:find('\n', pos, true) or (#data + 1)
    local s = data:sub(pos, fmt == 'L' and nl or nl - 1)
    pos = nl + 1
    return s
  end
  function f:read(...)
    local fmts = select('#', ...) > 0 and { ... } or { 'l' }
    local out = {}
    for i, fmt in ipairs(fmts) do out[i] = read_one(fmt) end
    return unpack(out, 1, #fmts)
  end
  function f:lines(fmt)
    return function() return read_one(fmt or 'l') end
  end
  function f:close() return r.code == 0 or nil, 'exit', r.code end
  function f:write() return nil, 'not writable' end
  function f:flush() return true end
  function f:setvbuf() return true end
  function f:seek() return pos - 1 end
  return f
end

-- vim.fn.jobstart / jobwait / jobstop ---------------------------------------------------------

local real_jobstart, real_jobwait, real_jobstop = vim.fn.jobstart, vim.fn.jobwait, vim.fn.jobstop
local jobs = {} -- fake job id -> exit code (nil while running)
local next_job = 1000000

-- The older way to open a terminal (toggleterm and others): the same as jobstart({term = true}).
vim.fn.termopen = function(cmd, opts)
  opts = vim.deepcopy(opts or {})
  opts.term = true
  return vim.fn.jobstart(cmd, opts)
end

vim.fn.jobstart = function(cmd, opts)
  opts = opts or {}
  local words, cwd = argv(cmd, opts.cwd)
  if opts.term then
    -- A terminal (snacks.nvim's <C-/>, lazygit, …): there's no shell or program to run in it.
    -- Starting one anyway fails ('sh' is not executable) and leaves the plugin's window broken.
    -- Turn the buffer into a terminal that says so instead, which closes like any other.
    local ok, chan = pcall(vim.api.nvim_open_term, 0, {})
    if ok and chan and chan > 0 then
      local name = program(words) ~= '' and program(words) or 'a shell'
      vim.api.nvim_chan_send(chan, ("Vim Online: there's no %s here: the browser can't run programs.\r\n"
        .. 'Only git, fd and rg are emulated, for plugins.\r\n'):format(name == 'sh' and 'shell' or ('`' .. name .. '`')))
      return chan
    end
  end
  if not can_run(words) or opts.term or opts.pty then
    unavailable(words)
    return real_jobstart(cmd, opts)
  end
  next_job = next_job + 1
  local id = next_job
  jobs[id] = false
  run(words, cwd, function(r)
    local function emit(cb, data, name)
      if type(cb) ~= 'function' then return end
      if opts[name .. '_buffered'] then
        cb(id, lines(data), name) -- everything at once
        return
      end
      if data ~= '' then cb(id, lines(data), name) end
      cb(id, { '' }, name) -- EOF
    end
    emit(opts.on_stdout, r.stdout, 'stdout')
    emit(opts.on_stderr, r.stderr, 'stderr')
    jobs[id] = r.code
    if type(opts.on_exit) == 'function' then opts.on_exit(id, r.code, 'exit') end
  end)
  return id
end

vim.fn.jobwait = function(ids, timeout)
  local fake = vim.tbl_filter(function(id) return jobs[id] ~= nil end, ids)
  if #fake == 0 then return real_jobwait(ids, timeout) end
  local all_done = function()
    for _, id in ipairs(fake) do
      if jobs[id] == false then return false end
    end
    return true
  end
  if not vim.in_fast_event() then vim.wait(timeout and timeout >= 0 and timeout or 600000, all_done, 10) end
  return vim.tbl_map(function(id)
    if jobs[id] == nil then return real_jobwait({ id }, 0)[1] end
    return jobs[id] == false and -1 or jobs[id]
  end, ids)
end

vim.fn.jobstop = function(id)
  if jobs[id] ~= nil then return 1 end
  return real_jobstop(id)
end

-- vim.system ------------------------------------------------------------------------------------

local SystemObj = {}
SystemObj.__index = SystemObj

function SystemObj:wait(timeout)
  if not self._result and self._start then
    -- Not started yet (the usual vim.system(cmd):wait()): run it now, blocking. This also works
    -- while Neovim is busy with a request from the page, where vim.wait() would never see the reply.
    self._start = nil
    self._finish(run_sync(self._words, self._cwd))
  end
  if not self._result and not vim.in_fast_event() then
    vim.wait(timeout or 600000, function() return self._result ~= nil end, 10)
  end
  return self._result or { code = 124, signal = 15, stdout = '', stderr = 'timed out' }
end
function SystemObj:kill() end
function SystemObj:write() end
function SystemObj:is_closing() return self._result ~= nil end

vim.system = function(cmd, opts, on_exit)
  if type(opts) == 'function' then
    on_exit, opts = opts, nil
  end
  opts = opts or {}
  local words, cwd = argv(cmd, opts.cwd)
  if not can_run(words) then
    unavailable(words)
    -- What vim.system does when a program isn't installed.
    error(('ENOENT: no such file or directory (cmd): %s'):format(tostring(words[1])), 0)
  end
  local obj = setmetatable({ pid = 0, cmd = cmd, _words = words, _cwd = cwd }, SystemObj)
  obj._finish = function(r)
    if obj._result then return end
    local stdout, stderr = r.stdout, r.stderr
    if opts.text then
      stdout, stderr = (stdout:gsub('\r\n', '\n')), (stderr:gsub('\r\n', '\n'))
    end
    for name, data in pairs({ stdout = stdout, stderr = stderr }) do
      if type(opts[name]) == 'function' then
        if data ~= '' then opts[name](nil, data) end
        opts[name](nil, nil)
      end
    end
    obj._result = {
      code = r.code,
      signal = 0,
      stdout = opts.stdout ~= false and type(opts.stdout) ~= 'function' and stdout or nil,
      stderr = opts.stderr ~= false and type(opts.stderr) ~= 'function' and stderr or nil,
    }
    if on_exit then on_exit(obj._result) end
  end
  -- Start on the next tick, unless :wait() comes first and runs it synchronously.
  obj._start = function() run(words, cwd, obj._finish) end
  vim.schedule(function()
    local start = obj._start
    obj._start = nil
    if start then start() end
  end)
  return obj
end

-- vim.uv.spawn (lazy.nvim, packer) -------------------------------------------------------------

do
  local probe = uv.new_pipe()
  local pipe_methods = getmetatable(probe).__index
  probe:close()
  local fake_pipes = setmetatable({}, { __mode = 'k' }) -- pipe -> { cb, chunks, eof }

  --- Run fn from a libuv timer: like a real process's callbacks, it runs even while Neovim waits
  --- with vim.wait(…, fast_only) (plenary's Job:sync), which vim.schedule'd functions don't.
  local function soon(fn)
    local t = uv.new_timer()
    t:start(0, 0, function()
      t:close()
      fn()
    end)
  end

  local function flush(state)
    -- The callback may stop reading (read_stop) part way: check it each time.
    while state.cb and #state.chunks > 0 do
      state.cb(nil, table.remove(state.chunks, 1))
    end
    if state.eof and state.cb then
      state.eof = false
      state.cb(nil, nil)
    end
  end

  local real_read_start, real_read_stop = pipe_methods.read_start, pipe_methods.read_stop
  local function read_start(pipe, cb)
    local state = fake_pipes[pipe]
    if not state then return real_read_start(pipe, cb) end
    state.cb = cb
    -- Output that's already there arrives on the next loop turn, as with libuv: never from inside
    -- read_start (telescope reads from a coroutine, which can't yield through a call into C).
    soon(function() flush(state) end)
    return 0
  end
  local function read_stop(pipe)
    local state = fake_pipes[pipe]
    if not state then return real_read_stop(pipe) end
    state.cb = nil
    return 0
  end
  pipe_methods.read_start, pipe_methods.read_stop = read_start, read_stop
  uv.read_start, uv.read_stop = read_start, read_stop

  local Process = {}
  Process.__index = Process
  function Process:close(cb)
    self.closing = true
    if cb then vim.schedule(cb) end
  end
  function Process:is_closing() return self.closing end
  function Process:is_active() return self.active end
  function Process:kill() return 0 end
  function Process:get_pid() return self.pid end
  function Process:ref() end
  function Process:unref() end
  function Process:has_ref() return true end
  local function is_fake(h) return getmetatable(h) == Process end

  for name, method in pairs({
    close = 'close', is_closing = 'is_closing', is_active = 'is_active', process_kill = 'kill',
    process_get_pid = 'get_pid', ref = 'ref', unref = 'unref', has_ref = 'has_ref',
  }) do
    local real = uv[name]
    uv[name] = function(h, ...)
      if is_fake(h) then return Process[method](h, ...) end
      return real(h, ...)
    end
  end

  local next_pid = 1000
  uv.spawn = function(path, options, on_exit)
    options = options or {}
    local words = vim.list_extend({ path }, options.args or {})
    if not can_run(words) then
      unavailable(words)
      return nil, 'ENOENT: no such file or directory', 'ENOENT'
    end
    local stdio = options.stdio or {}
    local outputs = {}
    for i = 2, 3 do
      if type(stdio[i]) == 'userdata' then
        fake_pipes[stdio[i]] = { chunks = {}, eof = false }
        outputs[i] = fake_pipes[stdio[i]]
      end
    end
    next_pid = next_pid + 1
    local proc = setmetatable({ pid = next_pid, active = true, closing = false }, Process)
    local function finish(r)
      for i, data in pairs({ [2] = r.stdout, [3] = r.stderr }) do
        local state = outputs[i]
        if state then
          if data ~= '' then table.insert(state.chunks, data) end
          state.eof = true
          flush(state)
        end
      end
      proc.active = false
      if on_exit then on_exit(r.code, 0) end
    end
    -- Lua programs, and git commands the page answers from what it already has (rev-parse,
    -- status, log, …), finish at once and report through a timer, so a caller waiting with
    -- vim.wait(…, fast_only) sees them. Downloads (clone, fetch, …) stay asynchronous: lazy.nvim
    -- runs several at a time and Neovim must stay responsive meanwhile.
    if not vim.in_fast_event() and (program(words) ~= 'git' or not git_downloads(words)) then
      local r = program(words) == 'git' and run_sync(words, options.cwd) or run_lua(words, options.cwd)
      soon(function() finish(r) end)
    else
      run(words, options.cwd, finish)
    end
    return proc, proc.pid
  end
end

-- Plugin modules patched as they load ------------------------------------------------------------
-- For plugins that would otherwise try something that can't work here, and say so at length.
local patches = {
  -- blink.cmp's fast matcher is a native library (downloaded with curl, checked with sha256sum):
  -- it can't load in the browser. Use its Lua matcher straight away, without four messages.
  ['blink.cmp.fuzzy.download'] = function(m)
    m.ensure_downloaded = function(cb) vim.schedule(function() cb(nil, 'lua') end) end
  end,
  -- mason.nvim installs language servers and tools: native programs, which can't run here. LazyVim
  -- refreshes its registry on every start (with curl, wget or gh), which only produced a warning.
  -- Skip the refresh (callers install tools in its callback); :MasonUpdate says why it can't.
  ['mason-registry'] = function(m)
    m.refresh = function() end
    m.update = function(cb)
      if cb then vim.schedule(function() cb(false, "Vim Online: Mason can't download tools in the browser") end) end
    end
  end,
  -- nvim-treesitter (main branch; kickstart.nvim) builds every parser it installs: the source with
  -- curl, then the tree-sitter CLI and a C compiler, none of which exist here (kickstart showed 11
  -- curl errors). Parsers Neovim ships (c, lua, markdown, query, vim, vimdoc…) work already, with
  -- Neovim's own queries, so those are left as they are; languages that are only queries (html_tags)
  -- still install. The rest are skipped, with a message the first time for each (kept in a file, so
  -- configs that install at every start don't stop at "Press ENTER" each time).
  ['nvim-treesitter.install'] = function(m)
    local install, update = m.install, m.update
    local told_file = vim.fn.stdpath('state') .. '/vimonline/treesitter-skipped'
    local told = {}
    for _, lang in ipairs(vim.fn.filereadable(told_file) == 1 and vim.fn.readfile(told_file) or {}) do told[lang] = true end
    local function buildable(languages, skip)
      local config, parsers = require('nvim-treesitter.config'), require('nvim-treesitter.parsers')
      local keep, skipped = {}, {}
      -- Dependencies come after (install() adds them): html's html_tags isn't wanted without html.
      skip.dependencies = true
      for _, lang in ipairs(config.norm_languages(languages, skip)) do
        local p = parsers[lang]
        if not (p and p.install_info) then
          keep[#keep + 1] = lang
        elseif #vim.api.nvim_get_runtime_file('parser/' .. lang .. '.so', false) == 0 and not told[lang] then
          told[lang] = true
          skipped[#skipped + 1] = lang
        end
      end
      if #skipped > 0 then
        vim.fn.mkdir(vim.fs.dirname(told_file), 'p')
        vim.fn.writefile(vim.tbl_keys(told), told_file)
        local list = table.concat(skipped, ', ', 1, math.min(#skipped, 5))
        if #skipped > 5 then list = list .. (', +%d more'):format(#skipped - 5) end
        vim.schedule(function()
          vim.notify(("Vim Online: nvim-treesitter can't build parsers in the browser (%s)"):format(list), vim.log.levels.WARN)
        end)
      end
      return keep
    end
    m.install = function(languages, options)
      return install(buildable(languages, { unsupported = true }), options)
    end
    m.update = function(languages, options)
      local keep = buildable(languages or 'all', { missing = true, unsupported = true })
      -- update() with no languages means all of them; install() with none does nothing.
      if #keep == 0 then return install({}, options) end
      return update(keep, options)
    end
  end,
}

-- flash.nvim (LazyVim's f/t/F/T and s) reads Neovim's C globals through LuaJIT's ffi to learn
-- where the match searchpos() just found ends, and whether mappings are on. Without ffi, every
-- jump failed. Find the end with a second searchpos() for the same pattern from the match start
-- (flash.search's _next leaves the cursor there), and skip the incsearch state save/restore.
local flash_pattern
patches['flash.search'] = function(m)
  local next = m._next
  m._next = function(self, ...)
    flash_pattern = self.state.pattern.search
    return next(self, ...)
  end
end
patches['flash.hacks'] = function(m)
  local Pos = require('flash.search.pos')
  m.get_end_pos = function(from)
    local ok, e = pcall(vim.fn.searchpos, flash_pattern or '', 'cenW')
    if not ok or e[1] == 0 or e[1] < from[1] or (e[1] == from[1] and e[2] - 1 < from[2]) then
      return Pos({ from[1], from[2] }) -- empty match
    end
    return Pos({ e[1], e[2] - 1 })
  end
  m.save_incsearch_state = function() end
  m.restore_incsearch_state = function() end
  m.mappings_enabled = function() return true end
  if vim.api.nvim__redraw then
    m.setcursor = function() vim.api.nvim__redraw({ cursor = true }) end
  end
end
table.insert(package.loaders, 1, function(name)
  local patch = patches[name]
  if not patch then return nil end
  for i = 2, #package.loaders do
    local loader = package.loaders[i](name)
    if type(loader) == 'function' then
      return function(...)
        local mod = loader(...)
        if mod == nil then mod = package.loaded[name] end
        if type(mod) == 'table' then pcall(patch, mod) end
        return mod
      end
    end
  end
  return nil
end)

-- Functions newer Neovim removed --------------------------------------------------------------------
-- This is Neovim nightly; configs and plugins are written for the stable release and still call
-- functions deprecated earlier and removed since (nvim-cmp's vim.tbl_add_reverse_lookup stops it
-- loading). Each comes back as a thin wrapper over its replacement, only where it's missing. Lazily
-- loaded modules (vim.lsp, …) get theirs when they load, so nothing loads early.
local function fill_in(name, fill)
  local function apply(mod)
    for k, v in pairs(fill(mod)) do
      if mod[k] == nil then mod[k] = v end
    end
  end
  if package.loaded[name] then
    pcall(apply, package.loaded[name])
  else
    local previous = patches[name]
    patches[name] = function(mod)
      if previous then previous(mod) end
      apply(mod)
    end
  end
end
vim.tbl_islist = vim.tbl_islist or vim.islist
vim.tbl_add_reverse_lookup = vim.tbl_add_reverse_lookup or function(o)
  for _, k in ipairs(vim.tbl_keys(o)) do
    local v = o[k]
    if o[v] ~= nil then
      error(('The reverse lookup found an existing value for %q while processing key %q'):format(tostring(v), tostring(k)))
    end
    o[v] = k
  end
  return o
end
fill_in('vim.lsp', function(lsp)
  return {
    get_active_clients = function(filter) return lsp.get_clients(filter) end,
    buf_get_clients = function(bufnr)
      local out = {}
      for _, c in ipairs(lsp.get_clients({ bufnr = bufnr or 0 })) do out[c.id] = c end
      return out
    end,
    with = function(handler, override)
      return function(err, result, ctx, config)
        return handler(err, result, ctx, vim.tbl_deep_extend('force', config or {}, override or {}))
      end
    end,
  }
end)
fill_in('vim.lsp.util', function(util)
  return {
    jump_to_location = function(location, encoding, reuse_win)
      return util.show_document(location, encoding or 'utf-16', { reuse_win = reuse_win, focus = true })
    end,
    trim_empty_lines = function(lines)
      local first, last = 1, #lines
      while first <= last and not lines[first]:find('%S') do first = first + 1 end
      while last >= first and not lines[last]:find('%S') do last = last - 1 end
      return vim.list_slice(lines, first, last)
    end,
  }
end)
fill_in('vim.diagnostic', function(d)
  return {
    disable = function(bufnr, ns) d.enable(false, { bufnr = bufnr, ns_id = ns }) end,
    is_disabled = function(bufnr, ns) return not d.is_enabled({ bufnr = bufnr, ns_id = ns }) end,
  }
end)
fill_in('vim.treesitter.query', function(q)
  return { get_query = q.get, parse_query = q.parse }
end)
fill_in('vim.treesitter', function(ts)
  return {
    get_node_at_pos = function(bufnr, row, col, opts)
      return ts.get_node({ bufnr = bufnr, pos = { row, col }, ignore_injections = (opts or {}).ignore_injections })
    end,
  }
end)

-- vim.uv.hrtime ----------------------------------------------------------------------------------
-- PUC Lua on wasm32 has 32-bit integers, so luv hands Lua the nanosecond clock cut to 32 bits: it
-- wraps every 4.3 s, to a negative number. Neovim's own vim.wait() (Lua) measures its timeout with
-- it: started just before a wrap, vim.wait(10) slept seconds at a time and could miss its deadline
-- over and over, which left lazy.nvim's install (and with it Neovim's startup) waiting with nothing
-- left to do. Built again from clock_gettime, whose seconds and nanoseconds each fit.
do
  local ok, t0 = pcall(uv.clock_gettime, 'monotonic')
  if ok and type(t0) == 'table' and t0.sec then
    local base = t0.sec
    local gettime = uv.clock_gettime
    uv.hrtime = function()
      local t = gettime('monotonic')
      return (t.sec - base) * 1e9 + t.nsec
    end
  end
end

-- vim.uv.cpu_info --------------------------------------------------------------------------------
-- Aborts Neovim in this build (native abort(), no error to catch). neotest sizes its task pool
-- with it during setup. One entry per core the browser reports, with no model or timings.
uv.cpu_info = function()
  local n = math.max(1, tonumber(uv.available_parallelism and uv.available_parallelism()) or 1)
  local cpus = {}
  for i = 1, n do
    cpus[i] = { model = 'wasm32', speed = 0, times = { user = 0, nice = 0, sys = 0, idle = 0, irq = 0 } }
  end
  return cpus
end

-- libuv's thread pool ---------------------------------------------------------------------------
-- Async filesystem calls (uv.fs_* with a callback), uv.new_work and uv.new_thread run on threads.
-- Emscripten starts a thread by creating a Web Worker from this one, which only happens once this
-- worker gets back to its event loop, and Neovim never does: libuv waits for its pool threads to
-- start, and Neovim hangs for good (mason.nvim at startup, nvim-treesitter's installer, …).
-- Files are in memory here, so the calls run at once on Neovim's own thread instead, and the
-- callback runs on the next turn of the event loop, as if a thread had done the work.
do
  local pack, unpack_ = table.pack, unpack

  local function later(cb, res)
    vim.schedule(function() cb(unpack_(res, 1, res.n)) end)
  end

  -- What an async call returns instead of a uv_fs_t (only ever passed back to uv.cancel).
  local Request = {}
  local function is_request(v) return getmetatable(v) == Request end

  --- `real` called the synchronous way (callback slot set to nil), its result passed to the callback
  --- the way the async form would: cb(err) or cb(nil, results...).
  local function run_now(real, ...)
    local n = select('#', ...)
    local args = { ... }
    local slot
    for i = 1, n do
      if type(args[i]) == 'function' then slot = i break end
    end
    if not slot then return real(...) end
    local cb = args[slot]
    args[slot] = nil
    local res = pack(pcall(real, unpack_(args, 1, n)))
    if not res[1] then
      later(cb, pack(tostring(res[2])))
    elseif res[2] == nil and res.n >= 3 and res[3] ~= nil then
      later(cb, pack(res[3])) -- nil, message, name
    else
      later(cb, pack(nil, unpack_(res, 2, res.n)))
    end
    return setmetatable({}, Request)
  end

  for name, real in pairs(uv) do
    if type(real) == 'function' and (
      (name:match('^fs_') and not name:match('^fs_event_') and not name:match('^fs_poll_'))
      or name == 'getaddrinfo' or name == 'getnameinfo' or name == 'random'
    ) then
      uv[name] = function(...) return run_now(real, ...) end
    end
  end

  -- File watching: there's no inotify in the browser (uv.new_fs_event fails with ENOSYS), and
  -- fs_poll stats files on the thread pool. Both become a timer that compares stat() results once
  -- a second (snacks.nvim's explorer watches the folders it shows; LSP watches the project).
  local Watch = {}
  Watch.__index = Watch
  local WATCH_MS = 1000
  local real_stat, real_scandir = uv.fs_stat, uv.fs_scandir
  local function stamp(st) return st and (st.type .. ':' .. st.mtime.sec .. '.' .. st.mtime.nsec .. ':' .. st.size) or 'missing' end
  --- What a path looks like now: its own stat and, for a folder, its entries'.
  local function snapshot(path)
    local st = real_stat(path)
    local parts = { stamp(st) }
    if st and st.type == 'directory' then
      local h = real_scandir(path)
      while h do
        local name = uv.fs_scandir_next(h)
        if not name then break end
        parts[#parts + 1] = name .. '=' .. stamp(real_stat(path .. '/' .. name))
      end
      table.sort(parts)
    end
    return table.concat(parts, '|'), st
  end
  local function new_watch(kind)
    return setmetatable({ kind = kind, active = false, closing = false }, Watch)
  end
  function Watch:start(path, arg, cb)
    self:stop()
    self.path, self.active = path, true
    local interval = self.kind == 'poll' and math.max(tonumber(arg) or WATCH_MS, 100) or WATCH_MS
    local last, last_st = snapshot(path)
    self.timer = uv.new_timer()
    self.timer:start(interval, interval, function()
      local now, st = snapshot(path)
      if now == last then return end
      local prev = last_st
      last, last_st = now, st
      vim.schedule(function()
        if not self.active then return end
        if self.kind == 'poll' then
          cb(nil, prev, st)
        else
          cb(nil, nil, { change = true, rename = false }) -- no file name: callers use the path
        end
      end)
    end)
    return 0
  end
  function Watch:stop()
    self.active = false
    if self.timer and not self.timer:is_closing() then
      self.timer:stop()
      self.timer:close()
    end
    self.timer = nil
    return 0
  end
  function Watch:getpath() return self.path end
  function Watch:close(cb)
    self:stop()
    self.closing = true
    if cb then vim.schedule(cb) end
  end
  function Watch:is_active() return self.active end
  function Watch:is_closing() return self.closing end
  function Watch:ref() end
  function Watch:unref() end
  function Watch:has_ref() return true end
  uv.new_fs_event = function() return new_watch('event') end
  uv.new_fs_poll = function() return new_watch('poll') end
  for name, method in pairs({
    fs_event_start = 'start', fs_event_stop = 'stop', fs_event_getpath = 'getpath',
    fs_poll_start = 'start', fs_poll_stop = 'stop', fs_poll_getpath = 'getpath',
    close = 'close', is_active = 'is_active', is_closing = 'is_closing', ref = 'ref', unref = 'unref',
    has_ref = 'has_ref',
  }) do
    local real = uv[name]
    uv[name] = function(h, ...)
      if getmetatable(h) == Watch then return Watch[method](h, ...) end
      return real(h, ...)
    end
  end

  local real_cancel = uv.cancel
  uv.cancel = function(req)
    if is_request(req) then return nil, 'EBUSY: resource busy or locked', 'EBUSY' end
    return real_cancel(req)
  end

  -- uv.new_work(work, after) + uv.queue_work(ctx, ...): work(...) runs on the next loop turn, then
  -- after(results...). (On a real thread, work gets a fresh Lua state; here it shares this one.)
  local Work = {}
  Work.__index = Work
  function Work:queue(...)
    local args = pack(...)
    vim.schedule(function()
      local res = pack(pcall(self.work, unpack_(args, 1, args.n)))
      if not res[1] then
        vim.notify('uv work failed: ' .. tostring(res[2]), vim.log.levels.ERROR)
      elseif self.after then
        self.after(unpack_(res, 2, res.n))
      end
    end)
    return true
  end
  local function as_function(f)
    if type(f) == 'string' then return assert(loadstring(f)) end
    return f
  end
  uv.new_work = function(work, after)
    return setmetatable({ work = as_function(work), after = after }, Work)
  end
  local real_queue_work = uv.queue_work
  uv.queue_work = function(ctx, ...)
    if getmetatable(ctx) == Work then return ctx:queue(...) end
    return real_queue_work(ctx, ...)
  end

  -- uv.new_thread([options], entry, ...): entry runs on the next loop turn; join() returns at once.
  local Thread = {}
  Thread.__index = Thread
  function Thread:join() return true end
  function Thread:equal(other) return rawequal(self, other) end
  uv.new_thread = function(...)
    local args = pack(...)
    local first = 1
    if type(args[1]) == 'table' then first = 2 end
    local entry = as_function(args[first])
    vim.schedule(function()
      local ok, err = pcall(entry, unpack_(args, first + 1, args.n))
      if not ok then vim.notify('uv thread failed: ' .. tostring(err), vim.log.levels.ERROR) end
    end)
    return setmetatable({}, Thread)
  end
end

-- Plugin installs for vim-plug and Vundle (see plug.vim) ---------------------------------------

local P = {}
VimOnline.plugins = P
local installs = {}
local next_install = 0

--- Ask the page to install/update plugins. specs: { name, url, dir, branch, tag, commit, update }.
--- Calls the Vimscript function VimOnlinePluginsDone(manager, results) when finished.
function P.install(manager, specs, sync)
  next_install = next_install + 1
  local id = next_install
  local job = { manager = manager, sync = sync == 1 or sync == true }
  installs[id] = job
  notify('plugins_install', id, manager, specs)
  if job.sync then
    vim.wait(30 * 60 * 1000, function() return job.results ~= nil end, 20)
    installs[id] = nil
    if job.results then vim.fn.VimOnlinePluginsDone(manager, job.results) end
  end
  return 0
end

--- Called by the page with one result per plugin: { name, ok, message, from, to }.
function P.done(id, results)
  local job = installs[id]
  if not job then return end
  job.results = results
  if job.sync then return end -- P.install finishes it
  installs[id] = nil
  vim.schedule(function()
    vim.fn.VimOnlinePluginsDone(job.manager, results)
  end)
end

--- Called at the end of the user's plugin list (plug#end, vundle#end): tell the page what's missing.
function P.missing(manager, names)
  notify('plugins_missing', manager, names)
  return 0
end

-- vim-plug / Vundle stand-ins -------------------------------------------------------------------

do
  local root = '/vimonline/autoload'
  local function wrappers(names)
    local out = {}
    for fn, target in pairs(names) do
      out[#out + 1] = ('function! %s(...) abort\n  return call(%q, a:000)\nendfunction'):format(fn, target)
    end
    table.sort(out)
    return table.concat(out, '\n') .. '\n'
  end
  local files = {
    ['vimonline/plug.vim'] = plug_vim,
    ['plug.vim'] = wrappers({
      ['plug#begin'] = 'vimonline#plug#plug_begin', ['plug#'] = 'vimonline#plug#plug_add',
      ['plug#end'] = 'vimonline#plug#plug_end', ['plug#load'] = 'vimonline#plug#plug_load',
    }),
    ['vundle.vim'] = wrappers({
      ['vundle#begin'] = 'vimonline#plug#vundle_begin', ['vundle#rc'] = 'vimonline#plug#vundle_rc',
      ['vundle#end'] = 'vimonline#plug#vundle_end',
    }),
    ['vundle/config.vim'] = wrappers({ ['vundle#config#bundle'] = 'vimonline#plug#vundle_bundle' }),
  }
  for rel, text in pairs(files) do
    local path = root .. '/' .. rel
    vim.fn.mkdir(vim.fs.dirname(path), 'p')
    local f = assert(io.open(path, 'wb'))
    f:write(text)
    f:close()
  end
  for _, rel in ipairs({ 'vimonline/plug.vim', 'plug.vim', 'vundle.vim', 'vundle/config.vim' }) do
    vim.cmd.source(vim.fn.fnameescape(root .. '/' .. rel))
  end
end
