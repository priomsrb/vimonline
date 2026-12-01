-- VimAnywhere: `fd`, in Lua, for file pickers (snacks.nvim's Find File, telescope's find_files, …).
-- There are no programs in the browser; plugins.lua runs this instead of the real fd. It covers
-- what pickers pass: --type f|l|d, -E/--exclude, -e/--extension, -H/--hidden, -I/--no-ignore,
-- -L/--follow, -d/--max-depth, -a/--absolute-path, -p/--full-path, -g/--glob, -F/--fixed-strings,
-- -i/-s (case), --color, --strip-cwd-prefix, a pattern and search paths. Like fd, it skips hidden
-- files and what .gitignore files list (simple patterns; `!` negations are ignored).
--
-- Returns function(args, cwd) -> { code, stdout, stderr }.

local uv = vim.uv
local MAX_RESULTS = 200000
local MAX_DEPTH = 64

--- A glob (gitignore / -E style) as a function of a relative path.
local function glob_matcher(glob)
  local ok, pat = pcall(vim.glob.to_lpeg, glob)
  if not ok then return function() return false end end
  return function(s) return pat:match(s) ~= nil end
end

--- One .gitignore line: matches(rel, name, is_dir), relative to the .gitignore's directory.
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

local function read_ignores(dir)
  local rules = {}
  for _, file in ipairs({ '.gitignore', '.ignore', '.fdignore' }) do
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

local function parse(args)
  local o = {
    types = {}, excludes = {}, extensions = {}, paths = {}, hidden = false, no_ignore = false,
    follow = false, absolute = false, full_path = false, glob = false, fixed = false, case = nil,
    max_depth = MAX_DEPTH, pattern = nil,
  }
  local i = 1
  local function value()
    i = i + 1
    return args[i]
  end
  local positional = {}
  while i <= #args do
    local a = args[i]
    local long, inline = a:match('^(%-%-[%w-]+)=(.*)$')
    if long then a = long end
    local function v() return inline or value() end
    if a == '--' then
      for j = i + 1, #args do positional[#positional + 1] = args[j] end
      break
    elseif a == '-t' or a == '--type' then o.types[v()] = true
    elseif a == '-E' or a == '--exclude' then o.excludes[#o.excludes + 1] = glob_matcher(v())
    elseif a == '-e' or a == '--extension' then o.extensions[(v():gsub('^%.', ''))] = true
    elseif a == '-d' or a == '--max-depth' then o.max_depth = tonumber(v()) or MAX_DEPTH
    elseif a == '--color' or a == '-c' or a == '--base-directory' or a == '--search-path' then
      local val = v()
      if a == '--search-path' then o.paths[#o.paths + 1] = val end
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
  o.pattern = positional[1]
  for j = 2, #positional do o.paths[#o.paths + 1] = positional[j] end
  return o
end

--- The pattern as a function of the text it's matched against (the name, or the path with -p).
local function pattern_matcher(o)
  local p = o.pattern
  if not p or p == '' then return function() return true end end
  if o.glob then return glob_matcher(p) end
  -- Smart case, as in fd: case-insensitive unless the pattern has an upper-case letter.
  local ignore = o.case == 'ignore' or (o.case == nil and not p:find('%u'))
  if o.fixed then
    local needle = ignore and p:lower() or p
    return function(s) return (ignore and s:lower() or s):find(needle, 1, true) ~= nil end
  end
  -- fd's patterns are regular expressions; Vim's very magic regexes read most of them the same.
  local ok, re = pcall(vim.regex, (ignore and '\\c' or '\\C') .. '\\v' .. p)
  if not ok then
    local needle = ignore and p:lower() or p
    return function(s) return (ignore and s:lower() or s):find(needle, 1, true) ~= nil end
  end
  return function(s) return re:match_str(s) ~= nil end
end

return function(args, cwd)
  local o = parse(args)
  cwd = cwd or uv.cwd()
  local match = pattern_matcher(o)
  local want_any = next(o.types) == nil
  local out, count = {}, 0
  local seen = {}

  local function wanted(kind, name)
    if not want_any then
      local t = o.types
      local ok = (kind == 'file' and (t.f or t.file)) or (kind == 'directory' and (t.d or t.directory))
        or (kind == 'link' and (t.l or t.symlink))
      if not ok then return false end
    end
    if next(o.extensions) and not o.extensions[name:match('%.([^./]+)$') or ''] then return false end
    return true
  end

  local function walk(root, prefix, dir, rel_dir, depth, rules)
    if depth > o.max_depth or count >= MAX_RESULTS then return end
    local real = uv.fs_realpath(dir)
    if real then
      if seen[real] then return end
      seen[real] = true
    end
    if not o.no_ignore then
      local here = read_ignores(dir)
      if #here > 0 then
        local base = rel_dir
        local inherited = rules
        rules = {}
        for _, r in ipairs(inherited) do rules[#rules + 1] = r end
        for _, r in ipairs(here) do
          rules[#rules + 1] = function(rel, name, is_dir)
            local sub = base == '' and rel or rel:sub(#base + 2)
            return r(sub, name, is_dir)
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
      local name, kind = e[1], e[2]
      local path = dir .. '/' .. name
      local rel = rel_dir == '' and name or rel_dir .. '/' .. name
      if kind == 'link' and o.follow then
        local st = uv.fs_stat(path)
        kind = st and st.type or 'link'
      end
      local is_dir = kind == 'directory'
      local skip = (not o.hidden and name:sub(1, 1) == '.')
      if not skip then
        for _, ex in ipairs(o.excludes) do
          if ex(name) or ex(rel) then skip = true break end
        end
      end
      if not skip then
        for _, r in ipairs(rules) do
          if r(rel, name, is_dir) then skip = true break end
        end
      end
      if not skip then
        if wanted(kind, name) and match(o.full_path and (dir .. '/' .. name) or name) then
          local shown = o.absolute and path or (prefix .. rel)
          out[#out + 1] = shown
          count = count + 1
          if count >= MAX_RESULTS then return end
        end
        if is_dir then walk(root, prefix, path, rel, depth + 1, rules) end
      end
    end
  end

  local roots = #o.paths > 0 and o.paths or { '.' }
  for _, p in ipairs(roots) do
    local abs = p:sub(1, 1) == '/' and p or (cwd .. '/' .. p)
    abs = vim.fs.normalize(abs)
    local st = uv.fs_stat(abs)
    if st and st.type == 'directory' then
      -- fd prints paths under the search path as given ('.' itself is left out).
      local prefix = (p == '.' or p == './') and '' or (p:gsub('/+$', '') .. '/')
      walk(abs, prefix, abs, '', 1, {})
    end
  end
  return { code = 0, stdout = #out > 0 and (table.concat(out, '\n') .. '\n') or '', stderr = '' }
end
