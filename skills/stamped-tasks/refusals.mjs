import { readlinkSync } from 'node:fs';

// Reads strace's text for two kinds of run.
//
// An enforced run runs the task under a Landlock ruleset and under strace with
// REFUSAL_STRACE. The kernel refuses any read of a repo file the task's globs do not
// declare, but it does not say what it refused, and a task can carry on after a refusal.
// readRefusals lists the calls that failed with EACCES, EPERM or EXDEV. It needs no model
// of links or folders beyond resolving each path once the run is over, because the kernel
// already decided.
//
// "stamp discover" runs the task with nothing enforced, under strace with DISCOVER_STRACE.
// readDiscovery lists the repo files it opened or ran, as advice for writing its globs.
//
// -xx prints every string, and every path -y adds, as \xNN bytes, so a name that is not
// UTF-8 comes back as its bytes. This module runs nothing.

/** strace's flags for an enforced run: failed file calls only, and no io_uring. */
export const REFUSAL_STRACE = ['-f', '-Z', '-qq', '-y', '-xx', '--seccomp-bpf',
  '-e', 'trace=%file,io_uring_setup', '-e', 'inject=io_uring_setup:error=ENOSYS'];

/** strace's flags for "stamp discover": the opens, execs and readlinks that worked, and no io_uring. */
export const DISCOVER_STRACE = ['-f', '-qq', '-y', '-xx',
  '-e', 'trace=open,openat,openat2,execve,execveat,readlink,readlinkat,io_uring_setup',
  '-e', 'inject=io_uring_setup:error=ENOSYS', '-e', 'status=successful'];

// Which arguments of a call are paths, by position. A call not listed here takes every
// quoted string as a path. readlink's second string is the link's text, not a path, and
// the xattr calls' second is an attribute's name. A symlink's target is not a path the call
// touches: Landlock checks only the folder the link is made in.
const PATH_ARGS = {
  open: [0], creat: [0], openat: [1], openat2: [1],
  execve: [0], execveat: [1], readlink: [0], readlinkat: [1],
  access: [0], faccessat: [1], faccessat2: [1],
  stat: [0], lstat: [0], stat64: [0], lstat64: [0], newfstatat: [1], fstatat64: [1], statx: [1],
  chdir: [0], chroot: [0], truncate: [0], truncate64: [0],
  mkdir: [0], mkdirat: [1], mknod: [0], mknodat: [1], unlink: [0], unlinkat: [1], rmdir: [0],
  rename: [0, 1], renameat: [1, 3], renameat2: [1, 3], link: [0, 1], linkat: [1, 3],
  symlink: [1], symlinkat: [2],
  chmod: [0], fchmodat: [1], fchmodat2: [1], chown: [0], lchown: [0], fchownat: [1],
  utime: [0], utimes: [0], utimensat: [1], futimesat: [1],
  setxattr: [0], lsetxattr: [0], getxattr: [0], lgetxattr: [0], listxattr: [0], llistxattr: [0],
  removexattr: [0], lremovexattr: [0], setxattrat: [1], getxattrat: [1], listxattrat: [1], removexattrat: [1],
  statfs: [0], statfs64: [0], mount: [0, 1], umount: [0], umount2: [0], pivot_root: [0, 1],
  name_to_handle_at: [1], inotify_add_watch: [1], fanotify_mark: [4],
  open_tree: [1], move_mount: [1, 3], mount_setattr: [1], swapon: [0], swapoff: [0], acct: [0], uselib: [0],
};

const OPENS = new Set(['open', 'openat', 'openat2', 'creat']);
// Calls that act on the last name of a path itself, and do not follow it where it is a link.
const ON_LINK = new Set(['readlink', 'readlinkat', 'unlink', 'unlinkat', 'rmdir', 'rename', 'renameat',
  'renameat2', 'link', 'linkat', 'symlink', 'symlinkat', 'mkdir', 'mkdirat', 'mknod', 'mknodat',
  'lstat', 'lstat64', 'lchown', 'lsetxattr', 'lgetxattr', 'llistxattr', 'lremovexattr']);
