# landlock.py [--max-abi=<n>] <policy.json> -- <argv...>
# landlock.py --abi
#
# Applies the Landlock ruleset a policy from landlock.mjs describes, then execs argv in the
# repo. Started as `python3 -I landlock.py ...`. Node has no FFI, so it cannot make these calls.
#
# Every file-system right the kernel's ABI has is handled, up to TRUNCATE. Outside the repo,
# every entry beside the path from / down to the repo's parent gets all of them, so only the
# repo and the folders on that path are restricted. In the repo, a task gets only what the
# policy's rules give. Each path is opened with O_PATH|O_NOFOLLOW, so a rule lands on a link
# itself; a link in the repo gets no rule, so its target has to be declared itself. A rule in the
# repo is opened one part at a time, each from the folder before it, so one whose folder became
# a link after the policy was built grants nothing. The folders from / to the repo are walked
# the same way, and where one of them became a link the helper refuses to start. A rule path
# starting with / is walked from /, so one with a link on the way grants nothing either.
#
# Where it refuses to start, the helper writes {"refused": "<reason>"} to the policy's
# `report` file, prints the reason to stderr after "stamp landlock: ", and exits 125.
import ctypes, errno, json, os, stat, struct, sys

CREATE, ADD, RESTRICT = 444, 445, 446  # the same syscall numbers on every architecture
RULE_PATH_BENEATH = 1
CREATE_RULESET_VERSION = 1
PR_SET_NO_NEW_PRIVS = 38
B = {n: 1 << i for i, n in enumerate(
    'EXECUTE WRITE_FILE READ_FILE READ_DIR REMOVE_DIR REMOVE_FILE MAKE_CHAR MAKE_DIR MAKE_REG '
    'MAKE_SOCK MAKE_FIFO MAKE_BLOCK MAKE_SYM REFER TRUNCATE'.split())}
FILE_ONLY = B['EXECUTE'] | B['WRITE_FILE'] | B['READ_FILE'] | B['TRUNCATE']

libc = ctypes.CDLL(None, use_errno=True)
libc.syscall.restype = ctypes.c_long
L = ctypes.c_long


def kernel_abi():
    if sys.platform != 'linux':
        return 0
    abi = libc.syscall(L(CREATE), None, L(0), L(CREATE_RULESET_VERSION))
    return abi if abi > 0 else 0


report = None


def refuse(reason):
    """Writes the reason to the report, where there is one yet, and exits 125."""
    if report is not None:
        try:
            with open(report, 'w') as f:
                json.dump({'refused': reason}, f)
        except OSError as e:
            print(f'stamp landlock: cannot write the report {report}: {e.strerror}', file=sys.stderr)
    print(f'stamp landlock: {reason}', file=sys.stderr)
    sys.exit(125)


def main(args):
    global report
    if args == ['--abi']:
        print(kernel_abi())
        return 0
    max_abi = None
    if args and args[0].startswith('--max-abi='):
        try:
            max_abi = int(args.pop(0)[len('--max-abi='):])
        except ValueError:
            refuse('--max-abi takes a number')
    if len(args) < 3 or args[1] != '--':
        refuse('usage: landlock.py [--max-abi=<n>] <policy.json> -- <argv...> | landlock.py --abi')
    try:
        with open(args[0]) as f:
            policy = json.load(f)
        report = policy['report']
        if isinstance(report, str) and not report.startswith('/'):
            report = os.path.join(os.getcwd(), report)  # the task starts in the repo, before a refusal can come
        root = policy['root']
        if not isinstance(root, str) or not root.startswith('/') or any(
                x in ('', '.', '..') for x in root[1:].split('/')):
            raise ValueError(f'the root {root!r} is not an absolute path below / with no empty, . or .. part')
        rules = [(r['path'], r['rights']) for r in policy['rules']]
        for p, rights in rules:
            if not isinstance(rights, list) or not all(isinstance(n, str) for n in rights):
                raise TypeError(f'the rights of {p!r} are not a list of names')
        for p, _ in rules:
            if not isinstance(p, str):
                raise TypeError(f'the rule path {p!r} is not a string')
            if '\0' in p or '..' in p.split('/'):
                raise ValueError(f'the rule path {p!r} has a NUL or a .. in it')
    except (OSError, ValueError, KeyError, TypeError) as e:
        refuse(f'cannot read the policy {args[0]}: {e}')
    argv = args[2:]
    try:
        apply(root, rules, max_abi)
    except (OSError, KeyError, ValueError) as e:
        refuse(f'cannot apply the policy: {e}')
    try:
        os.execvp(argv[0], argv)
    except OSError as e:
        print(f'stamp landlock: cannot run {argv[0]}: {e.strerror}', file=sys.stderr)
        return 127


