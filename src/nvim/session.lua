-- Vim Online: remember the editing session across page reloads.
--
-- Everything is saved under stdpath('state')/vimonline, which lives in ~ and so is persisted
-- to browser storage by the page:
--   session.vim      :mksession (windows, tabs, buffers, cursor, cwd, folds)
--   unsaved/         contents of modified buffers ("hot exit"), restored as unsaved changes
-- plus ShaDa (history, marks, registers) via :wshada and undo files via 'undofile'.
--
-- Saved every few seconds when something changed, on idle/focus loss, and when the page asks
-- (tab hidden). Restored on VimEnter, after the user's config has loaded.
--
-- Files from disk links that still need permission are opened read-only and can't be written
-- until :VimOnlineReconnect, so an empty placeholder can never overwrite the real file.

local opts = ... or {}
local api = vim.api

_G.VimOnline = _G.VimOnline or {}
local M = {}
VimOnline.session = M

local state_dir = vim.fn.stdpath('state') .. '/vimonline'
local session_file = state_dir .. '/session.vim'
local unsaved_dir = state_dir .. '/unsaved'
local unsaved_index = unsaved_dir .. '/index.json'
-- Written by the page from its live copy of unsaved buffers (see "Live copy" below).
local live_file = state_dir .. '/live.json'
-- Where windows on /tmp files were (see reopen_lost_temp_files).
local temp_views_file = state_dir .. '/temp-views.json'
-- What the session can't tell about its windows (see save_windows).
local windows_file = state_dir .. '/session-windows.json'
-- 'blank' keeps windows on unnamed buffers (:vnew, :enew): without it :mksession leaves them out,
-- and a layout with one of them comes back as fewer windows.
local SESSION_OPTIONS = 'blank,buffers,curdir,folds,help,tabpages,winsize'
local SAVE_EVERY_MS = 5000

-- Persistent undo by default (undo files are kept in browser storage). User config can turn it off.
vim.o.undofile = true

local group = api.nvim_create_augroup('vimonline.session', { clear = true })

---------------------------------------------------------------------------------------------
-- Files waiting for disk permission

local pending_mounts = opts.pending_mounts or {}

local function is_pending(path)
  for _, m in ipairs(pending_mounts) do
    if path == m or vim.startswith(path, m .. '/') then
      return true
    end
  end
  return false
end

local function mark_pending(buf)
  if vim.b[buf].vimonline_pending then
    return
  end
  vim.b[buf].vimonline_pending = true
  vim.bo[buf].readonly = true
  vim.bo[buf].modifiable = false
  -- Block writes: the buffer doesn't hold the real file yet.
  vim.b[buf].vimonline_block_write = api.nvim_create_autocmd('BufWriteCmd', {
    group = group,
    buffer = buf,
    callback = function()
      api.nvim_echo({ {
        'This file is on your disk and needs permission again before it can be saved. Run :VimOnlineReconnect.',
        'ErrorMsg',
      } }, true, {})
    end,
  })
end

api.nvim_create_autocmd({ 'BufReadPost', 'BufNewFile' }, {
  group = group,
  pattern = '/disk/*',
  callback = function(args)
    if is_pending(api.nvim_buf_get_name(args.buf)) then
      mark_pending(args.buf)
    end
  end,
})

--- Called by the page after it copied reconnected disk files into Neovim.
function M.reconnected(mounts)
  local still = {}
  for _, m in ipairs(pending_mounts) do
    if not vim.tbl_contains(mounts, m) then
      table.insert(still, m)
    end
  end
  pending_mounts = still
  for _, buf in ipairs(api.nvim_list_bufs()) do
    if vim.b[buf].vimonline_pending and not is_pending(api.nvim_buf_get_name(buf)) then
      vim.b[buf].vimonline_pending = nil
      pcall(api.nvim_del_autocmd, vim.b[buf].vimonline_block_write)
      vim.b[buf].vimonline_block_write = nil
      vim.bo[buf].modifiable = true
      vim.bo[buf].readonly = false
      if api.nvim_buf_is_loaded(buf) and not vim.bo[buf].modified then
        -- Reload from the real file. Buffers with restored unsaved changes keep them.
        api.nvim_buf_call(buf, function()
          vim.cmd('silent! edit!')
        end)
      end
    end
  end
end

---------------------------------------------------------------------------------------------
-- Unsaved buffer contents

local stashed_ticks = {}

