# Prototype: run argv[3:] with reads in REPO limited to the files listed (one per line) in argv[2].
# Everything outside REPO stays readable; writes allowed outside REPO and under REPO/out only.
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
CREATE, ADD, RESTRICT = 444, 445, 446
EXECUTE, WRITE_FILE, READ_FILE, READ_DIR = 1, 2, 4, 8
REMOVE_DIR, REMOVE_FILE, MAKE_CHAR, MAKE_DIR, MAKE_REG, MAKE_SOCK, MAKE_FIFO, MAKE_BLOCK, MAKE_SYM = 16,32,64,128,256,512,1024,2048,4096
REFER, TRUNCATE = 8192, 16384
ALL = (1 << 15) - 1
FILE_RIGHTS = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE
class Attr(ctypes.Structure): _fields_ = [('handled', ctypes.c_uint64), ('net', ctypes.c_uint64), ('scoped', ctypes.c_uint64)]
class Beneath(ctypes.Structure): _pack_ = 1; _fields_ = [('allowed', ctypes.c_uint64), ('fd', ctypes.c_int32)]
repo = os.path.realpath(sys.argv[1]); files = [l for l in open(sys.argv[2]).read().split('\n') if l]
attr = Attr(ALL, 0, 0)
rs = libc.syscall(CREATE, ctypes.byref(attr), ctypes.c_size_t(16), 0)
assert rs >= 0, ctypes.get_errno()
def allow(p, rights):
    fd = os.open(p, os.O_PATH | os.O_CLOEXEC | os.O_NOFOLLOW)
    if os.path.islink(p) or not os.path.isdir(p): rights &= FILE_RIGHTS
    b = Beneath(rights, fd); r = libc.syscall(ADD, rs, 1, ctypes.byref(b), 0); os.close(fd)
    assert r == 0, (p, ctypes.get_errno())
# every sibling on the way from / to the repo: full rights
cur = '/'
for part in repo.strip('/').split('/'):
    for name in os.listdir(cur):
        if name != part: allow(os.path.join(cur, name), ALL)
    cur = os.path.join(cur, part)
# the repo: read and list folders, read declared files, write only under out/
for d, dirs, _ in os.walk(repo):
    dirs[:] = [x for x in dirs if x != '.git']
    allow(d, READ_DIR)
for f in files: allow(os.path.join(repo, f), READ_FILE | EXECUTE)
os.makedirs(os.path.join(repo, 'out'), exist_ok=True); allow(os.path.join(repo, 'out'), ALL)
libc.prctl(38, 1, 0, 0, 0)  # PR_SET_NO_NEW_PRIVS
assert libc.syscall(RESTRICT, rs, 0) == 0, ctypes.get_errno()
os.execvp(sys.argv[3], sys.argv[3:])
