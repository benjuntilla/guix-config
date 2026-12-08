-- remote-leaf.lua: open a remote file in a native macOS Charter overlay
-- pinned pixel-perfectly over an empty virtual placeholder block in Rex.
--
--   rex do remote-leaf.lua host=ovh-gb path=/home/ben/src/ame-494/assignment-6-draft.md [anchor=<block>]
--   rex do remote-leaf.lua            (interactive picker via Ctrl+Cmd+L)

local SCRIPT_DIR = debug.getinfo(1, "S").source:gsub("^@", ""):gsub("/[^/]+$", "")
local OPEN = SCRIPT_DIR .. "/open.sh"
local BIN = os.getenv("REX_BIN_DIR")
local REX = BIN and (BIN .. "/rex") or "rex"

local function trim(s)
  return (tostring(s or ""):gsub("^%s+", ""):gsub("%s+$", ""))
end

local function basename(p)
  return (tostring(p):gsub("/+$", ""):match("([^/]+)$") or p)
end

local function list_hosts()
  local r = rex.exec({ REX, "hosts" })
  local items = {}
  if not r or not r.stdout then return items end
  for line in r.stdout:gmatch("[^\n]+") do
    local label, endpoint = line:match("^(%S+)%s+(%S+)")
    if label and label ~= "LABEL" then
      items[#items + 1] = { id = label, title = label, subtitle = endpoint, icon = "server" }
    end
  end
  return items
end

local function pick_remote_file(host)
  local cmd = [[
    sh -c '
      for d in "$HOME/src" "$HOME"; do
        [ -d "$d" ] && find "$d" -maxdepth 3 -type f \( -name "*.md" -o -name "*.org" -o -name "*.txt" -o -name "*.rst" \) 2>/dev/null
      done | awk "!seen[\$0]++" | head -n 200
    '
  ]]
  local r = rex.exec({ "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", host, cmd })
  local items = {}
  if r and r.stdout then
    for line in r.stdout:gmatch("[^\n]+") do
      local p = trim(line)
      if p ~= "" then
        items[#items + 1] = {
          id = p,
          title = basename(p),
          subtitle = p,
          icon = "doc",
        }
      end
    end
  end
  if #items == 0 then return nil end
  return rex.ui.pick{
    title = "Remote Overlay (" .. host .. ")",
    placeholder = "Pick a Markdown file on " .. host,
    items = items,
  }
end

local host = rex.args.host and trim(rex.args.host) or nil
local path = rex.args.path and trim(rex.args.path) or nil
local anchor = rex.args.anchor and trim(rex.args.anchor) or nil

if not host or host == "" then
  local hosts = list_hosts()
  if #hosts == 0 then return end
  host = rex.ui.pick{
    title = "Remote Overlay — choose host",
    placeholder = "Filter hosts",
    items = hosts,
  }
  if not host then return end
end

if not path or path == "" then
  path = pick_remote_file(host)
  if not path then return end
end

local cmd = { OPEN, host, path }
if anchor and anchor ~= "" then
  cmd[#cmd + 1] = anchor
end
rex.exec(cmd)
