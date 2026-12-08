-- Rex add-ons: palette actions and shortcuts for the scripts in this directory.
-- ~/.config/rex/init.lua loads it with dofile(<its own dir> .. "/addons/init.lua");
-- run `rex config reload` after editing.

-- Scripts live next to this file. dofile/Rex pass the path they loaded, so this
-- works through symlinks (macOS) and Guix Home's per-file store links alike.
local ROOT = debug.getinfo(1, "S").source:gsub("^@", ""):match("^(.*)/[^/]*$") or "."

-- Rex sets REX_BIN_DIR in every terminal it starts; elsewhere, use PATH.
local BIN = os.getenv("REX_BIN_DIR")
local REX = BIN and (BIN .. "/rex") or "rex"

-- The aquarium reads the Mac's battery and memory (pmset, vm_stat, ioreg).
local function is_macos()
  local f = io.open("/System/Library/CoreServices/SystemVersion.plist", "r")
  if f == nil then return false end
  f:close()
  return true
end

-- Actions run their script in the background and return at once. Creating or
-- closing panes from inside a key-bound action deadlocks the app: it waits
-- for the action while the server waits for the app (a ~50s freeze).
local function spawn(ctx, script, args)
  local cmd = '"$0" do ' .. (ctx.session_id and '-s "$1" ' or '') .. '"$2" ' .. args .. ' >/tmp/rex-addons.log 2>&1 &'
  rex.exec({ "sh", "-c", cmd, REX, ctx.session_id or "", ROOT .. "/" .. script, ctx.block_id or "" })
end

-- Aquarium: a floating fish tank. Bubbles = CPU, water = RAM, sand = disk,
-- time of day = battery. macOS only: it reads pmset, vm_stat and ioreg.
if is_macos() then
  rex.action{
    name        = "aquarium",
    title       = "Toggle Aquarium",
    description = "Float a fish tank that shows CPU, RAM, disk and battery",
    keywords    = "fish tank monitor battery cpu ram",
    run = function(ctx) spawn(ctx, "aquarium/aquarium.lua", "toggle=true") end,
  }
  rex.bind("ctrl+cmd+a", "aquarium")
end

-- Remote Leaf: split a silent placeholder block on a remote Rex host and
-- overlay a native macOS Charter Markdown window pixel-aligned on top of it.
if is_macos() then
  rex.action{
    name        = "remote_leaf",
    title       = "Open Remote File in Local Overlay…",
    description = "Float a native Charter Markdown overlay over a virtual Rex pane",
    keywords    = "remote leaf overlay preview markdown charter sync ovh lightsail",
    args        = { host = "string?", path = "string?", anchor = "string?" },
    run = function(ctx, args)
      local extra = ""
      if args and args.host then extra = extra .. ' host=' .. string.format("%q", args.host) end
      if args and args.path then extra = extra .. ' path=' .. string.format("%q", args.path) end
      if args and args.anchor then extra = extra .. ' anchor=' .. string.format("%q", args.anchor) end
      spawn(ctx, "remote-leaf/remote-leaf.lua", extra)
    end,
  }
  rex.bind("ctrl+cmd+l", "remote_leaf")
end

-- Grab: pick any URL, path, host:port, IP or git hash visible on any pane in
-- any session, and type it into the pane you're in (Option+Enter copies).
rex.action{
  name        = "grab",
  title       = "Grab From Any Screen…",
  description = "Pick a URL, path, port or hash from any pane and type it here",
  keywords    = "copy paste url link path file hash commit port ip pick insert",
  run = function(ctx) spawn(ctx, "grab/grab.lua", ctx.block_id and 'origin="$3"' or "") end,
}
rex.bind("ctrl+cmd+g", "grab")

-- Unread: tabs whose panes printed new lines since you last looked get a "● "
-- prefix (needs the watcher running: `rex do unread/unread.lua`). What's New
-- lists them with just the new lines; Enter jumps to the tab.
rex.action{
  name        = "whats_new",
  title       = "What's New…",
  description = "Tabs with output you haven't seen, and just the new lines",
  keywords    = "unread new output since activity changed",
  run = function(ctx) spawn(ctx, "unread/unread.lua", "show=true") end,
}
rex.bind("ctrl+cmd+u", "whats_new")
