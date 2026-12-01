-- VimAnywhere: URLs. `:edit https://…`, `:read https://…` and `:source https://…`, and
-- vim.net.request for plugins.
--
-- Neovim's own vim.net.request runs curl, and there are no programs here: the page downloads with
-- fetch() instead (src/files/fetch-url.ts), writing the body to a temporary file. A web page can
-- only read sites that allow it (CORS): raw.githubusercontent.com, gists, jsDelivr and most APIs do;
-- a github.com/…/blob/… URL is read from its raw copy.
--
-- Neovim's plugin/net.lua (which checks for curl first) is replaced by the autocommands here, and
-- netrw's http(s) ones (curl/wget) are removed once it has loaded. Reading is synchronous, like a
-- real file: `nvim https://…`, `:e url | /pattern` and BufReadPost autocommands all work. Writing to
-- a URL isn't possible; `:w ~/name` (or :saveas) keeps a copy.
--
-- Runs after plugins.lua, before the user's config.

local chan = ...
_G.VimAnywhere = _G.VimAnywhere or {}
local M = {}
VimAnywhere.net = M

local pending = {} ---@type table<integer, fun(r: table)>
local next_id = 0

--- Called by the page when an asynchronous request finishes.
function M.done(id, result)
  local cb = pending[id]
  pending[id] = nil
  if cb then vim.schedule(function() cb(result) end) end
end

local function read_file(path)
  local f = io.open(path, 'rb')
  if not f then return '' end
  local s = f:read('*a')
  f:close()
  os.remove(path)
  return s
end

--- Download synchronously. Returns the body, or nil and an error.
function M.get(url)
  local tmp = vim.fn.tempname()
  local r = vim.rpcrequest(chan, 'vimanywhere_fetch_sync', { method = 'GET', url = url, outpath = tmp })
  if r.err then
    os.remove(tmp)
    return nil, r.err
  end
  return read_file(tmp)
end

