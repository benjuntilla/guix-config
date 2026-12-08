-- view-stream.lua: stay connected on one persistent Rex connection and stream
-- full `session.view` JSON lines on startup, on every `session_view_changed`,
-- and on demand with a correlated `_confirm_seq` integer read from `ping`.
local ping = rex.args.ping and tostring(rex.args.ping) or nil

local function emit(confirm_seq)
  local v = rex.session.view()
  if v then
    if confirm_seq ~= nil then
      v._confirm_seq = confirm_seq
    end
    io.write(rex.json.encode(v) .. "\n")
    io.flush()
  end
end

emit(nil)
rex.on("session_view_changed", function() emit(nil) end)

if ping and ping ~= "" then
  rex.every(0.01, function()
    local f = io.open(ping, "r")
    if f then
      local raw = f:read("*a")
      f:close()
      os.remove(ping)
      local seq = tonumber((raw or ""):match("%d+"))
      if seq then
        emit(seq)
      end
    end
  end)
end
