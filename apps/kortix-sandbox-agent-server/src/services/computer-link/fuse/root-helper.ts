/**
 * The root helper behind `/computer`, as Python source: the daemon runs it as
 * `sudo -n /usr/bin/python3 -I -c <source> <mode> …`.
 *
 * Only root may mount, and the sandbox has no `fusermount`. The daemon opens
 * `/dev/fuse` itself and keeps serving it as its own user; the helper takes a
 * copy of that descriptor (`pidfd_getfd`) and mounts it. A Python script needs
 * no second binary in the image and no descriptor passing over a socket.
 *
 * Modes:
 * - `mount <pid> <fd> <mountpoint> <uid> <gid>`: detach a stale mount there,
 *   create the mount point (root, 0755), keep `updatedb` out, mount.
 * - `link <target> <path> …`: a symlink at each path that does not exist,
 *   parents created (root, 0755). One JSON line per path.
 * - `umount <mountpoint>`: abort the connection and detach the mount.
 */
export const ROOT_HELPER = String.raw`
import ctypes, json, os, re, sys

FSTYPE = 'fuse.kortix-computer'
MS_NOSUID, MS_NODEV, MNT_DETACH, SYS_PIDFD_GETFD = 2, 4, 2, 438
libc = ctypes.CDLL(None, use_errno=True)
libc.mount.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_char_p, ctypes.c_ulong, ctypes.c_char_p)
libc.umount2.argtypes = (ctypes.c_char_p, ctypes.c_int)
libc.syscall.restype = ctypes.c_long
os.umask(0o022)

def die(message):
    print(message, file=sys.stderr)
    sys.exit(1)

def errno_text():
    return os.strerror(ctypes.get_errno())

def mounts_at(mnt):
    """(dev, fstype) of each mount at mnt, newest last."""
    found = []
    with open('/proc/self/mountinfo') as f:
        for line in f:
            head, _, tail = line.partition(' - ')
            fields = head.split(' ')
            point = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m.group(1), 8)), fields[4])
            if point == mnt:
                found.append((fields[2], tail.split(' ')[0]))
    return found

def detach(mnt):
    # A stale mount of ours (a daemon that exited) is detached; anything else there is refused.
    for _ in range(8):
        found = mounts_at(mnt)
        if not found:
            return
        dev, fstype = found[-1]
        if fstype != FSTYPE:
            die(f'{mnt} has a {fstype} mount, not the computer')
        major, minor = (int(n) for n in dev.split(':'))
        try:
            with open(f'/sys/fs/fuse/connections/{(major << 20) | minor}/abort', 'w') as f:
                f.write('1')
        except OSError:
            pass
        if libc.umount2(mnt.encode(), MNT_DETACH) != 0:
            die(f'umount {mnt}: {errno_text()}')
    die(f'{mnt} stays mounted')

def prune():
    # A nightly updatedb must never walk the computer.
    path = '/etc/updatedb.conf'
    try:
        text = open(path).read()
    except OSError:
        return
    m = re.search(r'^(\s*PRUNEFS\s*=\s*")([^"]*)"', text, re.M)
    if m and FSTYPE in m.group(2).split():
        return
    if m:
        text = text[:m.start(2)] + (m.group(2) + ' ' + FSTYPE).strip() + text[m.end(2):]
    else:
        text = text.rstrip('\n') + f'\nPRUNEFS="{FSTYPE}"\n'
    with open(path + '.kortix', 'w') as f:
        f.write(text)
    os.chmod(path + '.kortix', 0o644)
    os.replace(path + '.kortix', path)

def mount(pid, fd, mnt, uid, gid):
    detach(mnt)
    os.makedirs(mnt, mode=0o755, exist_ok=True)
    try:
        prune()
    except OSError as e:
        print(f'updatedb.conf: {e.strerror}', file=sys.stderr)
    try:
        pidfd = os.pidfd_open(int(pid))
    except OSError as e:
        die(f'pidfd_open {pid}: {e.strerror}')
    dup = libc.syscall(SYS_PIDFD_GETFD, pidfd, int(fd), 0)
    if dup < 0:
        die(f'pidfd_getfd: {errno_text()}')
    opts = f'fd={dup},rootmode=40000,user_id={int(uid)},group_id={int(gid)},allow_other,default_permissions,max_read=1048576'
    if libc.mount(b'computer', mnt.encode(), FSTYPE.encode(), MS_NOSUID | MS_NODEV, opts.encode()) != 0:
        die(f'mount {mnt}: {errno_text()}')

def link(args):
    for target, path in zip(args[0::2], args[1::2]):
        try:
            if os.path.lexists(path):
                print(json.dumps({'path': path, 'result': 'exists'}))
                continue
            os.makedirs(os.path.dirname(path), mode=0o755, exist_ok=True)
            os.symlink(target, path)
            print(json.dumps({'path': path, 'result': 'linked'}))
        except OSError as e:
            print(json.dumps({'path': path, 'result': 'failed', 'reason': e.strerror or str(e)}))

mode, args = sys.argv[1], sys.argv[2:]
if mode == 'mount':
    mount(*args)
elif mode == 'link':
    link(args)
elif mode == 'umount':
    detach(args[0])
else:
    die(f'unknown mode {mode}')
`