--- Text as buffer lines (the last newline ends the last line; CRLF files keep their \r, as Neovim's
--- own :e https:// does).
local function to_lines(text)
  local lines = vim.split(text, '\n', { plain = true })
  if lines[#lines] == '' and #lines > 1 then lines[#lines] = nil end
  return lines
end

-- vim.net.request --------------------------------------------------------------------------------

local function request(method, url, opts, on_response)
  if url == nil or (type(url) == 'table' and url.scheme == nil) then
    on_response, opts, url, method = opts, url, method, nil
  end
  method = method or 'GET'
  if type(url) == 'table' then url = tostring(vim.uri.new(url)) end
  opts = opts or {}
  vim.validate('url', url, 'string')
  vim.validate('opts', opts, 'table', true)
  vim.validate('on_response', on_response, 'function', true)

  local outbuf = opts.outbuf == 0 and vim.api.nvim_get_current_buf() or opts.outbuf
  local outpath = opts.outpath and vim.fs.abspath(opts.outpath)
  local tmp = outpath or vim.fn.tempname()
  local closing, finished = false, false

  next_id = next_id + 1
  pending[next_id] = function(r)
    finished = true
    local err = closing and 'Request closed' or r.err
    local body = ''
    if not err then
      if outpath then
        if outbuf then body = table.concat(vim.fn.readfile(outpath, 'b'), '\n') end
      else
        body = read_file(tmp)
      end
    elseif not outpath or closing then
      os.remove(tmp)
    end
    local response = (not err or (r.status or 0) >= 400)
        and { body = outpath and '' or body, status = r.status or 0, headers = r.headers or {} }
      or nil
    if not err and outbuf and vim.api.nvim_buf_is_loaded(outbuf) then
      local ok, write_err = pcall(vim.api.nvim_buf_set_lines, outbuf, 0, -1, true, to_lines(body))
      if not ok then
        err = write_err
        if not on_response then error(err, 0) end
      end
    end
    if on_response then on_response(err, response) end
  end
  if outpath then vim.fn.mkdir(vim.fs.dirname(outpath), 'p') end
  vim.rpcnotify(chan, 'vimanywhere_fetch', next_id, {
    method = method, url = url, headers = opts.headers, body = opts.body, outpath = tmp,
  })

  return {
    close = function(_, on_close)
      closing = true
      if on_close then vim.schedule(on_close) end
    end,
    is_closing = function() return closing or finished end,
  }
end

M.request = request
-- vim.net is loaded on first use; load it now (it's small) and replace request.
local ok, net = pcall(require, 'vim.net')
if ok and type(net) == 'table' then net.request = request end

-- :edit / :read / :source / :write ------------------------------------------------------------------

vim.g.loaded_nvim_net_plugin = true -- Neovim's plugin/net.lua: needs curl.

local URLS = { 'http://*', 'https://*' }
local group = vim.api.nvim_create_augroup('vimanywhere.net', {})

local function failed(url, err)
  vim.notify(('VimAnywhere: %s: %s'):format(url, err), vim.log.levels.ERROR)
end

vim.api.nvim_create_autocmd('BufReadCmd', {
  group = group,
  pattern = URLS,
  desc = 'Edit remote files (:edit https://example.com)',
  callback = function(ev)
    local url = ev.match
    local text, err = M.get(url)
    if not text then return failed(url, err) end
    local buf = ev.buf
    local undolevels = vim.bo[buf].undolevels
    vim.bo[buf].undolevels = -1 -- Loading isn't an undoable change.
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, to_lines(text))
    vim.bo[buf].undolevels = undolevels
    -- A normal buffer (not 'nofile'/'acwrite', which :saveas refuses): :w matches BufWriteCmd below
    -- by its name, and :w/:saveas to a local name write a file.
    vim.bo[buf].modified = false
    vim.api.nvim_exec_autocmds('BufReadPost', { pattern = url, modeline = true })
    vim.api.nvim_echo({ { ('"%s" %dL, %dB'):format(url, vim.api.nvim_buf_line_count(buf), #text) } }, false, {})
  end,
})

vim.api.nvim_create_autocmd('FileReadCmd', {
  group = group,
  pattern = URLS,
  desc = 'Read remote files (:read https://example.com)',
  callback = function(ev)
    local url = ev.match
    local text, err = M.get(url)
    if not text then return failed(url, err) end
    -- '[ is the line :read puts the text after (FIXME as upstream: :0read gives 1).
    local start = vim.fn.line("'[")
    vim.api.nvim_buf_set_lines(0, start, start, true, to_lines(text))
  end,
})

vim.api.nvim_create_autocmd('SourceCmd', {
  group = group,
  pattern = URLS,
  desc = 'Source remote scripts (:source https://example.com/init.vim)',
  callback = function(ev)
    local url = ev.match
    local text, err = M.get(url)
    if not text then return failed(url, err) end
    -- Keep the extension, so .lua files run as Lua.
    local ext = url:gsub('[?#].*$', ''):match('%.(%w+)$')
    local tmp = vim.fn.tempname() .. (ext == 'lua' and '.lua' or '.vim')
    local f = assert(io.open(tmp, 'wb'))
    f:write(text)
    f:close()
    local ok, source_err = pcall(vim.cmd.source, vim.fn.fnameescape(tmp))
    os.remove(tmp)
    if not ok then error(source_err, 0) end
  end,
})

vim.api.nvim_create_autocmd({ 'BufWriteCmd', 'FileWriteCmd', 'FileAppendCmd' }, {
  group = group,
  pattern = URLS,
  desc = "Remote files can't be written",
  callback = function(ev)
    local name = vim.fs.basename((ev.match:gsub('[?#].*$', '')))
    if name == '' then name = 'name' end
    vim.notify(
      ("VimAnywhere: can't write to %s. Keep a copy with :saveas ~/%s"):format(ev.match, name),
      vim.log.levels.ERROR
    )
  end,
})

-- netrw downloads URLs with curl/wget; its autocommands would run next to these. It's loaded with
-- the other plugins, after the user's config.
local function drop_netrw()
  for _, a in ipairs(vim.api.nvim_get_autocmds({ group = 'Network' })) do
    if type(a.pattern) == 'string' and a.pattern:match('^https?://') then
      -- Vimscript autocommands have no id.
      pcall(vim.api.nvim_clear_autocmds, { group = 'Network', event = a.event, pattern = a.pattern })
    end
  end
end
vim.api.nvim_create_autocmd({ 'VimEnter', 'SourcePost' }, {
  group = group,
  pattern = { '*' },
  callback = function(ev)
    if ev.event == 'SourcePost' and not ev.match:match('netrwPlugin%.vim$') then return end
    pcall(drop_netrw)
  end,
})
