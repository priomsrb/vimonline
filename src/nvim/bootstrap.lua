-- Vim Online: Neovim-side setup, run once over RPC right after startup.
-- Talks back to the page with rpcnotify/rpcrequest on the UI's channel.
local chan, help_txt = ...
vim.g.vimonline_channel = chan

local function notify(event, ...)
  vim.rpcnotify(chan, 'vimonline_' .. event, ...)
end

-- :help vimonline. The file lives outside ~ (not saved) in its own runtime directory. Configs
-- that reset 'runtimepath' (lazy.nvim does) drop it, so it's added again once they've loaded.
if help_txt then
  local root = '/vimonline'
  vim.fn.mkdir(root .. '/doc', 'p')
  local f = assert(io.open(root .. '/doc/vimonline.txt', 'wb'))
  f:write(help_txt)
  f:close()
  vim.cmd.helptags(vim.fn.fnameescape(root .. '/doc'))
  local function add_help()
    if not vim.tbl_contains(vim.opt.runtimepath:get(), root) then vim.opt.runtimepath:append(root) end
  end
  add_help()
  vim.api.nvim_create_autocmd('VimEnter', { once = true, callback = add_help })
end

-- Clipboard: + and * registers <-> the browser Clipboard API.
local function copy(lines, regtype)
  notify('clipboard_copy', lines, regtype)
end
local function paste()
  return vim.rpcrequest(chan, 'vimonline_clipboard_paste')
end
vim.g.clipboard = {
  name = 'browser',
  copy = { ['+'] = copy, ['*'] = copy },
  paste = { ['+'] = paste, ['*'] = paste },
  cache_enabled = 0,
}

-- Copy/paste shortcuts (handled by the page): Ctrl+C/X/V, or Cmd+C/X/V on macOS. They copy or cut
-- a visual/select selection to + and paste in insert, command-line, terminal and visual mode;
-- otherwise the keys reach Neovim as usual (Ctrl+C interrupts, Ctrl+V starts a visual block).
-- let g:vimonline_clipboard_shortcuts = 0 leaves them all to Neovim.
_G.VimOnline = _G.VimOnline or {}
VimOnline.clipboard = {
  -- Yank (or delete) the selection into +, like "+y / "+d. False when nothing is selected.
  copy = function(cut)
    if vim.fn.mode():match('^[sS\19]') then vim.cmd('normal! \7') end -- select -> visual
    if not vim.fn.mode():match('^[vV\22]') then return false end
    vim.cmd('normal! "+' .. (cut and 'd' or 'y'))
    return true
  end,
}
vim.cmd([[
  function! VimOnlineClipboardShortcutsChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_clipboard_shortcuts', get(g:, 'vimonline_clipboard_shortcuts', 1))
  endfunction
  call dictwatcheradd(g:, 'vimonline_clipboard_shortcuts', 'VimOnlineClipboardShortcutsChanged')
]])
notify('clipboard_shortcuts', vim.g.vimonline_clipboard_shortcuts == nil and 1 or vim.g.vimonline_clipboard_shortcuts)

-- vim.ui.open (gx, :Open): web links open in a new browser tab. There is no system handler for
-- anything else (files, other schemes), and a custom opt.cmd has no program to run.
local ui_open = vim.ui.open
vim.ui.open = function(path, opt)
  if opt and opt.cmd then return ui_open(path, opt) end
  if type(path) ~= 'string' or not (path:match('^https?://') or path:match('^mailto:')) then
    return nil, ('vim.ui.open: only web links can be opened here (%s)'):format(tostring(path))
  end
  if not vim.rpcrequest(chan, 'vimonline_open_url', path) then
    return nil, 'vim.ui.open: the browser blocked the new tab'
  end
  -- What callers expect from vim.system (gx waits on it): already done.
  local done = { code = 0, signal = 0, stdout = '', stderr = '' }
  return {
    cmd = { 'browser', path },
    pid = 0,
    wait = function() return done end,
    kill = function() end,
    write = function() end,
    is_closing = function() return true end,
  }
