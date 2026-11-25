" VimAnywhere: built-in stand-ins for vim-plug and Vundle.
"
" Both are Vimscript and run git through system()/jobstart(), which can't work in the browser and
" can't be intercepted from Vimscript. So VimAnywhere defines their functions itself, up front
" (autoload never looks for a function that already exists), and the page downloads the plugins
" from GitHub (src/plugins/). Vim insists that plug#begin() lives in autoload/plug.vim, so
" plugins.lua writes small wrappers there (outside ~, so they aren't saved) and sources them. The user's config stays as it is: Plug/Plugin lines, options,
" :PlugInstall, :PluginInstall and friends all work.
"
" Differences: plugins load at startup even if they ask to load lazily ('on'/'for'), except
" "'on': []" (load with plug#load()); 'do' hooks that are shell commands can't run.

let s:mgr = {}

function! s:new_manager(kind, home) abort
  let s:mgr[a:kind] = {'home': a:home, 'specs': {}, 'order': []}
endfunction

function! s:dirpath(path) abort
  return substitute(fnamemodify(expand(a:path), ':p'), '/*$', '/', '')
endfunction

" vim-plug / Vundle themselves: VimAnywhere is the plugin manager, so these aren't installed.
function! s:is_manager(repo) abort
  return a:repo =~? '\v(^|/)(vim-plug|vundle(\.vim)?)(\.git)?/?$'
endfunction

function! s:add(kind, repo, opts) abort
  let repo = substitute(a:repo, '^\s*\|\s*$', '', 'g')
  let m = s:mgr[a:kind]
  let name = get(a:opts, 'as', get(a:opts, 'name', fnamemodify(substitute(repo, '\.git$\|/\+$', '', ''), ':t')))
  let spec = extend({'name': name}, a:opts)
  if s:is_manager(repo)
    let spec.dir = ''
    let spec.local = 1
  elseif repo =~# '^file://'
    let spec.dir = s:dirpath(substitute(repo, '^file://', '', ''))
    let spec.local = 1
  elseif repo =~# '^[~/$.]' || (repo !~# '/' && isdirectory(expand(repo)))
    let spec.dir = s:dirpath(repo)
    let spec.local = 1
  else
    if repo =~# '^\a[a-z0-9+.-]*://\|^git@'
      let spec.uri = repo
    elseif repo =~# '/'
      let spec.uri = 'https://github.com/' . repo . '.git'
    else
      " Vundle: a bare name is a vim-scripts.org script, mirrored on GitHub.
      let spec.uri = 'https://github.com/vim-scripts/' . repo . '.git'
    endif
    let spec.dir = s:dirpath(has_key(a:opts, 'dir') ? a:opts.dir : m.home . '/' . name)
  endif
  if !has_key(m.specs, name)
    call add(m.order, name)
  endif
  let m.specs[name] = spec
  if a:kind ==# 'plug'
    let g:plugs[name] = spec
    if index(g:plugs_order, name) < 0
      call add(g:plugs_order, name)
    endif
  endif
endfunction

function! s:rtp(spec) abort
  return substitute(a:spec.dir . get(a:spec, 'rtp', ''), '/*$', '', '')
endfunction

" Local plugins (and vim-plug/Vundle themselves) are never downloaded, so they count as installed.
function! s:installed(spec) abort
  return get(a:spec, 'local', 0) || isdirectory(a:spec.dir)
endfunction