local function stashable(buf)
  return api.nvim_buf_is_loaded(buf)
    and vim.bo[buf].buflisted
    and vim.bo[buf].buftype == ''
    and vim.bo[buf].modified
end

local function stash_unsaved()
  vim.fn.mkdir(unsaved_dir, 'p')
  local index, keep = {}, {}
  for _, buf in ipairs(api.nvim_list_bufs()) do
    if stashable(buf) then
      local name = api.nvim_buf_get_name(buf)
      local file = unsaved_dir .. '/' .. vim.fn.sha256(name ~= '' and name or ('noname:' .. buf))
      local tick = vim.b[buf].changedtick
      if stashed_ticks[file] ~= tick then
        vim.fn.writefile(api.nvim_buf_get_lines(buf, 0, -1, false), file)
        stashed_ticks[file] = tick
      end
      table.insert(index, { name = name, file = file, buf = buf })
      keep[file] = true
    end
  end
  vim.fn.writefile({ vim.json.encode(index) }, unsaved_index)
  for _, f in ipairs(vim.fn.readdir(unsaved_dir)) do
    local path = unsaved_dir .. '/' .. f
    if path ~= unsaved_index and not keep[path] then
      vim.fn.delete(path)
      stashed_ticks[path] = nil
    end
  end
end

local function read_json(path)
  if vim.fn.filereadable(path) == 0 then
    return nil
  end
  local ok, value = pcall(function()
    return vim.json.decode(table.concat(vim.fn.readfile(path), '\n'))
  end)
  return ok and type(value) == 'table' and value or nil
end

--- Unsaved buffers to restore, as { { name = ..., lines = {...} }, ... }.
--- The page's live copy (written synchronously as the page was left) is newer than the
--- periodic stash whenever it exists: the page deletes it once a restore has used it.
local function unsaved_entries()
  local live = read_json(live_file)
  if live and type(live.buffers) == 'table' then
    return live.buffers
  end
  local entries = {}
  for _, e in ipairs(read_json(unsaved_index) or {}) do
    if vim.fn.filereadable(e.file) == 1 then
      table.insert(entries, { name = e.name, lines = vim.fn.readfile(e.file), file = e.file, buf = e.buf })
    end
  end
  return entries
end

--- Bring back unsaved buffers. `noname_wins` ({ { win = ..., buf = ... } }, from windows_info) says
--- which unnamed buffer, by its number when the session was saved, each restored window showed.
local function restore_unsaved(noname_wins)
  local nonames, created = {}, {}
  for _, e in ipairs(unsaved_entries()) do
    do
      local lines = e.lines
      local buf
      if e.name ~= '' then
        buf = vim.fn.bufadd(e.name)
        vim.fn.bufload(buf)
        vim.bo[buf].buflisted = true
      else
        buf = api.nvim_create_buf(true, false)
        table.insert(nonames, buf)
        if type(e.buf) == 'number' then created[e.buf] = buf end
      end
      -- Identical to the file? Then there's nothing unsaved to bring back.
      if not vim.deep_equal(api.nvim_buf_get_lines(buf, 0, -1, false), lines) then
        local modifiable = vim.bo[buf].modifiable
        vim.bo[buf].modifiable = true
        api.nvim_buf_set_lines(buf, 0, -1, false, lines)
        vim.bo[buf].modifiable = modifiable
      end
      if e.file then
        stashed_ticks[e.file] = vim.b[buf].changedtick
      end
    end
  end
  -- Starting empty: unsaved changes come back as hidden buffers (:ls), not into the window.
  if opts.empty then
    return
  end
  -- The session restores each window that showed an unnamed buffer as an empty [No Name] window
  -- of its own, even when several showed the same one. Put them back together, with their text.
  local replaced, assigned, shown = {}, {}, {}
  for _, w in ipairs(noname_wins or {}) do
    if api.nvim_win_is_valid(w.win) then
      local cur = api.nvim_win_get_buf(w.win)
      local target = created[w.buf] or shown[w.buf] or cur
      if target ~= cur then
        api.nvim_win_set_buf(w.win, target)
        replaced[cur] = true
      end
      shown[w.buf] = target
      assigned[target] = true
    end
  end
  nonames = vim.tbl_filter(function(b) return not assigned[b] end, nonames)
  -- Anything else (no buffer numbers: a session saved before they were recorded): in order.
  local function empty_noname(buf)
    return api.nvim_buf_get_name(buf) == '' and not vim.bo[buf].modified and vim.bo[buf].buftype == ''
      and api.nvim_buf_line_count(buf) == 1 and api.nvim_buf_get_lines(buf, 0, 1, false)[1] == ''
      and not vim.tbl_contains(nonames, buf) and not assigned[buf]
  end
  for _, tab in ipairs(api.nvim_list_tabpages()) do
    for _, win in ipairs(api.nvim_tabpage_list_wins(tab)) do
      local buf = api.nvim_win_get_buf(win)
      if #nonames > 0 and empty_noname(buf) then
        api.nvim_win_set_buf(win, table.remove(nonames, 1))
        replaced[buf] = true
      end
    end
  end
  for buf in pairs(replaced) do
    if api.nvim_buf_is_valid(buf) and #vim.fn.win_findbuf(buf) == 0 then
      pcall(api.nvim_buf_delete, buf, {})
    end
  end