end

-- Report how many listed buffers have unsaved changes, and how many of those hot exit can't bring
-- back (only 'buftype' '' is kept: session.lua), so the page can warn before closing.
local group = vim.api.nvim_create_augroup('vimonline', { clear = true })
local last_modified, last_unrecoverable = -1, -1
local function report_modified()
  local n, unrecoverable = 0, 0
  for _, b in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(b) and vim.bo[b].buflisted and vim.bo[b].modified then
      n = n + 1
      if vim.bo[b].buftype ~= '' then unrecoverable = unrecoverable + 1 end
    end
  end
  if n ~= last_modified or unrecoverable ~= last_unrecoverable then
    last_modified, last_unrecoverable = n, unrecoverable
    notify('modified', n, unrecoverable)
  end
end
local function schedule_report() vim.schedule(report_modified) end
-- Neovim 0.13 removed BufModifiedSet; OptionSet on 'modified' replaces it.
vim.api.nvim_create_autocmd('OptionSet', { group = group, pattern = 'modified', callback = schedule_report })
vim.api.nvim_create_autocmd({ 'BufAdd', 'BufDelete', 'BufWipeout', 'BufWritePost' }, {
  group = group,
  callback = schedule_report,
})
report_modified()

-- Asking "Leave site?" when the page is closed or reloaded. 'auto' (default): only when something
-- would be lost (unsaved changes hot exit can't bring back, e.g. in ?fresh mode). 1: also always in
-- a normal tab, where Ctrl+W closes it. 0: never.
vim.cmd([[
  function! VimOnlineConfirmCloseChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_confirm_close', get(g:, 'vimonline_confirm_close', 'auto'))
  endfunction
  call dictwatcheradd(g:, 'vimonline_confirm_close', 'VimOnlineConfirmCloseChanged')
]])
notify('confirm_close', vim.g.vimonline_confirm_close == nil and 'auto' or vim.g.vimonline_confirm_close)

-- What / shows next time: 'about' (the about page) or 'editor' (straight to the editor), like the about
-- page's "Always start the editor". The page remembers it; unset leaves the checkbox's choice alone.
vim.cmd([[
  function! VimOnlineStartPageChanged(dict, key, change) abort
    if has_key(a:change, 'new')
      call rpcnotify(g:vimonline_channel, 'vimonline_start_page', a:change.new)
    endif
  endfunction
  call dictwatcheradd(g:, 'vimonline_start_page', 'VimOnlineStartPageChanged')
]])
if vim.g.vimonline_start_page ~= nil then notify('start_page', vim.g.vimonline_start_page) end

-- Key aliases for keys the browser reserves (Ctrl+W/T/N in a normal tab).
-- Users can override in their config: let g:vimonline_key_aliases = {'<A-w>': '<C-w>'}
-- or set it to {} to turn aliases off.
if vim.g.vimonline_key_aliases == nil then
  vim.g.vimonline_key_aliases = { ['<A-w>'] = '<C-w>', ['<A-t>'] = '<C-t>', ['<A-n>'] = '<C-n>' }
end
vim.cmd([[
  function! VimOnlineAliasesChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_key_aliases', get(g:, 'vimonline_key_aliases', {}))
  endfunction
  call dictwatcheradd(g:, 'vimonline_key_aliases', 'VimOnlineAliasesChanged')
]])
notify('key_aliases', vim.g.vimonline_key_aliases)

-- Smooth scrolling (done by the page). Off unless g:vimonline_smooth_scroll is set: v:true for the
-- page's default settle time, or a number of ms (0 or v:false is off).
vim.cmd([[
  function! VimOnlineSmoothScrollChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_smooth_scroll', get(g:, 'vimonline_smooth_scroll', v:null))
  endfunction
  call dictwatcheradd(g:, 'vimonline_smooth_scroll', 'VimOnlineSmoothScrollChanged')
]])
notify('smooth_scroll', vim.g.vimonline_smooth_scroll)

-- Space in px between the window edge and the grid.
-- A number sets every side (0 removes it); a dict sets some sides, e.g. {'top': 4, 'left': 10}, and the
-- rest keep the page's default (left/right 6, top/bottom 0). Reassign the variable to apply a change.
-- The padding takes the background of the cells next to it; g:vimonline_padding_follow_cells = 0
-- paints it in Normal's background instead.
vim.cmd([[
  function! VimOnlinePaddingFollowChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_padding_follow_cells', get(g:, 'vimonline_padding_follow_cells', 1))
  endfunction
  call dictwatcheradd(g:, 'vimonline_padding_follow_cells', 'VimOnlinePaddingFollowChanged')
]])
notify('padding_follow_cells', vim.g.vimonline_padding_follow_cells == nil and 1 or vim.g.vimonline_padding_follow_cells)
vim.cmd([[
  function! VimOnlinePaddingChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_padding', get(g:, 'vimonline_padding', v:null))
  endfunction
  call dictwatcheradd(g:, 'vimonline_padding', 'VimOnlinePaddingChanged')
]])
notify('padding', vim.g.vimonline_padding)

-- Font size: set it with 'guifont' (e.g. `set guifont=Cascadia\ Code:h12`, size in points).
-- Ctrl/Cmd +/-/0 and Ctrl+wheel zoom (kept across reloads; 0 goes back to 'guifont' from the config).
-- let g:vimonline_zoom_keys = 0 leaves those keys to Neovim and the browser.
vim.cmd([[
  function! VimOnlineZoomKeysChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_zoom_keys', get(g:, 'vimonline_zoom_keys', 1))
  endfunction
  call dictwatcheradd(g:, 'vimonline_zoom_keys', 'VimOnlineZoomKeysChanged')
]])
notify('zoom_keys', vim.g.vimonline_zoom_keys == nil and 1 or vim.g.vimonline_zoom_keys)

-- Extra keys row on touch devices (Esc, sticky Ctrl, Tab, symbols). let g:vimonline_mobile_keys =
-- 'auto' (default: touch devices without a hardware keyboard), 1 (always) or 0 (never).
vim.cmd([[
  function! VimOnlineMobileKeysChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_mobile_keys', get(g:, 'vimonline_mobile_keys', 'auto'))
  endfunction
  call dictwatcheradd(g:, 'vimonline_mobile_keys', 'VimOnlineMobileKeysChanged')
]])
notify('mobile_keys', vim.g.vimonline_mobile_keys == nil and 'auto' or vim.g.vimonline_mobile_keys)
-- The page sees `grid_scroll` both for scrolling and for inserted/deleted lines. Tell it which
-- windows' top line changed in this redraw; on_win runs before that redraw's events are flushed.
local toplines = {}
vim.api.nvim_set_decoration_provider(vim.api.nvim_create_namespace('vimonline_scroll'), {
  on_win = function(_, win, _, toprow)
    local prev = toplines[win]
    toplines[win] = toprow
    local setting = vim.g.vimonline_smooth_scroll
    if prev and prev ~= toprow and (setting == true or (type(setting) == 'number' and setting > 0)) then
      local pos = vim.api.nvim_win_get_position(win)
      notify('scrolled', pos[1], pos[2], vim.api.nvim_win_get_height(win), vim.api.nvim_win_get_width(win))
    end
    return false
  end,
})
vim.api.nvim_create_autocmd('WinClosed', {
  group = group,
  callback = function(ev) toplines[tonumber(ev.match)] = nil end,
})

-- Vim Online's own messages (from the page and from plugins.lua). They go through vim.notify, so
-- plugins like noice.nvim and snacks.nvim show them as notifications, and not before startup has
-- settled: noice takes over messages only after VimEnter (lazy.nvim's VeryLazy), and messages shown
-- before that, with LazyVim's cmdheight=0 or simply wrapping onto a second line, stop at a "Press
-- ENTER" prompt that takes the next key.
_G.VimOnline = _G.VimOnline or {}
do
  local SETTLE_MS = 300
  local queue = {} ---@type { [1]: string, [2]: integer }[]
  local settled = false
  local function flush()
    settled = true
    local q = queue
    queue = {}
    for _, m in ipairs(q) do vim.notify(m[1], m[2]) end
  end
  vim.api.nvim_create_autocmd('VimEnter', {
    group = group,
    once = true,
    callback = function() vim.defer_fn(flush, SETTLE_MS) end,
  })
  if vim.v.vim_did_enter == 1 then vim.defer_fn(flush, SETTLE_MS) end

  --- level: a vim.log.levels value (default INFO).
  function VimOnline.notify(msg, level)
    level = level or vim.log.levels.INFO
    if settled then
      vim.schedule(function() vim.notify(msg, level) end)
    else
      table.insert(queue, { msg, level })
    end
  end
end

-- Scrollbars (drawn by the page over each window's last column). After every redraw, send where each
-- window's text area is and which buffer lines it shows, when that changed.
-- let g:vimonline_scrollbar = 0 hides them.
local last_bars
local function report_scrollbars()
  local bars, key = {}, {}
  local setting = vim.g.vimonline_scrollbar
  if setting ~= 0 and setting ~= false then
    for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
      if vim.api.nvim_win_get_config(win).relative == '' then
        local info = vim.fn.getwininfo(win)[1]
        local bar = {
          win = win,
          -- winrow/wincol are 1-based and include the winbar; height doesn't.
          row = info.winrow - 1 + (info.winbar or 0),
          col = info.wincol - 1,
          height = info.height,
          width = info.width,
          top = info.topline,
          bot = info.botline,
          lines = vim.api.nvim_buf_line_count(info.bufnr),
        }
        bars[#bars + 1] = bar
        key[#key + 1] = table.concat({ win, bar.row, bar.col, bar.height, bar.width, bar.top, bar.bot, bar.lines }, ',')
      end
    end
  end
  local k = table.concat(key, ';')
  if k ~= last_bars then
    last_bars = k
    notify('scrollbars', bars)
  end
end
-- Mouse cursors (the page picks one per cell: resize arrows on separators, an arrow over the tabline,
-- statuslines, columns before the text and the command line). After every redraw, send where the
-- windows are, when that changed. Rows/cols are 0-based screen cells.
local last_layout
local function border_sides(border)
  if border == nil or border == '' or border == 'none' then return 0, 0, 0, 0 end
  if type(border) == 'string' then return 1, 1, 1, 1 end -- 'single', 'rounded', …
  local n = #border
  if n == 0 then return 0, 0, 0, 0 end
  local function side(i) -- 1-based position in the 8-item list: top-left, top, top-right, right, …
    local e = border[((i - 1) % n) + 1]
    if type(e) == 'table' then e = e[1] end
    return (e and e ~= '') and 1 or 0
  end
  return side(2), side(4), side(6), side(8)
end
local function report_mouse_layout()
  local wins, floats, key = {}, {}, {}
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    local cfg = vim.api.nvim_win_get_config(win)
    local info = vim.fn.getwininfo(win)[1]
    if cfg.relative == '' then
      -- winrow/wincol are 1-based and include the winbar; height doesn't.
      local w = {
        row = info.winrow - 1,
        col = info.wincol - 1,
        height = info.height + (info.winbar or 0),
        width = info.width,
        winbar = info.winbar or 0,
        textoff = info.textoff,
      }
      wins[#wins + 1] = w
      key[#key + 1] = table.concat({ w.row, w.col, w.height, w.width, w.winbar, w.textoff }, ',')
    elseif cfg.focusable ~= false and not cfg.hide then
      -- A float's position is its outer box, border included.
      local pos = vim.api.nvim_win_get_position(win)
      local top, right, bottom, left = border_sides(cfg.border)
      local f = {
        row = pos[1],
        col = pos[2],
        height = info.height + top + bottom,
        width = info.width + left + right,
        top = top,
        left = left,
        bottom = bottom,
        right = right,
        textoff = info.textoff,
        zindex = cfg.zindex or 50,
      }
      floats[#floats + 1] = f
      key[#key + 1] = table.concat({ 'f', f.row, f.col, f.height, f.width, top, left, bottom, right, f.textoff, f.zindex }, ',')
    end
  end
  local stal = vim.o.showtabline
  local layout = {
    mouse = vim.o.mouse ~= '',
    tabline = (stal == 2 or (stal == 1 and #vim.api.nvim_list_tabpages() > 1)) and 1 or 0,
    cmdrow = vim.o.lines - vim.o.cmdheight,
    wins = wins,
    floats = floats,
  }
  local k = table.concat(key, ';') .. '|' .. tostring(layout.mouse) .. layout.tabline .. ',' .. layout.cmdrow
  if k ~= last_layout then
    last_layout = k
    notify('mouse_layout', layout)
  end
end
vim.api.nvim_create_autocmd('OptionSet', {
  group = group,
  pattern = 'mouse',
  callback = function() vim.schedule(report_mouse_layout) end,
})

vim.api.nvim_set_decoration_provider(vim.api.nvim_create_namespace('vimonline_scrollbar'), {
  on_end = function()
    report_scrollbars()
    report_mouse_layout()
  end,
})

-- let g:vimonline_mouse_cursors = 0 keeps the text cursor everywhere and leaves Cmd/Ctrl+click on
-- links to Neovim.
vim.cmd([[
  function! VimOnlineMouseCursorsChanged(dict, key, change) abort
    call rpcnotify(g:vimonline_channel, 'vimonline_mouse_cursors', get(g:, 'vimonline_mouse_cursors', 1))
  endfunction
  call dictwatcheradd(g:, 'vimonline_mouse_cursors', 'VimOnlineMouseCursorsChanged')
]])
notify('mouse_cursors', vim.g.vimonline_mouse_cursors == nil and 1 or vim.g.vimonline_mouse_cursors)
-- The window at screen cell (row, col) (0-based); floats on top win.
local function window_at(row, col)
  local target, z = nil, -1
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    local cfg = vim.api.nvim_win_get_config(win)
    local zindex = cfg.relative == '' and 0 or (cfg.focusable ~= false and (cfg.zindex or 50) or -1)
    local pos = vim.api.nvim_win_get_position(win)
    local h, w = vim.api.nvim_win_get_height(win), vim.api.nvim_win_get_width(win)
    if zindex > z and row >= pos[1] and row < pos[1] + h and col >= pos[2] and col < pos[2] + w then
      target, z = win, zindex
    end
  end
  return target
end

VimOnline.touch = {
  -- Is screen cell (row, col) (0-based) inside the visual selection? A long press there opens the
  -- copy menu instead of starting a new selection. Compared on screen, in reading order.
  in_selection = function(row, col)
    local mode = vim.fn.mode()
    if not mode:match('^[vV\22]') then return false end
    local win = vim.api.nvim_get_current_win()
    if window_at(row, col) ~= win then return false end
    local s, e = vim.fn.getpos('v'), vim.fn.getpos('.')
    if s[2] > e[2] or (s[2] == e[2] and s[3] > e[3]) then s, e = e, s end
    if mode == 'V' then
      s[3] = 1
      e[3] = math.max(1, vim.fn.col({ e[2], '$' }) - 1)
    end
    local top, bot = vim.fn.line('w0'), vim.fn.line('w$')
    local function at(p, last) -- {row, col}, 0-based; off-screen ends are past the window's edges
      if p[2] < top then return { -1, -1 } end
      if p[2] > bot then return { math.huge, math.huge } end
      local sp = vim.fn.screenpos(win, p[2], p[3])
      if sp.row == 0 then return last and { math.huge, math.huge } or { -1, -1 } end
      return { sp.row - 1, (last and sp.endcol or sp.col) - 1 }
    end
    local a, b = at(s, false), at(e, true)
    if mode == '\22' then
      local c1, c2 = math.min(a[2], b[2]), math.max(a[2], b[2])
      return row >= a[1] and row <= b[1] and col >= c1 and col <= c2
    end
    if mode == 'V' then return row >= a[1] and row <= b[1] end
    local key = function(r, c) return r * 1e6 + c end
    return key(row, col) >= key(a[1], a[2]) and key(row, col) <= key(b[1], b[2])
  end,
}

VimOnline.scrollbar = {
  refresh = function()
    last_bars = nil
    report_scrollbars()
  end,
  -- Make `top` the window's first line (dragging the thumb). CTRL-E/CTRL-Y with a count, which move
  -- the cursor along like the mouse wheel; setting the topline alone is undone to keep the cursor visible.
  scroll_to = function(win, top)
    if not vim.api.nvim_win_is_valid(win) then return end
    vim.api.nvim_win_call(win, function()
      top = math.max(1, math.min(vim.api.nvim_buf_line_count(0), top))
      local delta = top - vim.fn.line('w0')
      if delta ~= 0 then
        vim.cmd('normal! ' .. math.abs(delta) .. (delta > 0 and '\5' or '\25'))
      end
    end)
  end,
  -- Touch drag on the grid: scroll the window at screen cell (row, col) (0-based) by `lines` (down > 0,
  -- CTRL-E/CTRL-Y) and `cols` (right > 0, zl/zh, only without 'wrap'). Floats on top win.
  touch = function(row, col, lines, cols)
    local target = window_at(row, col)
    if not target then return end
    vim.api.nvim_win_call(target, function()
      if lines ~= 0 then vim.cmd('normal! ' .. math.abs(lines) .. (lines > 0 and '\5' or '\25')) end
      if cols ~= 0 and not vim.wo.wrap then vim.cmd('normal! ' .. math.abs(cols) .. (cols > 0 and 'zl' or 'zh')) end
    end)
  end,
  -- A page down (dir > 0, CTRL-F) or up (CTRL-B): clicking the track.
  page = function(win, dir)
    if not vim.api.nvim_win_is_valid(win) then return end
    vim.api.nvim_win_call(win, function()
      vim.cmd('normal! ' .. (dir > 0 and '\6' or '\2'))
    end)
  end,
}
vim.cmd([[
  function! VimOnlineScrollbarChanged(dict, key, change) abort
    call luaeval('VimOnline.scrollbar.refresh()')
  endfunction
  call dictwatcheradd(g:, 'vimonline_scrollbar', 'VimOnlineScrollbarChanged')
]])

-- 'autoread' file watching needs OS file-watch APIs this build doesn't have (ENOSYS on every
-- write). Skip runtime/plugin/autoread.lua; 'autoread' still works via :checktime.
vim.g.loaded_autoread = 1

-- Writing files: overwrite in place (no rename-and-rewrite), and keep backup files out of the
-- file's own folder, so linked disk folders only ever see the real file change.
vim.o.backupcopy = 'yes'
vim.opt.backupdir:remove('.')

-- Only ~ (browser storage) and /disk (linked files) are saved; everything else lives in memory
-- and is gone on reload. Start in ~, and say so when a write lands anywhere else.
if vim.fn.getcwd() == '/' then
  vim.cmd.cd('~')
end
local function persisted(path)
  local home = vim.fn.expand('~') .. '/'
  return vim.startswith(path, home) or vim.startswith(path, '/disk/')
end
vim.api.nvim_create_autocmd('BufWritePost', {
  group = group,
  callback = function(args)
    local path = vim.fn.fnamemodify(args.match, ':p')
    if not persisted(path) then
      vim.schedule(function()
        vim.api.nvim_echo({ {
          ('"%s" is only kept in memory and will be lost on reload. Save under ~ or in a linked folder.')
            :format(vim.fn.fnamemodify(path, ':~')),
          'WarningMsg',
        } }, true, {})
      end)
    elseif vim.startswith(path, vim.fn.expand('~/files/')) and not vim.b[args.buf].vimonline_copy_noted then
      -- A file opened in Firefox/Safari is a copy (no File System Access API): say so on its
      -- first save, since :w doesn't change the original on the computer.
      vim.b[args.buf].vimonline_copy_noted = true
      vim.schedule(function()
        vim.api.nvim_echo({ {
          "Saved the browser's copy, not the original: :VimOnlineDownload saves it to your computer.",
          'WarningMsg',
        } }, true, {})
      end)
    end
  end,
})

-- Startup: tell the page when the user's config has loaded (VimEnter), and whether it reported
-- errors, so it can offer safe mode. A config that never gets here is stuck; the page notices.
vim.api.nvim_create_autocmd('VimEnter', {
  group = group,
  once = true,
  callback = function()
    -- Only errors the user saw: v:errmsg is also set by `silent!` commands that failed on purpose
    -- (`filetype off` before filetype detection is on, for one).
    if vim.v.errmsg ~= '' then
      local history = vim.api.nvim_exec2('messages', { output = true }).output
      local last, after_header
      for line in history:gmatch('[^\n]+') do
        if line:match('^Error detected while processing') or line:match('^Error in ') then
          after_header = true
          last = last or vim.v.errmsg
        elseif after_header or line:find('E%d+:') then
          -- The first line after "Error in …" is the message itself.
          if not line:match('^%s') and not line:match('^line%s+%d+:$') then
            last, after_header = line, false
          end
        end
      end
      if last then notify('startup_error', last) end
    end
    notify('ready')
  end,
})

-- :VimOnlineConfig opens whichever config file Neovim actually loads.
vim.api.nvim_create_user_command('VimOnlineConfig', function()
  local home = vim.fn.expand('~')
  local init_vim = home .. '/.config/nvim/init.vim'
  local candidates = {
    home .. '/.config/nvim/init.lua',
    init_vim,
  }
  for _, p in ipairs(candidates) do
    if vim.fn.filereadable(p) == 1 then
      -- A Vim Online shim for a Vim config? Open the real config it sources.
      if p == init_vim then
        for _, line in ipairs(vim.fn.readfile(p, '', 10)) do
          local src = line:match('^source%s+(.+)$')
          if src and vim.fn.readfile(p, '', 1)[1]:find('Created by Vim Online', 1, true) then
            p = vim.fn.expand(src)
          end
        end
      end
      vim.cmd.edit(vim.fn.fnameescape(p))
      return
    end
  end
  vim.api.nvim_echo({ {
    'No config yet. :VimOnlineConfigImport imports the one you have, or create ~/.config/nvim/init.lua.',
  } }, true, {})
end, { desc = 'Edit your Neovim/Vim config' })

-- Commands that act on the browser.
local commands = {
  ConfigImport = 'Import your Neovim or Vim config from your computer (paste or drop it)',
  ConfigRemove = 'Remove your config (a backup is kept) and restart',
  ConfigUpdate = 'Download the config from GitHub again if it changed (on a /<owner>/<repo> page)',
  ConfigKeep = 'Make the config from GitHub your own (on a /<owner>/<repo> page)',
  Fullscreen = 'Toggle fullscreen (captures Ctrl+W/T/N in Chromium)',
  Keys = 'Explain which keys the browser reserves right now',
  Open = 'Open files from your computer',
  OpenFolder = 'Open a folder from your computer',
  SaveAs = 'Save this buffer to a new file on your computer',
  Download = 'Download this buffer',
  Reconnect = 'Re-grant access to disk files from an earlier session',
  GitHubToken = 'Set a GitHub token for plugin downloads (raises the rate limit)',
  Install = 'Install Vim Online as an app (every key reaches Neovim there)',
  ClearAll = 'Delete everything Vim Online saved in this browser (asks first) and restart',
}
for name, desc in pairs(commands) do
  vim.api.nvim_create_user_command('VimOnline' .. name, function()
    notify('command', name:lower())
  end, { desc = desc })
end