" Add plugins to 'runtimepath' after the first entry (the user's own config dir), like vim-plug.
function! s:activate(kind, names, source) abort
  let rtps = []
  let afters = []
  for name in a:names
    let spec = s:mgr[a:kind].specs[name]
    if empty(spec.dir) || !s:installed(spec) | continue | endif
    let dir = s:rtp(spec)
    if index(split(&runtimepath, ','), dir) >= 0 | continue | endif
    call add(rtps, dir)
    if isdirectory(dir . '/after') | call add(afters, dir . '/after') | endif
  endfor
  if empty(rtps) | return | endif
  let parts = split(&runtimepath, ',')
  let &runtimepath = join(parts[:0] + map(copy(rtps), 'escape(v:val, ",")') + parts[1:] + map(copy(afters), 'escape(v:val, ",")'), ',')
  if a:source
    for dir in rtps + afters
      for f in sort(glob(dir . '/plugin/**/*.vim', 1, 1) + glob(dir . '/plugin/**/*.lua', 1, 1))
        execute 'source' fnameescape(f)
      endfor
    endfor
  endif
endfunction

function! s:lazy_only(spec) abort
  return has_key(a:spec, 'on') && empty(a:spec.on) && !has_key(a:spec, 'for')
endfunction

function! s:finish(kind) abort
  let m = s:mgr[a:kind]
  call s:activate(a:kind, filter(copy(m.order), '!s:lazy_only(m.specs[v:val])'), 0)
  filetype plugin indent on
  if has('syntax') && !exists('g:syntax_on')
    syntax enable
  endif
  let missing = filter(copy(m.order), '!s:installed(m.specs[v:val])')
  if !empty(missing)
    call v:lua.VimAnywhere.plugins.missing(a:kind, missing)
  endif
endfunction

function! s:install(kind, force, update, args) abort
  if !has_key(s:mgr, a:kind)
    echohl ErrorMsg | echo 'No plugins are configured.' | echohl None
    return
  endif
  let m = s:mgr[a:kind]
  let sync = index(a:args, '--sync') >= 0
  let names = filter(copy(a:args), 'v:val !~# "^-"')
  let specs = []
  for name in empty(names) ? m.order : names
    if !has_key(m.specs, name)
      echohl WarningMsg | echo 'Unknown plugin: ' . name | echohl None
      continue
    endif
    let spec = m.specs[name]
    if get(spec, 'local', 0) | continue | endif
    let have = s:installed(spec)
    if have && !a:update | continue | endif
    if have && empty(names) && (get(spec, 'frozen', 0) || get(spec, 'pinned', 0)) | continue | endif
    call add(specs, {'name': name, 'url': spec.uri, 'dir': substitute(spec.dir, '/$', '', ''),
          \ 'branch': get(spec, 'branch', ''), 'tag': get(spec, 'tag', ''), 'commit': get(spec, 'commit', ''),
          \ 'update': have})
  endfor
  if empty(specs)
    echo a:update ? 'Nothing to update.' : 'All plugins are installed.'
    return
  endif
  let s:force = a:force
  echo printf('Downloading %d plugin%s…', len(specs), len(specs) == 1 ? '' : 's')
  call v:lua.VimAnywhere.plugins.install(a:kind, specs, sync)
endfunction

" Called from Lua when the page has finished installing.
function! VimAnywherePluginsDone(kind, results) abort
  let m = s:mgr[a:kind]
  let ok = []
  let failed = []
  for r in a:results
    if !r.ok
      call add(failed, r)
      continue
    endif
    call add(ok, r)
    let spec = m.specs[r.name]
    let status = r.from ==# '' ? 'installed' : r.from ==# r.to ? 'unchanged' : 'updated'
    if isdirectory(spec.dir . 'doc')
      silent! execute 'helptags' fnameescape(spec.dir . 'doc')
    endif
    if has_key(spec, 'do') && status !=# 'unchanged'
      call s:run_hook(spec, status)
    endif
  endfor
  call s:activate(a:kind, map(copy(ok), 'v:val.name'), 1)
  let changed = filter(copy(ok), 'v:val.from !=# v:val.to')
  let msg = [[printf('%d plugin%s installed or updated', len(changed), len(changed) == 1 ? '' : 's'), 'Normal']]
  if len(ok) > len(changed)
    call add(msg, [printf(', %d already up to date', len(ok) - len(changed)), 'Normal'])
  endif
  call add(msg, ['.', 'Normal'])
  for r in failed
    call add(msg, ["\n" . r.name . ': ' . r.message, 'ErrorMsg'])
  endfor
  call nvim_echo(msg, v:true, {})