end

---------------------------------------------------------------------------------------------
-- Save

local restored = false
local dirty = false

--- The view (cursor, scroll) of the first window on each /tmp file, by file name.
local function save_temp_views()
  local views = {}
  for _, win in ipairs(api.nvim_list_wins()) do
    local name = api.nvim_buf_get_name(api.nvim_win_get_buf(win))
    if vim.startswith(name, '/tmp/') and not views[name] then
      views[name] = api.nvim_win_call(win, vim.fn.winsaveview)
    end
  end
  vim.fn.writefile({ vim.json.encode(views) }, temp_views_file)
end

--- What restore() needs to know about the session's windows, as { tab, win } in the numbering the
--- session restores (it leaves out floating and terminal windows):
---   dropped  plugin windows (file trees, pickers, quickfix): 'blank' makes :mksession keep them, as
---            empty buffers, so restore() closes them again
---   noname   windows on unnamed buffers, with the buffer's number: the session gives each window a
---            new empty buffer, so restore() puts back which showed the same one, and its text
local function save_windows()
  local dropped, noname = {}, {}
  for t, tab in ipairs(api.nvim_list_tabpages()) do
    local n = 0
    for _, win in ipairs(api.nvim_tabpage_list_wins(tab)) do
      local buf = api.nvim_win_get_buf(win)
      local bt = vim.bo[buf].buftype
      local unnamed = api.nvim_buf_get_name(buf) == ''
      if api.nvim_win_get_config(win).relative == '' and bt ~= 'terminal' then
        n = n + 1
        if bt == '' and unnamed then
          noname[#noname + 1] = { t, n, buf }
        elseif (bt ~= '' and bt ~= 'help' and bt ~= 'nowrite') or (bt == 'nowrite' and unnamed) then
          dropped[#dropped + 1] = { t, n }
        end
      end
    end
  end
  vim.fn.writefile({ vim.json.encode({ dropped = dropped, noname = noname }) }, windows_file)
end

--- Save session, ShaDa and unsaved buffers. `force` saves even if nothing seems changed.
function M.save(force)
  if not restored or (not dirty and not force) then
    return
  end
  local mode = api.nvim_get_mode().mode
  if mode:sub(1, 1) == 'c' or api.nvim_get_mode().blocking then
    return -- don't disturb the command line or a pending prompt; try again later
  end
  dirty = false
  vim.fn.mkdir(state_dir, 'p')
  pcall(vim.cmd, 'wshada')
  local ssop = vim.o.sessionoptions
  vim.o.sessionoptions = SESSION_OPTIONS
  local ok, err = pcall(vim.cmd, 'mksession! ' .. vim.fn.fnameescape(session_file))
  vim.o.sessionoptions = ssop
  if ok then pcall(save_windows) end
  if not ok then
    dirty = true
    vim.notify('Vim Online: could not save session: ' .. tostring(err), vim.log.levels.WARN)
  end
  pcall(stash_unsaved)
  pcall(save_temp_views)
end

local function mark_dirty()
  dirty = true
end

-- Typing and moving around: picked up by the periodic save.
api.nvim_create_autocmd({ 'TextChanged', 'TextChangedI', 'CursorMoved', 'CursorMovedI', 'WinResized' }, {
  group = group,
  callback = mark_dirty,
})

-- Opening/closing files, windows and tabs: save almost right away, so a quick reload
-- (e.g. just after dropping a file in) doesn't lose it. A reload can't wait for a save,
-- because the save is asynchronous (Neovim → page → IndexedDB).
local SOON_MS = 300
local soon = assert(vim.uv.new_timer())
api.nvim_create_autocmd({
  'BufAdd', 'BufDelete', 'BufEnter', 'BufWritePost', 'WinNew', 'WinClosed',
  'TabNew', 'TabClosed', 'DirChanged',
}, {
  group = group,
  callback = function()
    dirty = true
    soon:stop()
    soon:start(SOON_MS, 0, vim.schedule_wrap(function()
      M.save()
    end))
  end,
})

api.nvim_create_autocmd({ 'CursorHold', 'CursorHoldI', 'FocusLost', 'VimLeavePre' }, {
  group = group,
  callback = function()
    M.save()
  end,
})

local timer = assert(vim.uv.new_timer())
timer:start(SAVE_EVERY_MS, SAVE_EVERY_MS, vim.schedule_wrap(function()
  M.save()
end))

---------------------------------------------------------------------------------------------
-- Live copy
--
-- A save started while the page is being left can't finish (Neovim → page → IndexedDB is
-- asynchronous). So the page keeps a live copy of every modified buffer, fed line by line from
-- here, and writes it synchronously when the page is hidden or unloaded. Events, on the
-- page's 'vimonline_unsaved' notification:
--   'full', buf, name, lines            the page's copy of buf is now exactly `lines`
--   'lines', buf, first, last, lines    replace lines [first, last) (0-based) with `lines`
--   'drop', buf                         buf has no unsaved changes any more

local chan = vim.g.vimonline_channel
local attached, synced = {}, {}

local function live(...)
  if chan then
    vim.rpcnotify(chan, 'vimonline_unsaved', ...)
  end
end

local function send_full(buf)
  if api.nvim_buf_is_loaded(buf) then
    live('full', buf, api.nvim_buf_get_name(buf), api.nvim_buf_get_lines(buf, 0, -1, false))
    synced[buf] = true
  end
end

local function send_drop(buf)
  if synced[buf] then
    live('drop', buf)
  end
  synced[buf] = nil
end

--- A buffer holding the user's text: not a plugin's window (dashboard, picker, file tree).
local function users_text(buf)
  return api.nvim_buf_is_loaded(buf) and vim.bo[buf].buftype == '' and vim.bo[buf].buflisted
end

local function attach(buf)
  if attached[buf] or not users_text(buf) then
    return
  end
  attached[buf] = api.nvim_buf_attach(buf, false, {
    on_lines = function(_, b, _, first, last_old, last_new)
      -- Plugins turn buffers into their own after they were opened: snacks.nvim's dashboard takes
      -- over Neovim's empty startup buffer and only then makes it 'nofile'. Stop following it.
      if not users_text(b) then
        send_drop(b)
        attached[b] = nil
        return true -- detach
      end
      if synced[b] then
        live('lines', b, first, last_old, api.nvim_buf_get_lines(b, first, last_new, false))
      else
        send_full(b)
      end
    end,
    on_reload = function(_, b)
      synced[b] = nil
      vim.schedule(function()
        if api.nvim_buf_is_loaded(b) and vim.bo[b].modified then send_full(b) else send_drop(b) end
      end)
    end,
    on_detach = function(_, b)
      attached[b] = nil
      send_drop(b)
    end,
  }) or nil
end

api.nvim_create_autocmd({ 'BufReadPost', 'BufNewFile', 'BufEnter', 'BufWinEnter' }, {
  group = group,
  callback = function(args)
    attach(args.buf)
  end,
})
-- Saved, or undone back to the saved state: nothing to keep.
api.nvim_create_autocmd('BufWritePost', {
  group = group,
  callback = function(args)
    if not vim.bo[args.buf].modified then send_drop(args.buf) end
  end,
})
api.nvim_create_autocmd('OptionSet', {
  group = group,
  pattern = 'modified',
  callback = function(args)
    if not vim.bo[args.buf].modified then send_drop(args.buf) end
  end,
})
-- Turned into a plugin's buffer (see attach): not the user's text any more.
api.nvim_create_autocmd('OptionSet', {
  group = group,
  pattern = { 'buftype', 'buflisted' },
  callback = function()
    local buf = api.nvim_get_current_buf()
    if not users_text(buf) then send_drop(buf) end
  end,
})
-- Window views (cursor, scroll), for the same reason: the session is saved every few seconds, so
-- a reload would otherwise lose where the cursor went since. Events:
--   'view', entry        the current window's view changed
--   'views', entries     the views of every window (windows opened, closed or moved)
-- entry = { tab, win, name, view }: tab and window numbers, the buffer's name, winsaveview().

local function view_entry(win)
  local name = api.nvim_buf_get_name(api.nvim_win_get_buf(win))
  if name == '' or api.nvim_win_get_config(win).relative ~= '' then return nil end
  return {
    tab = api.nvim_tabpage_get_number(api.nvim_win_get_tabpage(win)),
    win = api.nvim_win_get_number(win),
    name = name,
    view = api.nvim_win_call(win, vim.fn.winsaveview),
  }
end

api.nvim_create_autocmd({ 'CursorMoved', 'CursorMovedI', 'WinScrolled' }, {
  group = group,
  callback = function()
    if not restored then return end
    local e = view_entry(api.nvim_get_current_win())
    if e then live('view', e) end
  end,
})

local function send_views()
  if not restored then return end
  local entries = {}
  for _, win in ipairs(api.nvim_list_wins()) do
    entries[#entries + 1] = view_entry(win)
  end
  live('views', entries)
end
api.nvim_create_autocmd({ 'BufWinEnter', 'WinNew', 'WinClosed', 'TabNew', 'TabClosed', 'TabEnter' }, {
  group = group,
  -- Scheduled: WinClosed runs while the window still exists.
  callback = function() vim.schedule(send_views) end,
})

-- Renamed: the page's copy needs the new name.
api.nvim_create_autocmd('BufFilePost', {
  group = group,
  callback = function(args)
    if synced[args.buf] then send_full(args.buf) end
  end,
})

---------------------------------------------------------------------------------------------
-- Restore

--- The tutorial a lost temp file was a copy of: :Tutor opens a copy named
--- tempname() .. '.vim-01-beginner.tutor'.
local function tutor_name(path)
  return path:match('/%d+%.([^/]+)%.tutor$')
end

--- Files under /tmp don't survive a reload (only ~ is saved), so the session brings their windows
--- back as empty buffers. Reopen tutorials where the user left off; drop the rest, which leaves the
--- startup buffer empty when nothing else was open, so the start screen shows.
local function reopen_lost_temp_files(live_views)
  -- The session can't keep their cursor: it lands on an empty buffer and is clamped to line 1.
  -- The page's live copy is the newest; temp-views.json is from the last session save.
  local views = vim.tbl_extend('force', read_json(temp_views_file) or {}, live_views)
  for _, buf in ipairs(api.nvim_list_bufs()) do
    local name = api.nvim_buf_get_name(buf)
    if vim.startswith(name, '/tmp/') and vim.fn.filereadable(name) == 0 and not vim.bo[buf].modified then
      local tutor = tutor_name(name)
      local wins = vim.fn.win_findbuf(buf)
      if tutor and #wins > 0 then
        local view = views[name] or api.nvim_win_call(wins[1], vim.fn.winsaveview)
        local reopened = pcall(api.nvim_win_call, wins[1], function()
          vim.cmd('silent Tutor ' .. vim.fn.fnameescape(tutor))
        end)
        local new = api.nvim_win_get_buf(wins[1])
        if reopened and new ~= buf then
          for _, win in ipairs(wins) do
            api.nvim_win_set_buf(win, new)
            api.nvim_win_call(win, function() vim.fn.winrestview(view) end)
          end
        end
      end
      if api.nvim_buf_is_valid(buf) then pcall(vim.cmd, 'silent bwipeout ' .. buf) end
    end
  end
end

--- Put windows back where the page's live copy says they were (newer than the session, see
--- "Window views" above). Returns the views by file name, for files that are reopened later.
local function restore_live_views(live)
  local by_name = {}
  if not live or type(live.views) ~= 'table' then return by_name end
  local tabs = api.nvim_list_tabpages()
  for _, e in ipairs(live.views) do
    if type(e) == 'table' and type(e.name) == 'string' and type(e.view) == 'table' then
      by_name[e.name] = by_name[e.name] or e.view
      local tab = tabs[e.tab]
      local win = tab and api.nvim_tabpage_list_wins(tab)[e.win]
      if win and api.nvim_buf_get_name(api.nvim_win_get_buf(win)) == e.name then
        pcall(api.nvim_win_call, win, function() vim.fn.winrestview(e.view) end)
      end
    end
  end
  return by_name
end

--- save_windows' record, with the windows resolved to handles (before any is closed).
local function windows_info()
  local saved = read_json(windows_file) or {}
  local tabs = api.nvim_list_tabpages()
  local function win_at(e)
    local tab = type(e) == 'table' and tabs[e[1]]
    return tab and api.nvim_tabpage_list_wins(tab)[e[2]] or nil
  end
  local info = { dropped = {}, noname = {} }
  for _, e in ipairs(type(saved.dropped) == 'table' and saved.dropped or {}) do
    info.dropped[#info.dropped + 1] = win_at(e)
  end
  for _, e in ipairs(type(saved.noname) == 'table' and saved.noname or {}) do
    local win = win_at(e)
    if win and type(e[3]) == 'number' then info.noname[#info.noname + 1] = { win = win, buf = e[3] } end
  end
  return info
end

local function close_dropped_windows(wins)
  for _, win in ipairs(wins) do
    if api.nvim_win_is_valid(win) and #api.nvim_list_wins() > 1 then
      local buf = api.nvim_win_get_buf(win)
      pcall(api.nvim_win_close, win, true)
      if api.nvim_buf_is_valid(buf) and #vim.fn.win_findbuf(buf) == 0 and not vim.bo[buf].modified then
        pcall(api.nvim_buf_delete, buf, {})
      end
    end
  end
end

function M.forget()
  vim.fn.delete(session_file)
  vim.fn.delete(windows_file)
  vim.fn.delete(temp_views_file)
  vim.fn.delete(unsaved_dir, 'rf')
  stashed_ticks = {}
  api.nvim_echo({ { 'Vim Online: saved session forgotten. The next save starts a new one.' } }, true, {})
end

api.nvim_create_user_command('VimOnlineForgetSession', function()
  M.forget()
end, { desc = 'Forget the saved session (windows, open files, unsaved changes)' })

local function restore()
  local live_copy = read_json(live_file)
  local sourced = false
  local wins = { dropped = {}, noname = {} }
  -- opts.empty: "Start again" after :q. The old session is replaced by this one at the next save.
  if not opts.empty and vim.fn.argc() == 0 and vim.fn.filereadable(session_file) == 1 then
    sourced = true
    local ok, err = pcall(vim.cmd, 'silent source ' .. vim.fn.fnameescape(session_file))
    if not ok then
      -- Keep the broken file for inspection, but don't trip over it again.
      vim.fn.rename(session_file, session_file .. '.bad')
      api.nvim_echo({ {
        'Vim Online: could not fully restore the last session (' .. tostring(err) .. '). Saved a copy as session.vim.bad.',
        'WarningMsg',
      } }, true, {})
    end
    local ok_info, info = pcall(windows_info)
    if ok_info then wins = info end
    pcall(close_dropped_windows, wins.dropped)
  end
  local ok, err = pcall(restore_unsaved, wins.noname)
  if not ok then
    api.nvim_echo({ { 'Vim Online: could not restore unsaved changes: ' .. tostring(err), 'WarningMsg' } }, true, {})
  end
  -- After restore_unsaved, so cursors land in the restored text.
  local live_views = {}
  if sourced then
    ok, live_views = pcall(restore_live_views, live_copy)
    if not ok then live_views = {} end
  end
  -- After restore_unsaved: a /tmp file with restored unsaved changes is modified, and kept.
  ok, err = pcall(reopen_lost_temp_files, live_views)
  if not ok then
    api.nvim_echo({ { 'Vim Online: could not reopen temporary files: ' .. tostring(err), 'WarningMsg' } }, true, {})
  end
  vim.fn.delete(live_file)
  restored = true
  -- Watch every loaded buffer from now on, and tell the page its old live copy has been used.
  for _, buf in ipairs(api.nvim_list_bufs()) do
    attach(buf)
    if api.nvim_buf_is_loaded(buf) and vim.bo[buf].modified and vim.bo[buf].buftype == '' then
      send_full(buf)
    end
  end
  send_views()
  live('restored')
  M.save(true)
  if #pending_mounts > 0 then
    api.nvim_echo({ {
      'Some files from your disk need permission again: run :VimOnlineReconnect (they are read-only until then).',
      'WarningMsg',
    } }, true, {})
  end
end

if vim.v.vim_did_enter == 1 then
  restore()
else
  api.nvim_create_autocmd('VimEnter', { group = group, nested = true, once = true, callback = restore })
end
