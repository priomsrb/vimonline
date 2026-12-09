-- Vim Online: image files open as a picture (run over RPC after net.lua, before the session restores).
--
-- Neovim can't draw pixels, so an image buffer holds one placeholder character per screen cell and the
-- page's renderer (src/ui/renderer.ts) draws that cell's piece of the picture instead of the character:
--   * the character says which piece: U+100000 + row * 256 + col (Private Use, plane 16: one cell wide,
--     and unlike plane 15 not used by Nerd Font icons);
--   * the highlight says which picture: VimOnlineImage_<id>_<cols>_<rows>, read by the renderer from
--     hl_attr_define's info (the UI attaches with ext_hlstate). cols x rows is the box the picture
--     fits in, so a cell needs nothing else to be drawn.
-- So floats, the command line, scrolling and splits cover and move the picture like any text. The page
-- decodes the file (sent here as base64) and calls VimOnline.image.loaded with its size; the picture
-- is fitted to the smallest window of the tab page that shows it (never enlarged), and again whenever
-- those windows change size.
local chan = ...
local api = vim.api

local function notify(event, ...)
  vim.rpcnotify(chan, 'vimonline_' .. event, ...)
end

local TYPES = {
  png = 'image/png', jpg = 'image/jpeg', jpeg = 'image/jpeg', gif = 'image/gif', webp = 'image/webp',
  bmp = 'image/bmp', ico = 'image/x-icon', avif = 'image/avif',
}
local MAX_CELLS = 255 -- rows and columns: the piece's position takes one byte each
local MAX_BYTES = 64 * 1024 * 1024
local BASE = 0x100000

local ns = api.nvim_create_namespace('vimonline_image')
local group = api.nvim_create_augroup('vimonline_image', {})
local cell = { w = 8, h = 18 } -- CSS px, from the page
local images = {} -- buf -> { id, path, size, status = 'loading'|'ready'|'failed', width, height, hl, layout }
local by_id = {} -- id -> buf
local next_id = 0

local function char(cp)
  return string.char(
    0xF0 + math.floor(cp / 0x40000),
    0x80 + math.floor(cp / 0x1000) % 64,
    0x80 + math.floor(cp / 64) % 64,
    0x80 + cp % 64
  )
end

local function set_lines(buf, lines)
  local bo = vim.bo[buf]
  bo.readonly = false -- or "W10: Changing a readonly file"
  bo.modifiable = true
  api.nvim_buf_set_lines(buf, 0, -1, false, lines)
  bo.modifiable = false
  bo.modified = false
  bo.readonly = true
end