endfunction

function! s:run_hook(spec, status) abort
  let hook = a:spec.do
  let dir = a:spec.dir
  try
    if type(hook) == v:t_func
      let cwd = getcwd()
      execute 'cd' fnameescape(dir)
      try
        call hook({'name': a:spec.name, 'status': a:status, 'force': get(s:, 'force', 0)})
      finally
        execute 'cd' fnameescape(cwd)
      endtry
    elseif type(hook) == v:t_string && hook =~# '^:'
      execute hook[1:]
    elseif type(hook) == v:t_string
      echohl WarningMsg
      echomsg printf("VimAnywhere: %s wants to run `%s` after installing, but programs can't run in the browser.", a:spec.name, hook)
      echohl None
    endif
  catch
    echohl ErrorMsg | echomsg a:spec.name . ': post-install hook failed: ' . v:exception | echohl None
  endtry
endfunction

function! s:clean(kind, force) abort
  if !has_key(s:mgr, a:kind) | return | endif
  let m = s:mgr[a:kind]
  let keep = map(values(m.specs), 'substitute(v:val.dir, "/$", "", "")')
  let extra = filter(glob(m.home . '/*', 1, 1), 'isdirectory(v:val) && index(keep, v:val) < 0')
  if empty(extra)
    echo 'Already clean.'
    return
  endif
  if !a:force && confirm("Delete these directories?\n" . join(extra, "\n"), "&Yes\n&No", 2) != 1
    return
  endif
  for d in extra
    call delete(d, 'rf')
  endfor
  echo printf('Removed %d director%s.', len(extra), len(extra) == 1 ? 'y' : 'ies')
endfunction

