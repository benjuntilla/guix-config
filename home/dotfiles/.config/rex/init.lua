-- rex-addons: https://github.com/benjuntilla/rex-addons
-- Clone it to ~/src/rex-addons, or set REX_ADDONS to where it lives.
do
  local root = os.getenv("REX_ADDONS") or ((os.getenv("HOME") or "") .. "/src/rex-addons")
  local f = io.open(root .. "/init.lua", "r")
  if f then
    f:close()
    REX_ADDONS = root
    dofile(root .. "/init.lua")
  end
end

-- Pick a project in ~/src and cd into it. Ctrl+O is bound in config.fish
-- (__rex_cd_project), so only the fish prompt takes the key.
rex.action{
  name  = "cd_project",
  title = "Cd To Project…",
  args  = { dir = "string?", print = "boolean?" }, -- dir skips the picker
  run   = function(ctx, args)
    local dir = args.dir
    if dir == nil then
      local src = os.getenv("HOME") .. "/src"
      local r = rex.exec({ "find", src, "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-not", "-name", ".*" })
      local items = {}
      for path in ((r and r.stdout) or ""):gmatch("[^\n]+") do
        items[#items + 1] = { id = path, title = path:sub(#src + 2), icon = "folder" }
      end
      table.sort(items, function(a, b) return a.title:lower() < b.title:lower() end)
      dir = rex.ui.pick{ title = "cd ~/src", placeholder = "Filter projects", items = items }
      if dir == nil then return end
    end
    -- fish's ctrl+o binding runs `rex do cd_project print=true` and cds itself
    if args.print then return dir end
    -- from the palette: type the cd (leading space keeps it out of fish history)
    rex.block.call("com.superlogical.terminal", "write", {
      block_id = ctx.block_id,
      data     = " cd '" .. dir:gsub("'", "'\\''") .. "'\r",
    })
  end,
}


-- Resume programs that don't report themselves.
-- https://www.superlogical.com/rex/docs/customize/resume-rules#detecting-programs

-- ssh: any host; -A and -p <port> come back.
rex.set("resume.trust.ssh", {
  command = { "ssh", rex.match.any },
  flags   = { ["-A"] = "keep", ["-p"] = { "keep", values = 1 } },
  detect  = true,
})

-- Dev servers: npm rewrites its command line to "npm run dev".
rex.set("resume.trust.dev", {
  command = { "npm run dev" },
  run     = { "npm", "run", "dev" },
  dir     = "~/src",
  detect  = true,
})

-- Xcode's python3 runs as "Python".
rex.set("resume.trust.django", {
  command = { "Python", "manage.py", "runserver" },
  run     = { "python3", "manage.py", "runserver" },
  detect  = true,
})

-- Plain foreground tools.
rex.set("resume.trust.htop", {
  command = { "htop" },
  detect  = true,
})

rex.set("resume.trust.tail", {
  command = { "tail", rex.match.any },
  flags   = { ["-f"] = "keep", ["-F"] = "keep", ["-n"] = { "keep", values = 1 } },
  detect  = true,
})

rex.set("resume.trust.nvim", {
  command = { "nvim", rex.match.under("~/src") },
  detect  = true,
})