def full(root, p):
    return p if p.startswith('/') else os.path.normpath(os.path.join(root, p))


def check_descriptors(root, rules):
    """Refuses where descriptor 0, or 1 or 2 open for reading, is a repo file no rule lets the task read.

    A descriptor opened before the ruleset keeps the rights it was opened with, so one of these
    would read the file unseen. One open for writing alone gives no read, and Landlock refuses a
    reopen through /proc/self/fd. The check comes before the ruleset is applied, so the report
    can still be written wherever it is.
    """
    readable = [full(root, p) for p, rights in rules
                if any(n in ('READ_FILE', 'ALL', 'ALL_FILE') for n in rights)]

    def may_read(path):
        return any(path == r or path.startswith(r.rstrip('/') + '/') for r in readable)

    for fd in (0, 1, 2):
        try:
            link = os.readlink(f'/proc/self/fd/{fd}')
            if not stat.S_ISREG(os.stat(f'/proc/self/fd/{fd}').st_mode):
                continue
        except OSError:
            continue
        if not link.startswith(root + '/'):
            continue
        rel = link[len(root) + 1:]
        if fd != 0:
            with open(f'/proc/self/fdinfo/{fd}') as f:
                flags = next(int(line.split()[1], 8) for line in f if line.startswith('flags:'))
            if flags & os.O_ACCMODE == os.O_WRONLY:
                continue
        if not may_read(link):
            refuse(f'descriptor {fd} reads the undeclared repo file {rel}; run the task with it elsewhere')


PATH_FLAGS = getattr(os, 'O_PATH', 0) | os.O_CLOEXEC | os.O_NOFOLLOW  # O_PATH is Linux's alone


