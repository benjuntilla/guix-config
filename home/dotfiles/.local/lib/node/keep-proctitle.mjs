// Loaded into every Node program on this server (NODE_OPTIONS=--import).
// Node programs such as pi and Claude Code rename their process; on FreeBSD
// that turns `node /path/to/cli.js` into `node: pi`, which hides the script
// from Rex, so Rex won't trust their Program Resume reports and they don't come
// back after a restart. Keep the real command line instead.
const title = process.title;
Object.defineProperty(process, "title", { configurable: true, get: () => title, set() {} });
