-- Add-ons (aquarium, grab, unread, remote-leaf Markdown overlay) live in
-- addons/ next to this file, so they ship with the dotfiles on every machine.
do
  local here = debug.getinfo(1, "S").source:gsub("^@", ""):match("^(.*)/[^/]*$") or "."
  local addons = here .. "/addons/init.lua"
  local f = io.open(addons, "r")
  if f then
    f:close()
    dofile(addons)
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

rex.set("resume.trust.btm", {
  command = { "btm" },
  detect  = true,
})

rex.set("resume.trust.tail", {
  command = { "tail", rex.match.any },
  flags   = { ["-f"] = "keep", ["-F"] = "keep", ["-n"] = { "keep", values = 1 } },
  detect  = true,
})

rex.set("resume.trust.nvim", {
  command = { "nvim", rex.match.under("~") },
  detect  = true,
})

rex.set("resume.trust.hx", {
  command = { "hx", rex.match.under("~") },
  detect  = true,
})
