-- VimAnywhere: Neovim-side setup, run once over RPC right after startup.
-- Talks back to the page with rpcnotify/rpcrequest on the UI's channel.
local chan = ...
vim.g.vimanywhere_channel = chan

local function notify(event, ...)
  vim.rpcnotify(chan, 'vimanywhere_' .. event, ...)
end

-- Clipboard: + and * registers <-> the browser Clipboard API.
local function copy(lines, regtype)
  notify('clipboard_copy', lines, regtype)
end
local function paste()
  return vim.rpcrequest(chan, 'vimanywhere_clipboard_paste')
end
vim.g.clipboard = {
  name = 'browser',
  copy = { ['+'] = copy, ['*'] = copy },
  paste = { ['+'] = paste, ['*'] = paste },
  cache_enabled = 0,
}

-- Report how many listed buffers have unsaved changes, so the page can warn before closing.
local group = vim.api.nvim_create_augroup('vimanywhere', { clear = true })
local last_modified = -1
local function report_modified()
  local n = 0
  for _, b in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(b) and vim.bo[b].buflisted and vim.bo[b].modified then
      n = n + 1
    end
  end
  if n ~= last_modified then
    last_modified = n
    notify('modified', n)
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

-- Key aliases for keys the browser reserves (Ctrl+W/T/N in a normal tab).
-- Users can override in their config: let g:vimanywhere_key_aliases = {'<A-w>': '<C-w>'}
-- or set it to {} to turn aliases off.
if vim.g.vimanywhere_key_aliases == nil then
  vim.g.vimanywhere_key_aliases = { ['<A-w>'] = '<C-w>', ['<A-t>'] = '<C-t>', ['<A-n>'] = '<C-n>' }
end
vim.cmd([[
  function! VimAnywhereAliasesChanged(dict, key, change) abort
    call rpcnotify(g:vimanywhere_channel, 'vimanywhere_key_aliases', get(g:, 'vimanywhere_key_aliases', {}))
  endfunction
  call dictwatcheradd(g:, 'vimanywhere_key_aliases', 'VimAnywhereAliasesChanged')
]])
notify('key_aliases', vim.g.vimanywhere_key_aliases)

-- Commands that act on the browser.
vim.api.nvim_create_user_command('VimAnywhereFullscreen', function()
  notify('command', 'fullscreen')
end, { desc = 'Toggle fullscreen (captures Ctrl+W/T/N in Chromium)' })
vim.api.nvim_create_user_command('VimAnywhereKeys', function()
  notify('command', 'keys')
end, { desc = 'Explain which keys the browser reserves right now' })