-- The windows of this tab page that show the buffer.
local function windows(buf)
  local wins = {}
  for _, win in ipairs(api.nvim_tabpage_list_wins(0)) do
    if api.nvim_win_get_buf(win) == buf then wins[#wins + 1] = win end
  end
  return wins
end

local function define_hl(img)
  -- Some attribute is needed: a group with none gives the cells no highlight of their own.
  if img.hl then api.nvim_set_hl(0, img.hl, { sp = '#010203' }) end
end

local function layout(buf)
  local img = images[buf]
  if not img or img.status ~= 'ready' or not api.nvim_buf_is_loaded(buf) then return end
  -- Every window shows the same lines, so they fit the smallest: a larger one would make the
  -- others scroll and cut the picture off.
  local wins = windows(buf)
  if #wins == 0 then return end
  local avail_w, avail_h = math.huge, math.huge
  for _, win in ipairs(wins) do
    local info = vim.fn.getwininfo(win)[1]
    avail_w = math.min(avail_w, math.max(1, info.width - info.textoff) * cell.w)
    avail_h = math.min(avail_h, math.max(1, info.height) * cell.h)
  end
  local scale = math.min(1, avail_w / img.width, avail_h / img.height,
    MAX_CELLS * cell.w / img.width, MAX_CELLS * cell.h / img.height)
  local cols = math.max(1, math.ceil(img.width * scale / cell.w - 0.01))
  local rows = math.max(1, math.ceil(img.height * scale / cell.h - 0.01))
  local key = cols .. 'x' .. rows
  if img.layout == key then return end
  img.layout = key
  img.hl = ('VimOnlineImage_%d_%d_%d'):format(img.id, cols, rows)
  define_hl(img)
  local lines = {}
  for r = 0, rows - 1 do
    local row = {}
    for c = 0, cols - 1 do row[c + 1] = char(BASE + r * 256 + c) end
    lines[r + 1] = table.concat(row)
  end
  set_lines(buf, lines)
  api.nvim_buf_clear_namespace(buf, ns, 0, -1)
  for r = 0, rows - 1 do
    api.nvim_buf_set_extmark(buf, ns, r, 0, { end_row = r, end_col = #lines[r + 1], hl_group = img.hl })
  end
  -- A window scrolled while the picture was taller than it shows it from the top again.
  for _, win in ipairs(wins) do
    api.nvim_win_call(win, function() vim.fn.winrestview({ topline = 1, lnum = 1, col = 0, leftcol = 0 }) end)
  end
end

-- Options that would take columns or draw over the picture, for this buffer in this window only.
local WINDOW_OPTIONS = {
  number = false, relativenumber = false, signcolumn = 'no', foldcolumn = '0', statuscolumn = '',
  list = false, wrap = false, cursorline = false, cursorcolumn = false, colorcolumn = '', spell = false,
}
local function setup_window(win)
  for name, value in pairs(WINDOW_OPTIONS) do
    pcall(api.nvim_set_option_value, name, value, { scope = 'local', win = win })
  end
end

local function forget(buf)
  local img = images[buf]
  if not img then return end
  images[buf] = nil
  by_id[img.id] = nil
  notify('image_drop', img.id)
end

local function human_size(n)
  if n < 1024 then return n .. ' B' end
  if n < 1024 * 1024 then return ('%.1f KB'):format(n / 1024) end
  return ('%.1f MB'):format(n / 1024 / 1024)
end

local function describe(img)
  local name = vim.fn.fnamemodify(img.path, ':~:.')
  if img.status == 'ready' then
    return ('"%s" %dx%d, %s'):format(name, img.width, img.height, human_size(img.size))
  end
  return ('"%s" %s'):format(name, human_size(img.size))
end

-- One pattern: separate ones would each run the callback where file names ignore case.
local exts = {}
for ext in pairs(TYPES) do
  exts[#exts + 1] = ext
  exts[#exts + 1] = ext:upper()
end

api.nvim_create_autocmd('BufReadCmd', {
  group = group,
  pattern = '*.{' .. table.concat(exts, ',') .. '}',
  desc = 'Show image files as a picture (Vim Online)',
  callback = function(ev)
    local buf = ev.buf
    local path = ev.match
    if path:match('^%a[%w+.-]*://') then return end -- URLs (net.lua) and plugin schemes
    local f = io.open(path, 'rb')
    if not f then
      api.nvim_echo({ { ('"%s" [New]'):format(vim.fn.fnamemodify(path, ':~:.')) } }, false, {})
      return
    end
    local data = f:read('*a')
    f:close()
    forget(buf)
    next_id = next_id + 1
    local img = { id = next_id, path = path, size = #data, status = 'loading' }
    images[buf] = img
    by_id[img.id] = buf

    local bo = vim.bo[buf]
    bo.swapfile = false
    bo.undolevels = -1
    set_lines(buf, { '' })
    api.nvim_clear_autocmds({ group = group, buffer = buf })
    api.nvim_create_autocmd({ 'BufWriteCmd', 'FileWriteCmd', 'FileAppendCmd' }, {
      group = group,
      buffer = buf,
      desc = "Image buffers can't be written",
      callback = function()
        vim.notify("Vim Online: this buffer shows an image; it can't be written", vim.log.levels.ERROR)
      end,
    })
    for _, win in ipairs(vim.fn.win_findbuf(buf)) do setup_window(win) end

    if #data > MAX_BYTES then
      img.status = 'failed'
      set_lines(buf, { ("Image too large to show (%s)"):format(human_size(#data)) })
      return
    end
    local ext = (path:match('%.(%w+)$') or ''):lower()
    notify('image', img.id, vim.base64.encode(data), TYPES[ext] or '')
    api.nvim_echo({ { describe(img) } }, false, {})
  end,
})

api.nvim_create_autocmd('BufWinEnter', {
  group = group,
  callback = function(ev)
    if not images[ev.buf] then return end
    setup_window(api.nvim_get_current_win())
    layout(ev.buf)
  end,
})

-- Another tab page, or a window that stops showing the picture, may leave more room for it.
api.nvim_create_autocmd('TabEnter', {
  group = group,
  callback = function()
    for _, win in ipairs(api.nvim_tabpage_list_wins(0)) do
      local buf = api.nvim_win_get_buf(win)
      if images[buf] then layout(buf) end
    end
  end,
})
api.nvim_create_autocmd('BufWinLeave', {
  group = group,
  callback = function(ev)
    if images[ev.buf] then vim.schedule(function() layout(ev.buf) end) end
  end,
})

api.nvim_create_autocmd('WinResized', {
  group = group,
  callback = function()
    local seen = {}
    for _, win in ipairs(vim.v.event.windows or {}) do
      if api.nvim_win_is_valid(win) then
        local buf = api.nvim_win_get_buf(win)
        if images[buf] and not seen[buf] then
          seen[buf] = true
          layout(buf)
        end
      end
    end
  end,
})

-- :colorscheme clears every highlight group, ours too.
api.nvim_create_autocmd('ColorScheme', {
  group = group,
  callback = function()
    for _, img in pairs(images) do define_hl(img) end
  end,
})

api.nvim_create_autocmd({ 'BufUnload', 'BufWipeout' }, {
  group = group,
  callback = function(ev) forget(ev.buf) end,
})

_G.VimOnline = _G.VimOnline or {}
VimOnline.image = {
  -- The page decoded image `id`: its size in px, and the cell size in CSS px.
  loaded = function(id, width, height, cell_w, cell_h)
    local buf = by_id[id]
    local img = buf and images[buf]
    if not img then return end
    cell.w, cell.h = cell_w, cell_h
    img.status, img.width, img.height = 'ready', width, height
    layout(buf)
    if api.nvim_get_current_buf() == buf then api.nvim_echo({ { describe(img) } }, false, {}) end
  end,
  failed = function(id, err)
    local buf = by_id[id]
    local img = buf and images[buf]
    if not img then return end
    img.status = 'failed'
    set_lines(buf, { "Can't show this image: " .. tostring(err) })
  end,
  -- The font (so the cell size) changed: fit every picture again.
  cell_size = function(cell_w, cell_h)
    if cell_w == cell.w and cell_h == cell.h then return end
    cell.w, cell.h = cell_w, cell_h
    for buf, img in pairs(images) do
      img.layout = nil
      layout(buf)
    end
  end,
}
