-- Vim Online: LuaJIT/Lua 5.2 code that PUC Lua 5.1 can't run as written: `goto continue`, and
-- iterators that yield (see rewrite_for below).
--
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
-- `if flag then break end` finishes the jump.
--
-- The other common use leaves nested loops at once, to a label right after a loop's `end`
-- (guess-indent.nvim: `goto prepare_result` from the inner of two loops):
--
--   for _, a in ipairs(x) do               for _, a in ipairs(x) do local __va_brk1 = false
--     for _, b in ipairs(a) do               for _, b in ipairs(a) do
--       if done(b) then goto out end   →       if done(b) then do __va_brk1 = true break end end
--     end                                    end if __va_brk1 then break end
--   end                                    end
--   ::out::
--
-- Labels anywhere else (or inner `repeat` loops in the way) are left alone, and the code still
-- doesn't load.
--
-- Returns { goto_continue = fn, yielding_for = fn }: each takes source, returns it rewritten or nil.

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

local function rewrite_goto(src)
  if not (src:find('goto', 1, true) and src:find('::', 1, true)) then return nil end
  local toks = tokenize(src)
  local stack = {} ---@type table[] open blocks: { k = 'func'|'if'|'do'|'header'|'loop', ... }
  local loops, labels, gotos, breaks = {}, {}, {}, {}
  local label_end = 0 -- index of the last label's closing `::` (not the start of another label)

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
    elseif tok.t == 'op' and tok.v == '::' and idx > label_end then
      local name, close = toks[idx + 1], toks[idx + 2]
      if name and name.t == 'name' and close and close.t == 'op' and close.v == '::' then
        label_end = idx + 2
        labels[#labels + 1] = {
          name = name.v, s = tok.s, e = close.e, block = stack[#stack], next_idx = idx + 3, prev_idx = idx - 1,
        }
      end
    end
  end
  if #stack > 0 then return nil end

  -- Each label must end its loop's body (`::name::` directly in the loop, right before end/until: a
  -- continue), or come right after a loop's `end` (a break out of that loop).
  local closed_by = {}
  for _, loop in ipairs(loops) do
    if loop.close_idx then closed_by[loop.close_idx] = loop end
  end
  local edits = {} ---@type { s: integer, e: integer, text: string }[] (e < s: insert before s)
  for _, l in ipairs(labels) do
    local loop = l.block
    if loop and loop.k == 'loop' and loop.close_idx == l.next_idx then
      loop.labels = loop.labels or {}
      loop.labels[l.name] = l
    else
      local after = closed_by[l.prev_idx]
      if not (after and not after.rep) then return nil end
      after.exit_labels = after.exit_labels or {}
      after.exit_labels[l.name] = l
      edits[#edits + 1] = { s = l.s, e = l.e, text = '' }
    end
  end
  -- Each goto must jump to a label ending one of the loops around it. Loops in between (a `while`
  -- inside the `for` with the label) are left with a flag: the goto sets it and breaks, and right
  -- after each of those loops `if flag then break end` carries on outwards.
  --
  -- A loop with a continue label is wrapped in `repeat … until true`, so a `break` inside it only
  -- leaves the wrapper: a break out of it sets its `brk` flag, checked right after `until true`.
  local n = 0
  for _, l in ipairs(loops) do
    if l.labels or l.exit_labels then
      n = n + 1
      l.brk, l.cont = '__va_brk' .. n, '__va_cont' .. n
    end
  end
  for _, g in ipairs(gotos) do
    local target, leave
    for depth, loop in ipairs(g.chain) do
      if loop.labels and loop.labels[g.label] then
        target = depth
        break
      elseif loop.exit_labels and loop.exit_labels[g.label] then
        target, leave = depth, true
        break
      end
    end
    if not target then return nil end
    local loop = g.chain[target]
    if target == 1 and not (leave and loop.labels) then
      edits[#edits + 1] = { s = g.s, e = g.e, text = 'do break end' }
    else
      local flag
      if leave then
        loop.needs_brk, flag = true, loop.brk
      else
        loop.uses_cont, flag = true, loop.cont
      end
      edits[#edits + 1] = { s = g.s, e = g.e, text = 'do ' .. flag .. ' = true break end' }
      for d = 1, target - 1 do
        local mid = g.chain[d]
        -- After `until cond` there's an expression to skip; not worth it.
        if mid.rep then return nil end
        mid.exits = mid.exits or {}
        mid.exits[flag] = true
      end
    end
  end

  for _, loop in ipairs(loops) do
    -- Flags of jumps passing through this loop: checked after it (and after its wrapper, if any).
    local checks = ''
    for flag in pairs(loop.exits or {}) do checks = checks .. 'if ' .. flag .. ' then break end ' end
    if checks ~= '' then
      edits[#edits + 1] = { s = loop.close_e + 1, e = loop.close_e, text = ' ' .. checks }
    end
    local has_break = loop.needs_brk == true
    if loop.labels then
      for _, b in ipairs(breaks) do
        if b.loop == loop then
          has_break = true
          edits[#edits + 1] = { s = b.tok.s, e = b.tok.e, text = 'do ' .. loop.brk .. ' = true break end' }
        end
      end
    end
    local pre = ' '
    if has_break then pre = pre .. 'local ' .. loop.brk .. ' = false ' end
    if loop.uses_cont then pre = pre .. 'local ' .. loop.cont .. ' = false ' end
    if loop.labels then
      edits[#edits + 1] = { s = loop.body, e = loop.body - 1, text = pre .. 'repeat ' }
      for _, l in pairs(loop.labels) do
        edits[#edits + 1] = {
          s = l.s, e = l.e,
          text = ' until true ' .. (has_break and ('if ' .. loop.brk .. ' then break end ') or '') .. checks,
        }
      end
    elseif pre ~= ' ' then
      edits[#edits + 1] = { s = loop.body, e = loop.body - 1, text = pre }
    end
  end
  if #edits == 0 then return nil end

  -- At the same position, replacements before insertions (an insertion goes in front of the text).
  table.sort(edits, function(a, b)
    if a.s ~= b.s then return a.s > b.s end
    return a.e > b.e
  end)
  for _, ed in ipairs(edits) do
    src = src:sub(1, ed.s - 1) .. ed.text .. src:sub(ed.e + 1)
  end
  return src
end

-- `for … in` loops whose iterator yields. Lua 5.1 calls a generic for's iterator in a way that
-- counts as a C call, so a coroutine can't yield inside it ("attempt to yield across metamethod/
-- C-call boundary"); LuaJIT and Lua 5.2 can. telescope reads a program's output that way
-- (`for line in stdout:iter() do`, the iterator waiting on a plenary.async channel). As a while
-- loop the iterator is an ordinary call, which may yield:
--
--   for k, v in EXPLIST do        do local __va_f1, __va_s1, __va_c1 = EXPLIST while true do
--     BODY                  →       local k, v = __va_f1(__va_s1, __va_c1) if k == nil then break end
--   end                             __va_c1 = k BODY end end
--
-- (all on the original lines). Returns the rewritten source, or nil if there's no such loop.
local function rewrite_for(src)
  local toks = tokenize(src)
  local stack = {}
  local edits = {}
  local n = 0
  for idx, tok in ipairs(toks) do
    local v = tok.t == 'name' and tok.v
    if v == 'function' then
      stack[#stack + 1] = { k = 'func' }
    elseif v == 'if' then
      stack[#stack + 1] = { k = 'if' }
    elseif v == 'while' then
      stack[#stack + 1] = { k = 'header' }
    elseif v == 'for' then
      local names, j = {}, idx + 1
      while toks[j] and toks[j].t == 'name' do
        names[#names + 1] = toks[j].v
        if toks[j + 1] and toks[j + 1].t == 'op' and toks[j + 1].v == ',' then
          j = j + 2
        else
          j = j + 1
          break
        end
      end
      local generic = #names > 0 and toks[j] and toks[j].t == 'name' and toks[j].v == 'in'
      stack[#stack + 1] = { k = 'header', generic = generic and { names = names, for_tok = tok, in_tok = toks[j] } or nil }
    elseif v == 'do' then
      local top = stack[#stack]
      if top and top.k == 'header' then
        top.k = 'loop'
        if top.generic then top.generic.do_tok = tok end
      else
        stack[#stack + 1] = { k = 'do' }
      end
    elseif v == 'repeat' then
      stack[#stack + 1] = { k = 'loop' }
    elseif v == 'end' or v == 'until' then
      local b = table.remove(stack)
      if not b then return nil end
      local g = b.generic
      if g and v == 'end' and g.do_tok then
        n = n + 1
        local f, s, c = '__va_f' .. n, '__va_s' .. n, '__va_c' .. n
        edits[#edits + 1] = { s = g.for_tok.s, e = g.in_tok.e, text = ('do local %s, %s, %s ='):format(f, s, c) }
        edits[#edits + 1] = {
          s = g.do_tok.s, e = g.do_tok.e,
          text = ('while true do local %s = %s(%s, %s) if %s == nil then break end %s = %s'):format(
            table.concat(g.names, ', '), f, s, c, g.names[1], c, g.names[1]),
        }
        edits[#edits + 1] = { s = tok.s, e = tok.e, text = 'end end' }
      end
    end
  end
  if #stack > 0 or #edits == 0 then return nil end
  table.sort(edits, function(a, b) return a.s > b.s end)
  for _, ed in ipairs(edits) do
    src = src:sub(1, ed.s - 1) .. ed.text .. src:sub(ed.e + 1)
  end
  return src
end

return { goto_continue = rewrite_goto, yielding_for = rewrite_for }