function! s:status(kind) abort
  if !has_key(s:mgr, a:kind) | return | endif
  let m = s:mgr[a:kind]
  for name in m.order
    let spec = m.specs[name]
    if get(spec, 'local', 0)
      echo printf('  %s: local', name)
    elseif s:installed(spec)
      let head = get(readfile(spec.dir . '.git/HEAD', '', 1), 0, '')
      echo printf('✓ %s (%s)', name, head =~# '^ref:' ? matchstr(head, 'refs/heads/\zs.*') : head[:6])
    else
      echohl WarningMsg | echo printf('✗ %s: not installed (run :%s)', name, a:kind ==# 'plug' ? 'PlugInstall' : 'PluginInstall') | echohl None
    endif
  endfor
endfunction

" Keeps configs that download plug.vim when it's missing (`!curl … plug.vim`) from doing it on
" every start: once the file exists they skip the download.
function! s:stub_plug_vim() abort
  let paths = [stdpath('data') . '/site/autoload/plug.vim']
  if isdirectory(expand('~/.vim'))
    call add(paths, expand('~/.vim/autoload/plug.vim'))
  endif
  for p in paths
    if !filereadable(p)
      call mkdir(fnamemodify(p, ':h'), 'p')
      call writefile(['" VimAnywhere has vim-plug built in. This file only stops configs from downloading it.'], p)
    endif
  endfor
endfunction

" vim-plug -----------------------------------------------------------------------------------

function! vimanywhere#plug#plug_begin(...) abort
  let home = a:0 && !empty(a:1) ? expand(a:1) : stdpath('data') . '/plugged'
  let g:plug_home = substitute(fnamemodify(home, ':p'), '/*$', '', '')
  let g:plugs = {}
  let g:plugs_order = []
  call s:new_manager('plug', g:plug_home)
  command! -nargs=+ -bar Plug call plug#(<args>)
  command! -nargs=* -bar -bang -complete=customlist,VimAnywherePlugNames PlugInstall call s:install('plug', <bang>0, 0, [<f-args>])
  command! -nargs=* -bar -bang -complete=customlist,VimAnywherePlugNames PlugUpdate call s:install('plug', <bang>0, 1, [<f-args>])
  command! -nargs=0 -bar -bang PlugClean call s:clean('plug', <bang>0)
  command! -nargs=0 -bar PlugStatus call s:status('plug')
  command! -nargs=0 -bar PlugUpgrade echo 'VimAnywhere has vim-plug built in: there is nothing to upgrade.'
  command! -nargs=0 -bar PlugDiff echo "VimAnywhere: there's no history to show (plugins are downloaded without it)."
  command! -nargs=? -bar PlugSnapshot echo "VimAnywhere: PlugSnapshot isn't supported."
  call s:stub_plug_vim()
  return 1
endfunction

function! VimAnywherePlugNames(...) abort
  return has_key(s:mgr, 'plug') ? filter(copy(s:mgr.plug.order), 'stridx(v:val, a:1) == 0') : []
endfunction

function! vimanywhere#plug#plug_add(repo, ...) abort
  if !has_key(s:mgr, 'plug')
    throw 'Call plug#begin() first'
  endif
  let opts = a:0 ? (type(a:1) == v:t_dict ? copy(a:1) : {'branch': a:1}) : {}
  call s:add('plug', a:repo, opts)
endfunction

function! vimanywhere#plug#plug_end() abort
  if !has_key(s:mgr, 'plug')
    throw 'Call plug#begin() first'
  endif
  delcommand Plug
  call s:finish('plug')
endfunction

function! vimanywhere#plug#plug_load(...) abort
  let names = filter(copy(a:000), 'has_key(s:mgr.plug.specs, v:val)')
  call s:activate('plug', names, 1)
  return len(names) == a:0
endfunction

" Vundle ---------------------------------------------------------------------------------------

function! vimanywhere#plug#vundle_begin(...) abort
  let home = a:0 && !empty(a:1) ? expand(a:1) : expand('~/.vim/bundle')
  let g:vundle#bundle_dir = substitute(fnamemodify(home, ':p'), '/*$', '', '')
  call s:new_manager('vundle', g:vundle#bundle_dir)
  for [cmd, update] in [['Install', 0], ['Update', 1]]
    for prefix in ['Plugin', 'Bundle', 'Vundle']
      execute printf('command! -nargs=* -bang %s%s call s:install("vundle", <bang>0, %s, [<f-args>])',
            \ prefix, cmd, update ? 1 : '<bang>0')
    endfor
  endfor
  for prefix in ['Plugin', 'Bundle', 'Vundle']
    execute printf('command! -nargs=0 -bang %sClean call s:clean("vundle", <bang>0)', prefix)
    execute printf('command! -nargs=0 -bang %sList call s:status("vundle")', prefix)
  endfor
  command! -nargs=+ Plugin call vundle#config#bundle(<args>)
  command! -nargs=+ Bundle call vundle#config#bundle(<args>)
  " Old configs call vundle#rc() and never vundle#end().
  autocmd VimEnter * ++once call vimanywhere#plug#vundle_end()
endfunction

function! vimanywhere#plug#vundle_rc(...) abort
  call call('vimanywhere#plug#vundle_begin', a:000)
endfunction

function! vimanywhere#plug#vundle_bundle(repo, ...) abort
  if !has_key(s:mgr, 'vundle')
    call vimanywhere#plug#vundle_begin()
  endif
  let opts = a:0 && type(a:1) == v:t_dict ? copy(a:1) : {}
  call s:add('vundle', a:repo, opts)
  " Like Vundle, each plugin is added to 'runtimepath' right away.
  call s:activate('vundle', [s:mgr.vundle.order[-1]], 0)
endfunction

function! vimanywhere#plug#vundle_end() abort
  if has_key(s:mgr, 'vundle') && !get(s:mgr.vundle, 'finished', 0)
    let s:mgr.vundle.finished = 1
    call s:finish('vundle')
  endif
endfunction
