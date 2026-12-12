# Print the Landlock ABI version: landlock_create_ruleset(NULL, 0, LANDLOCK_CREATE_RULESET_VERSION).
# A negative answer prints the errno: 38 (ENOSYS) means the syscall is missing or filtered,
# 95 (EOPNOTSUPP) means Landlock is built in but not enabled at boot.
import ctypes, os
libc = ctypes.CDLL(None, use_errno=True)
r = libc.syscall(444, None, ctypes.c_size_t(0), 1)
if r < 0:
    e = ctypes.get_errno()
    print(f"none (errno {e} {os.strerror(e)})")
else:
    print(r)
