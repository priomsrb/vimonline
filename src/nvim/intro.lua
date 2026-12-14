-- Vim Online's start screen, in place of Neovim's :intro.
--
-- Drawn as virtual lines under the first line of the empty startup buffer, so the buffer itself
-- stays empty and unmodified: typing, opening a file or splitting the window clears it, like
-- Neovim's own intro. Shown automatically only in the user's own profile, without a config (a
-- config's dashboard or setup wins), when nothing was opened or restored. :VimOnlineIntro shows it
-- again anywhere.
--
-- opts (from the page): auto (show at startup), mac, keyboard_lock, disk_access (File System Access API),
-- installable (the browser can install the app and it isn't running as one), site (the site's URL, with base path).

local opts = ... or {}
local api = vim.api

_G.VimOnline = _G.VimOnline or {}
local M = {}
VimOnline.intro = M

local ns = api.nvim_create_namespace('vimonline.intro')
local group = api.nvim_create_augroup('vimonline.intro', { clear = true })

--- The screen as rows of { text, highlight } chunks; `center` rows are centered on their own,
--- the others are aligned as one block. `item` rows are a key and its description: layout() indents
--- them and lines the descriptions up.
local function content()
  local mod = opts.mac and 'Cmd' or 'Ctrl'
  local rows = {}
  local function center(text, hl) rows[#rows + 1] = { center = true, { text, hl } } end
  local function blank() rows[#rows + 1] = {} end
  local function heading(text) rows[#rows + 1] = { { text, 'Title' } } end
  local function item(key, desc, key_hl)
    rows[#rows + 1] = { item = true, { key, key_hl or 'Special' }, { desc, 'Normal' } }
  end
  -- An Ex command, run by clicking it.
  local function command(cmd, desc)
    rows[#rows + 1] = { item = true, { ':' .. cmd, 'VimOnlineIntroCommand', cmd = cmd }, { desc, 'Normal' } }
  end
  -- An item whose description is a clickable web link.
  local function link(key, text, url)
    rows[#rows + 1] = { item = true, { key, 'Comment' }, { text, 'Underlined', url = url } }
  end
  local function note(text) rows[#rows + 1] = { { '  ' .. text, 'Comment' } } end

  if opts.site then
    -- The title links to the about page (a new tab: the editor stays as it is).
    rows[#rows + 1] = { center = true, { 'Vim Online', 'VimOnlineIntroTitle', url = opts.site .. 'about' } }
  else
    center('Vim Online', 'Title')
  end
  -- Early days: say so on the first screen people see.
  rows[#rows + 1] = { center = true, { 'Neovim in your browser · ', 'Comment' }, { 'alpha', 'DiagnosticWarn' } }
  blank()
  rows[#rows + 1] = {
    center = true,
    { 'New to vim? ', 'Normal' },
    { 'Click here', 'Underlined', cmd = 'Tutor' },
    { ' for the tutorial', 'Normal' },
  }
  blank()
  heading('Getting started')
  note('Drop files or folders here to edit them.')
  -- Starts with a 'Normal' chunk so a narrow screen doesn't rewrap it as a note (losing the link).
  rows[#rows + 1] = {
    { '  ', 'Normal' },
    { 'You can ', 'Comment' },
    { 'import', 'Underlined', cmd = 'VimOnlineConfigImport' },
    { ' your existing config.', 'Comment' },
  }
  if opts.disk_access then
    note('Files in ~ stay in this browser; files from disk are saved back to disk.')
  else
    note('Files are saved in this browser, not on your disk.')
  end
  blank()
  heading('Keys')
  item('F11', opts.keyboard_lock and 'fullscreen: every key reaches Neovim' or 'fullscreen')
  item(mod .. '+C / X / V', 'copy, cut, paste with the system clipboard')
  blank()
  heading('Commands')
  -- Without the File System Access API, files and folders are copied into the browser.
  command('VimOnlineOpen', opts.disk_access and 'open files from your computer' or 'copy files into this browser')
  command('VimOnlineOpenFolder', opts.disk_access and 'open a folder from your computer' or 'copy a folder into this browser')
  if opts.installable then command('VimOnlineInstall', 'install as an app: every key works') end
  item(':VimOnline<Tab>', 'all the commands', 'Identifier')
  blank()
  heading('Help')
  command('help vimonline', 'how Vim Online works')
  link('Bugs and ideas', 'GitHub issues', 'https://github.com/priomsrb/vimonline/issues')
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

--- Lay the content out for a window `width` x `height`: a list of virt_lines, and where the links
--- are ({ row, first, last, url or cmd }: the virt_line, and its first and last screen columns, 0-based).
local function layout(width, height)
  local rows = content()
  -- The key column: as wide as the widest key.
  local keys = 0
  for _, r in ipairs(rows) do
    if r.item then keys = math.max(keys, vim.fn.strdisplaywidth(r[1][1])) end
  end
  local wide = 0
  for _, r in ipairs(rows) do
    if r.item then wide = math.max(wide, 2 + keys + 3 + vim.fn.strdisplaywidth(r[2][1])) end
  end
  -- Too narrow for two columns (a phone): descriptions go under their keys, notes wrap.
  local narrow = wide > width - 2
  local out = {}
  for _, r in ipairs(rows) do
    if r.item then
      if narrow then
        out[#out + 1] = { { '  ', 'Normal' }, r[1] }
        if r[2].url then
          out[#out + 1] = { { '    ', 'Normal' }, r[2] }
        else
          for _, l in ipairs(wrap(r[2][1], width - 6)) do out[#out + 1] = { { '    ' .. l, 'Comment' } } end
        end
      else
        local pad = string.rep(' ', keys - vim.fn.strdisplaywidth(r[1][1]) + 3)
        out[#out + 1] = { { '  ', 'Normal' }, r[1], { pad, 'Normal' }, r[2] }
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
  local lines, links = {}, {}
  for _ = 1, math.max(0, math.floor((height - #rows) / 2) - 1) do lines[#lines + 1] = { { '', 'Normal' } } end
  for _, r in ipairs(rows) do
    local pad = r.center and math.max(0, math.floor((width - width_of(r)) / 2)) or left
    local line = { { string.rep(' ', pad), 'Normal' } }
    local col = pad
    for _, c in ipairs(r) do
      line[#line + 1] = { c[1], c[2] }
      local w = vim.fn.strdisplaywidth(c[1])
      if c.url or c.cmd then
        links[#links + 1] = { row = #lines + 1, first = col, last = col + w - 1, url = c.url, cmd = c.cmd }
      end
      col = col + w
    end
    lines[#lines + 1] = line
  end
  return lines, links
end

local shown -- { buf, win, links } while the screen is up

local function is_empty(buf)
  return api.nvim_buf_get_name(buf) == '' and vim.bo[buf].buftype == '' and not vim.bo[buf].modified
    and api.nvim_buf_line_count(buf) == 1 and api.nvim_buf_get_lines(buf, 0, 1, false)[1] == ''
end

function M.hide()
  if not shown then return end
  if api.nvim_buf_is_valid(shown.buf) then
    api.nvim_buf_clear_namespace(shown.buf, ns, 0, -1)
    pcall(vim.keymap.del, 'n', '<LeftMouse>', { buffer = shown.buf })
  end
  shown = nil
  api.nvim_clear_autocmds({ group = group })
end

local function draw()
  if not shown then return end
  if not (api.nvim_win_is_valid(shown.win) and api.nvim_buf_is_valid(shown.buf)) then return M.hide() end
  api.nvim_buf_clear_namespace(shown.buf, ns, 0, -1)
  -- The colorscheme's Title, underlined like a link.
  local title = api.nvim_get_hl(0, { name = 'Title', link = false })
  title.underline = true
  api.nvim_set_hl(0, 'VimOnlineIntroTitle', title)
  -- Commands that run when clicked: Identifier, underlined.
  local command = api.nvim_get_hl(0, { name = 'Identifier', link = false })
  command.underline = true
  api.nvim_set_hl(0, 'VimOnlineIntroCommand', command)
  local lines, links = layout(api.nvim_win_get_width(shown.win), api.nvim_win_get_height(shown.win))
  shown.links = links
  api.nvim_buf_set_extmark(shown.buf, ns, 0, 0, { virt_lines = lines })
end

--- The link under the mouse, if the last click was on one: { url } opens a web page, { cmd } runs
--- an Ex command.
local function clicked_link()
  local pos = vim.fn.getmousepos()
  if not shown or pos.winid ~= shown.win or vim.fn.line('w0', shown.win) ~= 1 then return end
  -- The buffer's one line is window row 1, the virtual lines follow; virt_lines start after the
  -- number/sign columns, like the text.
  local info = vim.fn.getwininfo(shown.win)[1]
  local row, col = pos.winrow - 1, pos.wincol - 1 - (info and info.textoff or 0)
  for _, l in ipairs(shown.links or {}) do
    if l.row == row and col >= l.first and col <= l.last then return l end
  end
end

local function on_click()
  local link = clicked_link()
  if not link then
    -- Not on a link: an ordinary click.
    return api.nvim_feedkeys(vim.keycode('<LeftMouse>'), 'ni', false)
  end
  if link.cmd then return vim.cmd(link.cmd) end
  local _, err = vim.ui.open(link.url)
  if err then vim.notify(err, vim.log.levels.ERROR) end
end

--- Show the start screen in the current window (in a new empty buffer if this one isn't empty).
function M.show()
  M.hide()
  if not is_empty(api.nvim_get_current_buf()) then vim.cmd.enew() end
  shown = { buf = api.nvim_get_current_buf(), win = api.nvim_get_current_win() }
  draw()
  vim.keymap.set('n', '<LeftMouse>', on_click, { buffer = shown.buf, desc = 'Open a start screen link' })
  -- Gone as soon as the buffer is used or the window changes, like Neovim's intro.
  api.nvim_create_autocmd({ 'InsertEnter', 'TextChanged', 'BufLeave', 'WinNew', 'TabNew' }, {
    group = group,
    callback = M.hide,
  })
  api.nvim_create_autocmd({ 'VimResized', 'WinResized', 'ColorScheme' }, { group = group, callback = draw })
end

api.nvim_create_user_command('VimOnlineIntro', M.show, { desc = 'Show the Vim Online start screen' })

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
