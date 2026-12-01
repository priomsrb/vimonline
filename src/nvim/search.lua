-- VimAnywhere: `fd` and `rg`, in Lua, for pickers and search plugins (snacks.nvim's Find File and
-- Find Text, telescope, grug-far, …). There are no programs in the browser; plugins.lua runs these
-- instead. Both walk the tree the same way: hidden files and what .gitignore/.ignore files list are
-- skipped unless asked (simple patterns; `!` negations are ignored).
--
-- fd: --type f|l|d, -E/--exclude, -e/--extension, -H/--hidden, -I/--no-ignore, -L/--follow,
--     -d/--max-depth, -a/--absolute-path, -p/--full-path, -g/--glob, -F/--fixed-strings, -i/-s,
--     a pattern and search paths.
-- rg: search (patterns as regexes, translated to Vim's), --files, -g/--glob, -t/--type,
--     --hidden/--no-hidden, --no-ignore, -L, -i/-s/-S, -F, -w, -v, -e, --no-heading,
--     -H/--with-filename, --no-filename, -n/--line-number, -N, --column, -0/--null, --vimgrep,
--     -o, -r/--replace (with $0 / ${0}), -l, -c/--count, -m/--max-count, --max-columns(-preview),
--     --json (grug-far) and search paths.
--
-- Returns { fd = function(args, cwd), rg = function(args, cwd) }, each -> { code, stdout, stderr }.

local uv = vim.uv
local MAX_RESULTS = 200000
local MAX_DEPTH = 64
local MAX_FILE_BYTES = 8 * 1024 * 1024

--- A glob (gitignore / -E / -g style) as a function of a path or name.
local function glob_matcher(glob)
  local ok, pat = pcall(vim.glob.to_lpeg, glob)
  if not ok then return function() return false end end
  return function(s) return pat:match(s) ~= nil end
end

--- One ignore-file line: matches(rel, name, is_dir), relative to that file's directory.
local function ignore_rule(line)
  line = line:gsub('%s+$', '')
  if line == '' or line:sub(1, 1) == '#' or line:sub(1, 1) == '!' then return nil end
  line = line:gsub('^\\', '')
  local dir_only = line:sub(-1) == '/'
  line = line:gsub('/+$', '')
  local anchored = line:find('/', 1, true) ~= nil
  line = line:gsub('^/', '')
  local m = glob_matcher(line)
  local deep = anchored and glob_matcher(line .. '/**') -- "a/b" also matches under a/b
  return function(rel, name, is_dir)
    if dir_only and not is_dir then return false end
    if anchored then return m(rel) or (deep and deep(rel)) end
    return m(name)
  end
end

local function read_ignores(dir, files)
  local rules = {}
  for _, file in ipairs(files) do
    local f = io.open(dir .. '/' .. file, 'r')
    if f then
      for line in f:lines() do
        local rule = ignore_rule(line)
        if rule then rules[#rules + 1] = rule end
      end
      f:close()
    end
  end
  return rules
end

--- Walk `abs` (a directory), calling visit(path, rel, name, kind) for every entry not skipped.
--- visit returns false to stop the walk. o: hidden, no_ignore, follow, max_depth, ignore_files,
--- skip(rel, name, is_dir) -> boolean.
local function walk(abs, o, visit)
  local seen = {}
  local stopped = false
  local function go(dir, rel_dir, depth, rules)
    if stopped or depth > (o.max_depth or MAX_DEPTH) then return end
    local real = uv.fs_realpath(dir)
    if real then
      if seen[real] then return end
      seen[real] = true
    end
    if not o.no_ignore then
      local here = read_ignores(dir, o.ignore_files)
      if #here > 0 then
        local base, inherited = rel_dir, rules
        rules = {}
        for _, r in ipairs(inherited) do rules[#rules + 1] = r end
        for _, r in ipairs(here) do
          rules[#rules + 1] = function(rel, name, is_dir)
            return r(base == '' and rel or rel:sub(#base + 2), name, is_dir)
          end
        end
      end
    end
    local handle = uv.fs_scandir(dir)
    if not handle then return end
    local entries = {}
    while true do
      local name, kind = uv.fs_scandir_next(handle)
      if not name then break end
      entries[#entries + 1] = { name, kind }
    end
    table.sort(entries, function(a, b) return a[1] < b[1] end)
    for _, e in ipairs(entries) do
      if stopped then return end
      local name, kind = e[1], e[2]
      local path = dir .. '/' .. name
      local rel = rel_dir == '' and name or rel_dir .. '/' .. name
      if kind == 'link' and o.follow then
        local st = uv.fs_stat(path)
        kind = st and st.type or 'link'
      end
      local is_dir = kind == 'directory'
      local skip = not o.hidden and name:sub(1, 1) == '.'
      if not skip and o.skip then skip = o.skip(rel, name, is_dir) end
      if not skip then
        for _, r in ipairs(rules) do
          if r(rel, name, is_dir) then skip = true break end
        end
      end
      if not skip then
        if visit(path, rel, name, kind) == false then
          stopped = true
          return
        end
        if is_dir then go(path, rel, depth + 1, rules) end
      end
    end
  end
  go(abs, '', 1, {})
end

--- Search roots: each given path as { abs, shown prefix, is_file }.
local function roots(paths, cwd, implicit_prefix)
  local out = {}
  for _, p in ipairs(#paths > 0 and paths or { '.' }) do
    local abs = vim.fs.normalize(p:sub(1, 1) == '/' and p or (cwd .. '/' .. p))
    local st = uv.fs_stat(abs)
    if st then
      local prefix
      if #paths == 0 then
        prefix = implicit_prefix
      elseif st.type ~= 'directory' then
        prefix = p
      else
        prefix = (p == '.' or p == './') and './' or (p:gsub('/+$', '') .. '/')
      end
      out[#out + 1] = { abs = abs, prefix = prefix, file = st.type ~= 'directory' }
    end
  end
  return out
end

local function result(lines, code, err)
  return { code = code, stdout = #lines > 0 and (table.concat(lines, '\n') .. '\n') or '', stderr = err or '' }
end

---------------------------------------------------------------------------------------------------
-- fd

local function fd(args, cwd)
  cwd = cwd or uv.cwd()
  if vim.tbl_contains(args, '--version') or vim.tbl_contains(args, '-V') then
    return result({ 'fd 10.2.0 (VimAnywhere: in Lua)' }, 0)
  end
  local o = { types = {}, excludes = {}, extensions = {}, paths = {}, max_depth = MAX_DEPTH }
  local positional = {}
  local i = 1
  while i <= #args do
    local a = args[i]
    local long, inline = a:match('^(%-%-[%w-]+)=(.*)$')
    if long then a = long end
    local function v()
      if inline then return inline end
      i = i + 1
      return args[i]
    end
    if a == '--' then
      for j = i + 1, #args do positional[#positional + 1] = args[j] end
      break
    elseif a == '-t' or a == '--type' then o.types[v()] = true
    elseif a == '-E' or a == '--exclude' then o.excludes[#o.excludes + 1] = glob_matcher(v())
    elseif a == '-e' or a == '--extension' then o.extensions[(v():gsub('^%.', ''))] = true
    elseif a == '-d' or a == '--max-depth' then o.max_depth = tonumber(v()) or MAX_DEPTH
    elseif a == '--search-path' then o.paths[#o.paths + 1] = v()
    elseif a == '--color' or a == '-c' or a == '--base-directory' then v()
    elseif a == '-H' or a == '--hidden' then o.hidden = true
    elseif a == '-I' or a == '--no-ignore' or a == '-u' then o.no_ignore = true
    elseif a == '-uu' then o.no_ignore, o.hidden = true, true
    elseif a == '-L' or a == '--follow' then o.follow = true
    elseif a == '-a' or a == '--absolute-path' then o.absolute = true
    elseif a == '-p' or a == '--full-path' then o.full_path = true
    elseif a == '-g' or a == '--glob' then o.glob = true
    elseif a == '-F' or a == '--fixed-strings' then o.fixed = true
    elseif a == '-i' or a == '--ignore-case' then o.case = 'ignore'
    elseif a == '-s' or a == '--case-sensitive' then o.case = 'sensitive'
    elseif a:sub(1, 1) == '-' and #a > 1 then -- other flags (--strip-cwd-prefix, -0, …): no effect here
    else positional[#positional + 1] = a
    end
    i = i + 1
  end
  local pattern = positional[1]
  for j = 2, #positional do o.paths[#o.paths + 1] = positional[j] end

  local match = function() return true end
  if pattern and pattern ~= '' then
    if o.glob then
      match = glob_matcher(pattern)
    else
      -- Smart case: case-insensitive unless the pattern has an upper-case letter.
      local ignore = o.case == 'ignore' or (o.case == nil and not pattern:find('%u'))
      local needle = ignore and pattern:lower() or pattern
      local plain = function(s) return (ignore and s:lower() or s):find(needle, 1, true) ~= nil end
      local ok, re = pcall(vim.regex, (ignore and '\\c' or '\\C') .. '\\v' .. pattern)
      match = (o.fixed or not ok) and plain or function(s) return re:match_str(s) ~= nil end
    end
  end

  o.ignore_files = { '.gitignore', '.ignore', '.fdignore' }
  o.skip = function(rel, name)
    for _, ex in ipairs(o.excludes) do
      if ex(name) or ex(rel) then return true end
    end
    return false
  end
  local t = o.types
  local any_type = next(t) == nil
  local out = {}
  for _, root in ipairs(roots(o.paths, cwd, '')) do
    if not root.file then
      local prefix = root.prefix == './' and '' or root.prefix
      walk(root.abs, o, function(path, rel, name, kind)
        local typed = any_type or (kind == 'file' and (t.f or t.file))
          or (kind == 'directory' and (t.d or t.directory)) or (kind == 'link' and (t.l or t.symlink))
        local ext_ok = not next(o.extensions) or o.extensions[name:match('%.([^./]+)$') or '']
        if typed and ext_ok and match(o.full_path and path or name) then
          out[#out + 1] = o.absolute and path or (prefix .. rel)
          if #out >= MAX_RESULTS then return false end
        end
      end)
    end
  end
  return result(out, 0)
end

---------------------------------------------------------------------------------------------------
-- rg

--- File types rg knows, for -t/--type (the common ones).
local TYPES = {
  c = { '*.c', '*.h' }, cpp = { '*.cpp', '*.cc', '*.cxx', '*.hpp', '*.hh', '*.h' }, css = { '*.css', '*.scss' },
  go = { '*.go' }, html = { '*.html', '*.htm' }, java = { '*.java' }, js = { '*.js', '*.jsx', '*.mjs', '*.cjs' },
  json = { '*.json', '*.jsonc' }, lua = { '*.lua' }, markdown = { '*.md', '*.markdown', '*.mdx' },
  md = { '*.md', '*.markdown', '*.mdx' }, py = { '*.py', '*.pyi' }, python = { '*.py', '*.pyi' },
  rust = { '*.rs' }, sh = { '*.sh', '*.bash', '*.zsh' }, toml = { '*.toml' },
  ts = { '*.ts', '*.tsx', '*.mts', '*.cts' }, typescript = { '*.ts', '*.tsx', '*.mts', '*.cts' },
  vim = { '*.vim' }, yaml = { '*.yaml', '*.yml' }, txt = { '*.txt' },
}

--- A Rust regex (rg's syntax) as a Vim very magic one. Covers what search boxes get: classes,
--- groups, alternation, quantifiers (lazy ones too), \b, (?i) and (?:…).
local function vim_pattern(p, ignore)
  local out, i, n = {}, 1, #p
  local in_class = false
  while i <= n do
    local c = p:sub(i, i)
    if c == '\\' then
      local d = p:sub(i + 1, i + 1)
      if d == 'b' and not in_class then
        out[#out + 1] = '%(<|>)'
      elseif d == 'B' and not in_class then -- no "not a word boundary" in Vim: match anywhere
      else
        out[#out + 1] = '\\' .. d
      end
      i = i + 2
    elseif in_class then
      if c == ']' then in_class = false end
      out[#out + 1] = c == '\\' and '\\\\' or c
      i = i + 1
    elseif c == '[' then
      in_class = true
      out[#out + 1] = '['
      i = i + 1
      if p:sub(i, i) == '^' then out[#out + 1] = '^' i = i + 1 end
      if p:sub(i, i) == ']' then out[#out + 1] = ']' i = i + 1 end
    elseif (c == '*' or c == '+' or c == '?') and p:sub(i + 1, i + 1) == '?' then
      out[#out + 1] = ({ ['*'] = '{-}', ['+'] = '{-1,}', ['?'] = '{-0,1}' })[c]
      i = i + 2
    elseif c == '(' and p:sub(i + 1, i + 2) == '?:' then
      out[#out + 1] = '%('
      i = i + 3
    elseif c == '(' and p:sub(i + 1, i + 1) == '?' then
      local flags = p:match('^%(%?([%a]+)%)', i)
      if flags then
        if flags:find('i', 1, true) then ignore = true end
        i = i + #flags + 3
      else
        out[#out + 1] = '('
        i = i + 1
      end
    elseif c:match('[<>=@%%~&]') then
      out[#out + 1] = '\\' .. c -- special in very magic, literal in Rust
      i = i + 1
    else
      out[#out + 1] = c
      i = i + 1
    end
  end
  return (ignore and '\\c' or '\\C') .. '\\v' .. table.concat(out)
end

--- A function(line) -> list of { start (0-based), finish (exclusive), groups() } for every match;
--- groups() gives the capture groups ($1…$9) for replacements.
local function line_matcher(patterns, o)
  local finders = {}
  for _, p in ipairs(patterns) do
    local ignore = o.case == 'ignore' or (o.case == 'smart' and not p:find('%u'))
    if o.fixed then
      local needle = ignore and p:lower() or p
      finders[#finders + 1] = function(s, from)
        local hay = ignore and s:lower() or s
        local a, b = hay:find(needle, from + 1, true)
        if a then return a - 1, b end
      end
    else
      local src = vim_pattern(p, ignore)
      if o.word then src = src:gsub('^(\\[cC]\\v)', '%1<%%(') .. ')>' end
      local ok, re = pcall(vim.regex, src)
      if not ok then return nil, ('regex parse error: %s'):format(p) end
      finders[#finders + 1] = function(s, from)
        local a, b = re:match_str(s:sub(from + 1))
        if a then
          return from + a, from + b, function() return vim.fn.matchlist(s, src, from + a) end
        end
      end
    end
  end
  return function(line)
    local found = {}
    for _, find in ipairs(finders) do
      local from = 0
      while from <= #line do
        local a, b, groups = find(line, from)
        if not a then break end
        found[#found + 1] = { a, b, groups }
        from = b > a and b or a + 1
        if b == a and a >= #line then break end
      end
    end
    table.sort(found, function(x, y) return x[1] < y[1] end)
    return found
  end
end

--- A replacement with $0 / ${0}, $1…$9 / ${1}…${9} and $$ filled in for match m of line.
local function expand(rep, line, m)
  local groups
  local function group(n)
    if n == 0 then return line:sub(m[1] + 1, m[2]) end
    groups = groups or (m[3] and m[3]()) or {}
    return groups[n + 1] or ''
  end
  local out, i = {}, 1
  while i <= #rep do
    local c = rep:sub(i, i)
    if c ~= '$' then
      out[#out + 1] = c
      i = i + 1
    elseif rep:sub(i + 1, i + 1) == '$' then
      out[#out + 1] = '$'
      i = i + 2
    else
      local d, e = rep:match('^{(%d+)}()', i + 1)
      if not d then d, e = rep:match('^(%d)()', i + 1) end
      if d then
        out[#out + 1] = group(tonumber(d))
        i = e
      else
        out[#out + 1] = '$'
        i = i + 1
      end
    end
  end
  return table.concat(out)
end

--- line with every match replaced.
local function replaced(line, found, rep)
  local parts, last = {}, 0
  for _, m in ipairs(found) do
    parts[#parts + 1] = line:sub(last + 1, m[1])
    parts[#parts + 1] = expand(rep, line, m)
    last = m[2]
  end
  parts[#parts + 1] = line:sub(last + 1)
  return table.concat(parts)
end

local function json_str(s)
  return vim.json.encode(s)
end

local function rg(args, cwd)
  cwd = cwd or uv.cwd()
  if vim.tbl_contains(args, '--version') or vim.tbl_contains(args, '-V') then
    return result({ 'ripgrep 14.1.1 (VimAnywhere: in Lua)', '', 'features:-pcre2' }, 0)
  end
  local o = {
    case = 'sensitive', globs = {}, types = {}, paths = {}, line_number = nil, column = false,
    heading = false, filename = nil, null = false, max_columns = nil, max_columns_preview = false,
  }
  local patterns = {}
  local positional = {}
  local i = 1
  while i <= #args do
    local a = args[i]
    local long, inline = a:match('^(%-%-[%w-]+)=(.*)$')
    if long then a = long end
    local function v()
      if inline then return inline end
      i = i + 1
      return args[i]
    end
    if a == '--' then
      for j = i + 1, #args do positional[#positional + 1] = args[j] end
      break
    elseif a == '-e' or a == '--regexp' then patterns[#patterns + 1] = v()
    elseif a == '-g' or a == '--glob' or a == '--iglob' then o.globs[#o.globs + 1] = v()
    elseif a == '-t' or a == '--type' then
      local t = v()
      if not TYPES[t] then return result({}, 2, ('rg: unrecognized file type: %s\n'):format(t)) end
      o.types[#o.types + 1] = t
    elseif a == '-T' or a == '--type-not' then o.globs[#o.globs + 1] = '!' .. ((TYPES[v()] or {})[1] or '')
    elseif a == '--files' then o.files = true
    elseif a == '--hidden' or a == '-.' then o.hidden = true
    elseif a == '--no-hidden' then o.hidden = false
    elseif a == '--no-ignore' or a == '--no-ignore-vcs' or a == '-u' then o.no_ignore = true
    elseif a == '-uu' then o.no_ignore, o.hidden = true, true
    elseif a == '-L' or a == '--follow' then o.follow = true
    elseif a == '-i' or a == '--ignore-case' then o.case = 'ignore'
    elseif a == '-s' or a == '--case-sensitive' then o.case = 'sensitive'
    elseif a == '-S' or a == '--smart-case' then o.case = 'smart'
    elseif a == '-F' or a == '--fixed-strings' then o.fixed = true
    elseif a == '-w' or a == '--word-regexp' then o.word = true
    elseif a == '-v' or a == '--invert-match' then o.invert = true
    elseif a == '-n' or a == '--line-number' then o.line_number = true
    elseif a == '-N' or a == '--no-line-number' then o.line_number = false
    elseif a == '--column' then o.column = true
    elseif a == '--no-column' then o.column = false
    elseif a == '--heading' then o.heading = true
    elseif a == '--no-heading' then o.heading = false
    elseif a == '-H' or a == '--with-filename' then o.filename = true
    elseif a == '-I' or a == '--no-filename' then o.filename = false
    elseif a == '-0' or a == '--null' then o.null = true
    elseif a == '--vimgrep' then o.vimgrep = true
    elseif a == '-o' or a == '--only-matching' then o.only = true
    elseif a == '-r' or a == '--replace' then o.replace = v()
    elseif a == '-l' or a == '--files-with-matches' then o.list = true
    elseif a == '-c' or a == '--count' then o.count = true
    elseif a == '-m' or a == '--max-count' then o.max_count = tonumber(v())
    elseif a == '-M' or a == '--max-columns' then o.max_columns = tonumber(v())
    elseif a == '--max-columns-preview' then o.max_columns_preview = true
    elseif a == '--json' then o.json = true
    elseif a == '--passthru' or a == '--passthrough' then o.passthru = true
    elseif a == '-d' or a == '--max-depth' or a == '--max-depth' then o.max_depth = tonumber(v())
    elseif a == '--color' or a == '--colors' or a == '--path-separator' or a == '--sort' or a == '--sortr'
      or a == '-j' or a == '--threads' or a == '--max-filesize' or a == '-A' or a == '-B' or a == '-C'
      or a == '--after-context' or a == '--before-context' or a == '--context' or a == '--engine' then
      v() -- takes a value we don't need
    elseif a:sub(1, 1) == '-' and #a > 1 then -- other flags: no effect here
    else positional[#positional + 1] = a
    end
    i = i + 1
  end
  if not o.files and #patterns == 0 then
    if #positional == 0 then return result({}, 2, 'rg: no pattern given\n') end
    patterns[1] = table.remove(positional, 1)
  end
  o.paths = positional
  if o.vimgrep then
    o.line_number, o.column, o.heading = true, true, false
    o.filename = o.filename ~= false
  end
  if o.line_number == nil then o.line_number = o.column or false end

  -- Which files: -g globs (a leading ! excludes), -t types.
  local includes, excludes = {}, {}
  for _, g in ipairs(o.globs) do
    if g:sub(1, 1) == '!' then
      excludes[#excludes + 1] = glob_matcher((g:sub(2)))
    elseif g ~= '' then
      includes[#includes + 1] = glob_matcher(g)
    end
  end
  for _, t in ipairs(o.types) do
    for _, g in ipairs(TYPES[t]) do includes[#includes + 1] = glob_matcher(g) end
  end
  local function excluded(rel, name)
    for _, m in ipairs(excludes) do
      if m(name) or m(rel) then return true end
    end
    return false
  end
  local function included(rel, name)
    if #includes == 0 then return true end
    for _, m in ipairs(includes) do
      if m(name) or m(rel) then return true end
    end
    return false
  end

  local walk_opts = {
    hidden = o.hidden, no_ignore = o.no_ignore, follow = o.follow, max_depth = o.max_depth,
    ignore_files = { '.gitignore', '.ignore', '.rgignore' },
    skip = function(rel, name, is_dir)
      if excluded(rel, name) then return true end
      return false
    end,
  }
  --- Every file to search: { path, shown }.
  local files = {}
  local implicit = #o.paths == 0
  for _, root in ipairs(roots(o.paths, cwd, '')) do
    if root.file then
      files[#files + 1] = { root.abs, root.prefix }
    else
      local prefix = root.prefix
      walk(root.abs, walk_opts, function(path, rel, name, kind)
        if (kind == 'file' or kind == 'link') and included(rel, name) then
          files[#files + 1] = { path, prefix .. rel }
          if #files >= MAX_RESULTS then return false end
        end
      end)
    end
  end

  local out = {}
  if o.files then
    for _, f in ipairs(files) do out[#out + 1] = f[2] end
    return result(out, #out > 0 and 0 or 1)
  end

  local matcher, err = line_matcher(patterns, o)
  if not matcher then return result({}, 2, 'rg: ' .. err .. '\n') end
  local with_name = o.filename
  if with_name == nil then with_name = not (#files == 1 and not implicit and #o.paths == 1) end
  local sep = o.null and '\0' or ':'
  local any = false
  local unterminated = false -- the last file read doesn't end in a newline

  --- The text shown for a line: replacements, only the matches, long lines cut.
  local function shown_text(line, found)
    local text = o.replace and replaced(line, found, o.replace) or line
    if o.max_columns and o.max_columns > 0 and #text > o.max_columns then
      if not o.max_columns_preview then return ('[Omitted long line with %d matches]'):format(#found) end
      text = text:sub(1, o.max_columns) .. ' [... omitted end of long line]'
    end
    return text
  end

  for _, f in ipairs(files) do
    local h = io.open(f[1], 'rb')
    local data = h and h:read(MAX_FILE_BYTES)
    if h then h:close() end
    if data and not data:sub(1, 8000):find('\0', 1, true) then
      local shown = f[2]
      local count = 0
      local lnum = 0
      local began = false
      -- Lines keep their \r (as in rg): --passthru output must be the file, byte for byte.
      unterminated = data ~= '' and data:sub(-1) ~= '\n'
      for line in (unterminated and data .. '\n' or data):gmatch('([^\n]*)\n') do
        lnum = lnum + 1
        local found = matcher(line)
        local hit = (#found > 0) ~= (o.invert == true)
        if o.passthru and not hit then
          local prefix = with_name and (shown .. sep) or ''
          if o.line_number then prefix = prefix .. lnum .. '-' end
          out[#out + 1] = prefix .. line
        end
        if hit then
          count = count + 1
          any = true
          if o.list then break end
          if not o.count then
            if o.json then
              if not began then
                out[#out + 1] = ('{"type":"begin","data":{"path":{"text":%s}}}'):format(json_str(shown))
                began = true
              end
              local subs = {}
              for _, m in ipairs(found) do
                local rep = o.replace and (',"replacement":{"text":%s}'):format(json_str(expand(o.replace, line, m))) or ''
                subs[#subs + 1] = ('{"match":{"text":%s}%s,"start":%d,"end":%d}'):format(
                  json_str(line:sub(m[1] + 1, m[2])), rep, m[1], m[2])
              end
              out[#out + 1] = ('{"type":"match","data":{"path":{"text":%s},"lines":{"text":%s},"line_number":%d,"absolute_offset":0,"submatches":[%s]}}')
                :format(json_str(shown), json_str(line .. '\n'), lnum, table.concat(subs, ','))
            else
              local prefix = with_name and (shown .. sep) or ''
              if o.line_number then prefix = prefix .. lnum .. ':' end
              local each = (o.vimgrep or o.only) and not o.invert and found or { found[1] or { 0, 0 } }
              for _, m in ipairs(each) do
                local p = prefix
                if o.column then p = p .. (m[1] + 1) .. ':' end
                if o.only and not o.invert then
                  out[#out + 1] = p .. line:sub(m[1] + 1, m[2])
                else
                  out[#out + 1] = p .. shown_text(line, found)
                end
              end
            end
          end
          if o.max_count and count >= o.max_count then break end
        end
      end
      if count > 0 then
        if o.list then
          out[#out + 1] = shown
        elseif o.count then
          out[#out + 1] = (with_name and (shown .. sep) or '') .. count
        elseif o.json then
          out[#out + 1] = ('{"type":"end","data":{"path":{"text":%s},"stats":{"matches":%d}}}'):format(json_str(shown), count)
        end
      end
    end
    if #out >= MAX_RESULTS then break end
  end
  if o.json then out[#out + 1] = '{"type":"summary","data":{"stats":{}}}' end
  local res = result(out, any and 0 or 1)
  -- --passthru reproduces a file: keep a missing newline at its end missing.
  if o.passthru and unterminated then res.stdout = res.stdout:gsub('\n$', '') end
  return res
end

return { fd = fd, rg = rg }
