-- VimAnywhere: `goto continue` for PUC Lua 5.1.
--
-- Lua 5.2 and LuaJIT have `goto`, and plugins use it almost only to skip to the end of a loop:
--
--   for _, x in ipairs(list) do            for _, x in ipairs(list) do local __va_brk1 = false repeat
--     if skip(x) then goto continue end      if skip(x) then do break end end
--     if done(x) then break end      →       if done(x) then do __va_brk1 = true break end end
--     use(x)                                 use(x)
--     ::continue::                           until true if __va_brk1 then break end
--   end                                    end
--
-- That's what this rewrites, on one line each so error messages keep their line numbers. A goto
-- from an inner loop to the outer loop's label sets a flag and breaks; after the inner loop,
-- `if flag then break end` finishes the jump. Labels anywhere else (or inner `repeat` loops in the
-- way) are left alone, and the code still doesn't load.
--
-- Returns function(source) -> rewritten source, or nil if there's nothing it can rewrite.

--- `[==[`-style long bracket at i: the index of its last character, or nil.
local function long_bracket(src, i)
  local eq = src:match('^%[(=*)%[', i)
  if not eq then return nil end
  local _, e = src:find(']' .. eq .. ']', i + #eq + 2, true)
  return e or #src
end

--- Names, strings, numbers and operators with their positions; comments and spaces skipped.
local function tokenize(src)
  local toks, i, n = {}, 1, #src
  while i <= n do
    local c = src:sub(i, i)
    if c:match('%s') then
      i = i + 1
    elseif src:sub(i, i + 1) == '--' then
      local e = src:sub(i + 2, i + 2) == '[' and long_bracket(src, i + 2)
      if e then
        i = e + 1
      else
        local nl = src:find('\n', i, true)
        i = (nl or n) + 1
      end
    elseif c == '"' or c == "'" then
      local j = i + 1
      while j <= n do
        local d = src:sub(j, j)
        if d == '\\' then
          j = j + 2
        elseif d == c or d == '\n' then
          break
        else
          j = j + 1
        end
      end
      toks[#toks + 1] = { t = 'str', s = i, e = j }
      i = j + 1
    elseif c == '[' and long_bracket(src, i) then
      local e = long_bracket(src, i)
      toks[#toks + 1] = { t = 'str', s = i, e = e }
      i = e + 1
    elseif c:match('[%a_]') then
      local s, e = src:find('^[%w_]+', i)
      toks[#toks + 1] = { t = 'name', v = src:sub(s, e), s = s, e = e }
      i = e + 1
    elseif c:match('%d') or (c == '.' and src:sub(i + 1, i + 1):match('%d')) then
      local _, e = src:find('^%.?%d[%w%.]*', i)
      while src:sub(e, e):match('[eEpP]') and src:sub(e + 1, e + 1):match('[%+%-]') do
        local _, e2 = src:find('^[%+%-][%w%.]*', e + 1)
        e = e2
      end
      toks[#toks + 1] = { t = 'num', s = i, e = e }
      i = e + 1
    elseif src:sub(i, i + 1) == '::' then
      toks[#toks + 1] = { t = 'op', v = '::', s = i, e = i + 1 }
      i = i + 2
    else
      toks[#toks + 1] = { t = 'op', v = c, s = i, e = i }
      i = i + 1
    end
  end
  return toks
end

return function(src)
  if not (src:find('goto', 1, true) and src:find('::', 1, true)) then return nil end
  local toks = tokenize(src)
  local stack = {} ---@type table[] open blocks: { k = 'func'|'if'|'do'|'header'|'loop', ... }
  local loops, labels, gotos, breaks = {}, {}, {}, {}

  --- The loops around the current position, innermost first, not crossing a function.
  local function enclosing_loops()
    local chain = {}
    for j = #stack, 1, -1 do
      local b = stack[j]
      if b.k == 'func' then break end
      if b.k == 'loop' then chain[#chain + 1] = b end
    end
    return chain
  end
  local function inner_loop() return enclosing_loops()[1] end

  for idx, tok in ipairs(toks) do
    local v = tok.t == 'name' and tok.v
    if v == 'function' then
      stack[#stack + 1] = { k = 'func' }
    elseif v == 'if' then
      stack[#stack + 1] = { k = 'if' }
    elseif v == 'for' or v == 'while' then
      stack[#stack + 1] = { k = 'header' }
    elseif v == 'do' then
      local top = stack[#stack]
      if top and top.k == 'header' then
        top.k, top.body = 'loop', tok.e + 1
        loops[#loops + 1] = top
      else
        stack[#stack + 1] = { k = 'do' }
      end
    elseif v == 'repeat' then
      local loop = { k = 'loop', body = tok.e + 1, rep = true }
      stack[#stack + 1] = loop
      loops[#loops + 1] = loop
    elseif v == 'end' or v == 'until' then
      local b = table.remove(stack)
      if not b then return nil end
      if b.k == 'loop' then b.close_idx, b.close_e = idx, tok.e end
    elseif v == 'break' then
      breaks[#breaks + 1] = { tok = tok, loop = inner_loop() }
    elseif v == 'goto' and toks[idx + 1] and toks[idx + 1].t == 'name' then
      gotos[#gotos + 1] = { s = tok.s, e = toks[idx + 1].e, label = toks[idx + 1].v, chain = enclosing_loops() }
    elseif tok.t == 'op' and tok.v == '::' then
      local name, close = toks[idx + 1], toks[idx + 2]
      if name and name.t == 'name' and close and close.t == 'op' and close.v == '::' then
        labels[#labels + 1] = { name = name.v, s = tok.s, e = close.e, block = stack[#stack], next_idx = idx + 3 }
      end
    end
  end
  if #stack > 0 then return nil end

  -- Each label must end its loop's body: `::name::` directly in the loop, right before end/until.
  for _, l in ipairs(labels) do
    local loop = l.block
    if not (loop and loop.k == 'loop' and loop.close_idx == l.next_idx) then return nil end
    loop.labels = loop.labels or {}
    loop.labels[l.name] = l
  end
  -- Each goto must jump to a label ending one of the loops around it. Loops in between (a `while`
  -- inside the `for` with the label) are left with a flag: the goto sets it and breaks, and right
  -- after each of those loops `if flag then break end` carries on outwards.
  local n = 0
  for _, l in ipairs(loops) do
    if l.labels then
      n = n + 1
      l.brk, l.cont = '__va_brk' .. n, '__va_cont' .. n
    end
  end
  local edits = {} ---@type { s: integer, e: integer, text: string }[] (e < s: insert before s)
  for _, g in ipairs(gotos) do
    local target
    for depth, loop in ipairs(g.chain) do
      if loop.labels and loop.labels[g.label] then
        target = depth
        break
      end
    end
    if not target then return nil end
    local loop = g.chain[target]
    if target == 1 then
      edits[#edits + 1] = { s = g.s, e = g.e, text = 'do break end' }
    else
      loop.uses_cont = true
      edits[#edits + 1] = { s = g.s, e = g.e, text = 'do ' .. loop.cont .. ' = true break end' }
      for d = 1, target - 1 do
        local mid = g.chain[d]
        -- After `until cond` there's an expression to skip; not worth it.
        if mid.rep then return nil end
        mid.exits = mid.exits or {}
        mid.exits[loop.cont] = true
      end
    end
  end
  for _, loop in ipairs(loops) do
    if loop.exits then
      local text = ''
      for flag in pairs(loop.exits) do text = text .. ' if ' .. flag .. ' then break end' end
      edits[#edits + 1] = { s = loop.close_e + 1, e = loop.close_e, text = text }
    end
  end

  for _, loop in ipairs(loops) do
    if loop.labels then
      local has_break = false
      for _, b in ipairs(breaks) do
        if b.loop == loop then
          has_break = true
          edits[#edits + 1] = { s = b.tok.s, e = b.tok.e, text = 'do ' .. loop.brk .. ' = true break end' }
        end
      end
      local pre = ' '
      if has_break then pre = pre .. 'local ' .. loop.brk .. ' = false ' end
      if loop.uses_cont then pre = pre .. 'local ' .. loop.cont .. ' = false ' end
      edits[#edits + 1] = { s = loop.body, e = loop.body - 1, text = pre .. 'repeat ' }
      for _, l in pairs(loop.labels) do
        edits[#edits + 1] = {
          s = l.s, e = l.e,
          text = ' until true ' .. (has_break and ('if ' .. loop.brk .. ' then break end ') or ''),
        }
      end
    end
  end
  if #edits == 0 then return nil end

  table.sort(edits, function(a, b) return a.s > b.s end)
  for _, ed in ipairs(edits) do
    src = src:sub(1, ed.s - 1) .. ed.text .. src:sub(ed.e + 1)
  end
  return src
end
