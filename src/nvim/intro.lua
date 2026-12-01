-- VimAnywhere's start screen, in place of Neovim's :intro.
--
-- Drawn as virtual lines under the first line of the empty startup buffer, so the buffer itself
-- stays empty and unmodified: typing, opening a file or splitting the window clears it, like
-- Neovim's own intro. Shown automatically only in the user's own profile, without a config (a
-- config's dashboard or setup wins), when nothing was opened or restored. :VimAnywhereIntro shows it
-- again anywhere.
--
-- opts (from the page): auto (show at startup), mac, keyboard_lock, site (host + base path).

local opts = ... or {}
local api = vim.api

_G.VimAnywhere = _G.VimAnywhere or {}
local M = {}
VimAnywhere.intro = M

local ns = api.nvim_create_namespace('vimanywhere.intro')
local group = api.nvim_create_augroup('vimanywhere.intro', { clear = true })

local function version()
  local v = vim.version()
  return ('Neovim %d.%d%s'):format(v.major, v.minor, v.prerelease and ' (nightly)' or '')
end

--- The screen as rows of { text, highlight } chunks; `center` rows are centered on their own,
--- the others are aligned as one block.
local function content()
  local mod = opts.mac and 'Cmd' or 'Ctrl'
  local alt = opts.mac and 'Option' or 'Alt'
  local rows = {}
  local function center(text, hl) rows[#rows + 1] = { center = true, { text, hl } } end
  local function blank() rows[#rows + 1] = {} end
  local function heading(text) rows[#rows + 1] = { { text, 'Title' } } end
  local function item(key, desc, key_hl)
    rows[#rows + 1] = { { '  ' .. key, key_hl or 'Special' }, { '', pad = true }, { desc, 'Normal' } }
  end
  local function note(text) rows[#rows + 1] = { { '  ' .. text, 'Comment' } } end

  center('VimAnywhere', 'Title')
  center('Neovim in your browser', 'Comment')
  center(version(), 'Comment')
  blank()
  heading('Keys')
  item('F11', opts.keyboard_lock and 'fullscreen: every key reaches Neovim' or 'fullscreen')
  item(alt .. '+W / T / N', 'act as Ctrl+W / T / N (the browser keeps those)')
  item(mod .. '+C / X / V', 'copy, cut, paste with the system clipboard')
  item(mod .. ' + / - / 0', 'font size')
  blank()
  heading('Commands')
  item(':VimAnywhereOpen', 'open files from your computer', 'Identifier')
  item(':VimAnywhereOpenFolder', 'open a folder from your computer', 'Identifier')
  item(':VimAnywhereConfig', 'edit your config', 'Identifier')
  item(':VimAnywhereKeys', 'which keys the browser keeps', 'Identifier')
  item(':VimAnywhereInstall', 'install as an app: every key works', 'Identifier')
  item(':VimAnywhere<Tab>', 'all the commands', 'Identifier')
  blank()
  heading('Notes')
  note('Files in ~ are saved in this browser; files opened from disk are written back.')
  note('Drop files or folders here to open them, or your init.lua / .vimrc to use it.')
  if opts.site then note('Try someone\'s config: ' .. opts.site .. '<owner>/<repo>') end
  note('Windows, files and unsaved changes come back after a reload.')
  return rows
end

local function width_of(chunks)
  local w = 0
  for _, c in ipairs(chunks) do w = w + vim.fn.strdisplaywidth(c[1]) end
  return w
end

--- Split `text` into lines of at most `width` columns, at spaces.
local function wrap(text, width)
  local lines, line = {}, ''
  for word in text:gmatch('%S+') do
    if line ~= '' and vim.fn.strdisplaywidth(line .. ' ' .. word) > width then
      lines[#lines + 1] = line
      line = word
    else
      line = line == '' and word or line .. ' ' .. word
    end
  end
  lines[#lines + 1] = line
  return lines
end

--- Lay the content out for a window `width` x `height`: a list of virt_lines.
local function layout(width, height)
  local rows = content()
  -- The key column: as wide as the widest key.
  local keys = 0
  for _, r in ipairs(rows) do
    if r[2] and r[2].pad then keys = math.max(keys, vim.fn.strdisplaywidth(r[1][1])) end
  end
  local wide = 0
  for _, r in ipairs(rows) do
    if r[2] and r[2].pad then wide = math.max(wide, keys + 3 + vim.fn.strdisplaywidth(r[3][1])) end
  end
  -- Too narrow for two columns (a phone): descriptions go under their keys, notes wrap.
  local narrow = wide > width - 2
  local out = {}
  for _, r in ipairs(rows) do
    if r[2] and r[2].pad then
      if narrow then
        out[#out + 1] = { r[1] }
        for _, l in ipairs(wrap(r[3][1], width - 6)) do out[#out + 1] = { { '    ' .. l, 'Comment' } } end
      else
        r[2] = { string.rep(' ', keys - vim.fn.strdisplaywidth(r[1][1]) + 3), 'Normal' }
        out[#out + 1] = r
      end
    elseif narrow and r[1] and r[1][2] == 'Comment' and not r.center then
      for i, l in ipairs(wrap(vim.trim(r[1][1]), width - 4)) do
        out[#out + 1] = { { (i == 1 and '  ' or '    ') .. l, 'Comment' } }
      end
    else
      out[#out + 1] = r
    end
  end
  rows = out
  -- Drop sections from the end until it fits (the first buffer line takes a row).
  while #rows > height - 1 do
    local cut = #rows
    while cut > 1 and #rows[cut] ~= 0 do cut = cut - 1 end
    if cut <= 1 then break end
    for i = #rows, cut, -1 do rows[i] = nil end
  end
  local block = 0
  for _, r in ipairs(rows) do
    if not r.center then block = math.max(block, width_of(r)) end
  end
  local left = math.max(0, math.floor((width - block) / 2))
  local lines = {}
  for _ = 1, math.max(0, math.floor((height - #rows) / 2) - 1) do lines[#lines + 1] = { { '', 'Normal' } } end
  for _, r in ipairs(rows) do
    local pad = r.center and math.max(0, math.floor((width - width_of(r)) / 2)) or left
    local line = { { string.rep(' ', pad), 'Normal' } }
    for _, c in ipairs(r) do line[#line + 1] = { c[1], c[2] } end
    lines[#lines + 1] = line
  end
  return lines
end

local shown -- { buf, win } while the screen is up

local function is_empty(buf)
  return api.nvim_buf_get_name(buf) == '' and vim.bo[buf].buftype == '' and not vim.bo[buf].modified
    and api.nvim_buf_line_count(buf) == 1 and api.nvim_buf_get_lines(buf, 0, 1, false)[1] == ''
end

function M.hide()
  if not shown then return end
  if api.nvim_buf_is_valid(shown.buf) then api.nvim_buf_clear_namespace(shown.buf, ns, 0, -1) end
  shown = nil
  api.nvim_clear_autocmds({ group = group })
end

local function draw()
  if not shown then return end
  if not (api.nvim_win_is_valid(shown.win) and api.nvim_buf_is_valid(shown.buf)) then return M.hide() end
  api.nvim_buf_clear_namespace(shown.buf, ns, 0, -1)
  api.nvim_buf_set_extmark(shown.buf, ns, 0, 0, {
    virt_lines = layout(api.nvim_win_get_width(shown.win), api.nvim_win_get_height(shown.win)),
  })
end

--- Show the start screen in the current window (in a new empty buffer if this one isn't empty).
function M.show()
  M.hide()
  if not is_empty(api.nvim_get_current_buf()) then vim.cmd.enew() end
  shown = { buf = api.nvim_get_current_buf(), win = api.nvim_get_current_win() }
  draw()
  -- Gone as soon as the buffer is used or the window changes, like Neovim's intro.
  api.nvim_create_autocmd({ 'InsertEnter', 'TextChanged', 'BufLeave', 'WinNew', 'TabNew' }, {
    group = group,
    callback = M.hide,
  })
  api.nvim_create_autocmd({ 'VimResized', 'WinResized' }, { group = group, callback = draw })
end

api.nvim_create_user_command('VimAnywhereIntro', M.show, { desc = 'Show the VimAnywhere start screen' })

local function has_config()
  local dir = vim.fn.stdpath('config')
  return (vim.env.MYVIMRC or '') ~= '' or vim.fn.filereadable(dir .. '/init.lua') == 1
    or vim.fn.filereadable(dir .. '/init.vim') == 1
end

-- Before the UI attaches: the config isn't loaded yet, but its files are already in ~.
if opts.auto and not has_config() then
  vim.opt.shortmess:append('I')
  -- Registered after session.lua's, so it runs once the session is restored.
  api.nvim_create_autocmd('VimEnter', {
    once = true,
    callback = function()
      if vim.fn.argc() > 0 or has_config() or #api.nvim_list_wins() > 1 or vim.fn.tabpagenr('$') > 1 then return end
      if is_empty(api.nvim_get_current_buf()) then M.show() end
    end,
  })
end