const EXECS = new Set(['execve', 'execveat']);
const REFUSED = /^-1 (EACCES|EPERM|EXDEV)\b/;
const SLASH = 0x2f;

/** Bytes from strace's -xx text: each \xNN is one byte, and any other character stands as itself. */
const decode = (text) => {
  const bytes = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === 'x' && /^[0-9a-fA-F]{2}$/.test(text.slice(i + 2, i + 4))) {
      bytes.push(parseInt(text.slice(i + 2, i + 4), 16));
      i += 3;
    } else {
      bytes.push(text.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
};

/** One line of strace's output as { call, args, result }, or null for any other line. */
const parseLine = (line) => {
  const m = line.match(/^(?:\[pid\s+\d+\]\s+|\d+\s+)?([a-z_0-9]+)\((.*)\)\s+=\s+(.*)$/);
  if (!m) return null;
  return { call: m[1], args: splitArgs(m[2]), result: m[3] };
};

/** The top-level arguments of a call. Strings and <...> paths hold \xNN text only, so no comma hides in them. */
const splitArgs = (text) => {
  const args = [];
  let depth = 0;
  let start = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if ('[{(<'.includes(c)) depth++;
    else if (']})>'.includes(c)) depth--;
    else if (c === ',' && depth === 0) {
      args.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (text.trim()) args.push(text.slice(start).trim());
  return args;
};

/** A quoted string's bytes, or null for an argument that is not one. */
const stringArg = (arg) => {
  const m = arg?.match(/^"([^"]*)"(?:\.\.\.)?$/);
  return m ? decode(m[1]) : null;
};

/** The folder a descriptor argument stands for (AT_FDCWD<dir> or 3<dir>), or null. */
const folderArg = (arg) => {
  const m = arg?.match(/^(?:AT_FDCWD|-?\d+)<(.*)>$/);
  const dir = m ? decode(m[1]) : null;
  // A descriptor that is no file, such as 3<anon_inode:inotify>, is no folder either.
  return dir && dir[0] === SLASH ? dir : null;
};

const join = (dir, name) => (dir.length && dir[dir.length - 1] === SLASH
  ? Buffer.concat([dir, name]) : Buffer.concat([dir, Buffer.from('/'), name]));

/**
 * The path arguments of a call, each as { path, placed }. A relative path joins the folder of
 * the descriptor argument just before it, and stays relative where none is printed.
 */
const pathsOf = ({ call, args }) => {
  const at = PATH_ARGS[call] ?? args.map((_, i) => i);
  const out = [];
  for (const i of at) {
    let path = stringArg(args[i]);
    if (path === null) continue;
    const dir = folderArg(args[i - 1]);
    // execveat(3<file>, "", ..., AT_EMPTY_PATH) runs the descriptor's own file.
    if (path.length === 0 && dir) path = dir;
    if (path[0] === SLASH) out.push({ path, placed: true });
    else if (dir) out.push({ path: join(dir, path), placed: true });
    else out.push({ path, placed: false });
  }
  return out;
};

/**
 * Resolves an absolute path as `realpath -m` does: from `/`, each component that is a link
 * as things stand now is followed, and `..` and missing components go by their names. With
 * `followLast` false the last name is kept as it is, for a call that acts on a link itself.
 */
const resolve = (path, followLast = true) => {
  let done = [];
  let todo = split(path);
  let last = null;
  if (!followLast) {
    while (todo.length && todo[todo.length - 1].length === 0) todo.pop();
    const name = todo[todo.length - 1];
    const dots = name && name.length <= 2 && name.every((b) => b === 0x2e);
    if (name && !dots) last = todo.pop();
  }
  let links = 0;
  while (todo.length) {
    const name = todo.shift();
    if (name.length === 0 || (name.length === 1 && name[0] === 0x2e)) continue;
    if (name.length === 2 && name[0] === 0x2e && name[1] === 0x2e) {
      done.pop();
      continue;
    }
    const here = Buffer.concat(done.flatMap((n) => [Buffer.from('/'), n]).concat([Buffer.from('/'), name]));
    let target = null;
    if (links < 40) {
      try { target = readlinkSync(here, { encoding: 'buffer' }); } catch { target = null; }
    }
    if (target === null) {
      done.push(name);
      continue;
    }
    links++;
    if (target[0] === SLASH) done = [];
    todo = split(target).concat(todo);
  }
  if (last) done.push(last);
  return Buffer.concat(done.length ? done.flatMap((n) => [Buffer.from('/'), n]) : [Buffer.from('/')]);
};

const split = (path) => {
  const parts = [];
  let start = 0;
  for (let i = 0; i <= path.length; i++) {
    if (i === path.length || path[i] === SLASH) {
      parts.push(path.subarray(start, i));
      start = i + 1;
    }
  }
  return parts;
};

/**
 * Where an absolute path falls: { rel } inside the repo, or { outside } with the path as
 * text. With `skipOwn`, a path under .git or .stamps gives { skip }. A name that is not
 * UTF-8 is kept under the text its bytes decode to, as stamp.mjs keeps it.
 */
const place = (path, root, skipOwn = false) => {
  const text = path.toString('utf8');
  if (text !== root && !text.startsWith(`${root}/`)) return { outside: text };
  const rel = text.slice(root.length + 1) || '.';
  const top = rel.split('/')[0];
  if (skipOwn && (top === '.git' || top === '.stamps')) return { skip: true };
  return { rel };
};

const sorted = (set) => [...set].sort();

/** An open's flags, or the AT_ flags of another call: every argument that is not a string. */
const flagsOf = ({ args }) => args.filter((a) => !a.startsWith('"')).join(',');

/** Whether a call acts on the last name of its path itself rather than what a link there reaches. */
const onLink = (parsed) => {
  if (ON_LINK.has(parsed.call)) return true;
  const flags = flagsOf(parsed);
  if (OPENS.has(parsed.call)) return /\bO_NOFOLLOW\b/.test(flags) || (/\bO_CREAT\b/.test(flags) && /\bO_EXCL\b/.test(flags));
  return /\bAT_SYMLINK_NOFOLLOW\b/.test(flags);
};

/**
 * What the kernel refused in an enforced run. `lines` is strace's text, a line at a time,
 * from REFUSAL_STRACE. `root` is the repo's real path. `canRead(rel)` says whether the
 * policy lets the task read a repo path. Gives { reads, writes, outside, outsideFolders,
 * unplaced }, each sorted and without repeats: repo-relative paths, including those under
 * .git and .stamps, absolute paths outside the repo, the ones of those a mkdir was refused,
 * and relative paths with no folder printed, each with its call as "x.txt (open)".
 */
export function readRefusals(lines, root, canRead) {
  const reads = new Set();
  const writes = new Set();
  const outside = new Set();
  const outsideFolders = new Set();
  const unplaced = new Set();
  for (const line of lines) {
    const parsed = parseLine(line);
    if (!parsed || !REFUSED.test(parsed.result)) continue;
    const exdev = parsed.result.startsWith('-1 EXDEV');
    for (const { path, placed } of pathsOf(parsed)) {
      if (!placed) {
        unplaced.add(`${path.toString('utf8')} (${parsed.call})`);
        continue;
      }
      const where = place(resolve(path, !onLink(parsed)), root);
      if (where.outside) {
        outside.add(where.outside);
        if (parsed.call === 'mkdir' || parsed.call === 'mkdirat') outsideFolders.add(where.outside);
        continue;
      }
      (!exdev && isRead(parsed, where.rel, canRead) ? reads : writes).add(where.rel);
    }
  }
  return { reads: sorted(reads), writes: sorted(writes), outside: sorted(outside), outsideFolders: sorted(outsideFolders), unplaced: sorted(unplaced) };
}

/**
 * Whether a refused call was a read: an exec, or an open that makes, empties or writes
 * nothing. O_RDWR counts as a read only where the policy refuses the read, since otherwise
 * Landlock refused its write half. Every other call is a write.
 */
const isRead = ({ call, args }, rel, canRead) => {
  if (EXECS.has(call)) return true;
  if (!OPENS.has(call) || call === 'creat') return false;
  const flags = flagsOf({ args });
  if (/\bO_(CREAT|TRUNC|TMPFILE)\b/.test(flags)) return false;
  if (/\bO_RDWR\b/.test(flags)) return !canRead(rel);
  return !/\bO_WRONLY\b/.test(flags);
};

/**
 * The repo files a task opened or ran in a run under DISCOVER_STRACE: sorted repo-relative
 * paths, outside .git and .stamps. An open names the file in the descriptor -y prints after
 * its result, the file the kernel opened, unless it opened for writing alone, or made or
 * emptied the file. An exec names its path argument, placed and resolved, and a readlink
 * the link it reads, as stamp.mjs counts it. Either is skipped where no folder was printed:
 * this is advice and may miss a case. The caller keeps only the paths that are files, or
 * links, once the run is over.
 */
export function readDiscovery(lines, root) {
  const files = new Set();
  const add = (path) => {
    const where = place(path, root, true);
    if (where.rel && where.rel !== '.') files.add(where.rel);
  };
  for (const line of lines) {
    const parsed = parseLine(line);
    if (!parsed || parsed.result.startsWith('-1')) continue;
    if (OPENS.has(parsed.call)) {
      const flags = flagsOf(parsed);
      const opened = parsed.result.match(/^\d+<(.*)>/);
      const made = /\bO_(TRUNC|TMPFILE)\b/.test(flags) || (/\bO_CREAT\b/.test(flags) && /\bO_EXCL\b/.test(flags));
      if (opened && !/\bO_WRONLY\b/.test(flags) && !made && parsed.call !== 'creat') add(decode(opened[1]));
    } else if (EXECS.has(parsed.call) || parsed.call === 'readlink' || parsed.call === 'readlinkat') {
      for (const { path, placed } of pathsOf(parsed)) if (placed) add(resolve(path, !onLink(parsed)));
    }
  }
  return sorted(files);
}

/** A list as stamp.mjs's listLines gives it: at most `max` items, then how many more. */
const list = (label, items, max = 15) => (items.length === 0 ? [] : [
  `    ${label} (${items.length}):`,
  ...items.slice(0, max).map((i) => `      ${i}`),
  ...(items.length > max ? [`      ... and ${items.length - max} more`] : []),
]);

/**
 * The lines an enforced run prints for what the kernel refused, for a run with a refused
 * read. Paths outside the repo are left out: the policy leaves everything there open, so
 * the kernel's ordinary rules refused them, not Landlock. A section with nothing in it is
 * left out.
 */
export function printRefusals(task, refusals) {
  const lines = [`REFUSED  ${task}: the task read files its globs do not declare, and the kernel refused them. No stamp written.`];
  if (refusals.reads.length) {
    lines.push(...list('refused reads', refusals.reads),
      `    Add each to "inputs", or to "covered" if a hashed input pins it. "stamp discover ${task}"`,
      '    lists every file the task reads, where this run may have stopped at the first.');
  }
  if (refusals.writes.length) {
    lines.push(...list('refused writes', refusals.writes),
      '    A refused write is not a failure. Name a folder the task must write in under "scratch".');
  }
  lines.push(...list('could not place', refusals.unplaced));
  return lines;
}

/**
 * The lines "stamp discover" prints. `files` are the files the task read, `isDeclared(rel)`
 * says whether any of the task's globs matches a path, and `declared` lists the files its
 * inputs hash.
 */
export function printDiscovery(task, files, isDeclared, declared) {
  const read = new Set(files);
  return [
    `DISCOVER ${task}: advice from one unenforced run, not a stamp.`,
    ...list('read but not declared', files.filter((f) => !isDeclared(f))),
    ...list('declared but never read', declared.filter((f) => !read.has(f))),
  ];
}