def open_below(base, rel):
    """Opens `rel` under the folder descriptor `base` with O_PATH|O_NOFOLLOW, one part at a time.

    Each part is opened from the descriptor of the folder before it, so a folder swapped for a
    link is seen, not followed: that fails with ELOOP. A link as the last part is opened itself.
    """
    parts = [x for x in rel.split('/') if x]
    if '..' in parts:
        raise ValueError(f'{rel} has .. in it')
    fd = os.dup(base)
    try:
        for i, part in enumerate(parts):
            nfd = os.open(part, PATH_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = nfd
            if i < len(parts) - 1:
                mode = os.fstat(fd).st_mode
                if stat.S_ISLNK(mode):
                    raise OSError(errno.ELOOP, os.strerror(errno.ELOOP), rel)
                if not stat.S_ISDIR(mode):
                    raise NotADirectoryError(errno.ENOTDIR, os.strerror(errno.ENOTDIR), rel)
    except BaseException:
        os.close(fd)
        raise
    return fd


def apply(root, rules, max_abi):
    """Restricts this process to the rules, and closes every descriptor from 3 up."""
    abi = kernel_abi()
    if max_abi is not None:
        abi = min(abi, max_abi)
    if abi <= 0:
        refuse('this kernel has no Landlock')
    if abi < 2:
        refuse(f'Landlock ABI {abi} is below 2')
    handled = (1 << 13) - 1  # ABI 1: EXECUTE to MAKE_SYM
    handled |= B['REFER']
    if abi >= 3:
        handled |= B['TRUNCATE']

    def rights_of(names):
        r = 0
        for n in names:
            r |= handled if n == 'ALL' else FILE_ONLY if n == 'ALL_FILE' else B[n]
        return r & handled

    rs = libc.syscall(L(CREATE), ctypes.create_string_buffer(struct.pack('=Q', handled), 8), L(8), L(0))
    if rs < 0:
        refuse(f'landlock_create_ruleset failed: {os.strerror(ctypes.get_errno())}')

    def add(base, p, rights, in_repo):
        try:
            fd = open_below(base, p)
        except (FileNotFoundError, NotADirectoryError):
            return  # gone since the policy was built, or its folder is now a file: nothing to grant
        except OSError as e:
            if e.errno == errno.ELOOP:
                return  # a folder on its path is now a link, which would land the rule on its target
            raise
        try:
            st = os.fstat(fd)
            if in_repo and stat.S_ISLNK(st.st_mode):
                return
            if not stat.S_ISDIR(st.st_mode):
                rights &= FILE_ONLY
            if not rights:
                return
            attr = ctypes.create_string_buffer(struct.pack('=Qi', rights, fd), 12)
            if libc.syscall(L(ADD), L(rs), L(RULE_PATH_BENEATH), attr, L(0)) != 0:
                refuse(f'add_rule {p} failed: {os.strerror(ctypes.get_errno())}')
        finally:
            os.close(fd)

    # Everything outside the repo. Landlock only adds rights, so the folders on the path get
    # no rule, and a rule on each entry beside them opens the rest. Each folder is listed and
    # opened through the descriptor of the one before, so none is reached through a link.
    top = os.open('/', PATH_FLAGS | os.O_DIRECTORY)
    cur, here = top, '/'
    for part in root.strip('/').split('/'):
        listing = os.open('.', os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC, dir_fd=cur)
        try:
            names = os.listdir(listing)
        finally:
            os.close(listing)
        for name in names:
            if name != part:
                add(cur, name, handled, False)
        here = os.path.join(here, part)
        nxt = os.open(part, PATH_FLAGS, dir_fd=cur)
        if cur != top:
            os.close(cur)
        cur = nxt
        mode = os.fstat(cur).st_mode
        if stat.S_ISLNK(mode):
            refuse(f'the repo, {here}, is a link since the policy was built' if here == root
                   else f'{here}, on the path to the repo, is a link since the policy was built')
        if not stat.S_ISDIR(mode):
            refuse(f'the repo, {here}, is not a folder' if here == root
                   else f'{here}, on the path to the repo, is not a folder')

    # In the repo, each rule is opened from the repo's descriptor, or from / where it starts with
    # /. Sorted by folder, so the last folder's descriptor is kept for the next rule.
    last_dir, last_fd = None, None
    for p, rights in sorted(rules, key=lambda r: os.path.dirname(r[0])):
        base, dir_, name = (top, None, p) if p.startswith('/') else (cur, *os.path.split(p))
        if dir_:
            if dir_ != last_dir:
                if last_fd is not None:
                    os.close(last_fd)
                last_dir, last_fd = dir_, None
                try:
                    last_fd = open_below(cur, dir_)
                    mode = os.fstat(last_fd).st_mode
                    if stat.S_ISLNK(mode) or not stat.S_ISDIR(mode):
                        os.close(last_fd)
                        last_fd = None
                except (FileNotFoundError, NotADirectoryError):
                    pass  # gone, or now a file: nothing under it to grant
                except OSError as e:
                    if e.errno != errno.ELOOP:
                        raise
                    # a folder on the way is now a link: nothing under it to grant
            if last_fd is None:
                continue
            base = last_fd
        add(base, name, rights_of(rights), True)
    # The task starts in the folder the walk reached, not in whatever its name leads to now.
    os.fchdir(cur)
    for fd in (last_fd, cur, top):
        if fd is not None:
            os.close(fd)

    check_descriptors(root, rules)

    if libc.prctl(PR_SET_NO_NEW_PRIVS, L(1), L(0), L(0), L(0)) != 0:
        refuse(f'PR_SET_NO_NEW_PRIVS failed: {os.strerror(ctypes.get_errno())}')
    restricted = libc.syscall(L(RESTRICT), L(rs), L(0))
    if restricted != 0:
        refuse(f'landlock_restrict_self failed: {os.strerror(ctypes.get_errno())}')
    os.close(rs)

    # A descriptor opened before the ruleset keeps the rights it was opened with, so none from 3
    # up goes through.
    for fd in sorted(int(n) for n in os.listdir('/proc/self/fd')):
        if fd >= 3:
            try:
                os.close(fd)
            except OSError:
                pass  # the listing's own descriptor, closed already


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
