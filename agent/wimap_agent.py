#!/usr/bin/env python3
"""Single-node WiMap capture service for the lab's Python 3.4 receivers."""
import argparse
import collections
import contextlib
import fcntl
import glob
import hashlib
import http.server
import json
import os
import re
import signal
import socket
import socketserver
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit, parse_qs


AGENT_VERSION = '1.1.0'
HOME = os.path.expanduser('~')
AGENT_DIR = os.path.join(HOME, 'wimap-agent')
BINARIES = {
    'rx': ('log_to_file_sync', 'wifi5300-supplementary-sync-v1.0/netlink/log_to_file_sync'),
    'tx': ('random_packets', 'linux-80211n-csitool-supplementary-master/injection/random_packets')
}
RATE_PATTERN = '/sys/kernel/debug/iwlwifi/*/iwldvm/debug/monitor_tx_rate'


class Fault(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def now():
    return int(time.time() * 1000)


def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as source:
        for block in iter(lambda: source.read(262144), b''):
            h.update(block)
    return h.hexdigest()


def segment(value):
    if not isinstance(value, str) or not re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]{0,95}', value):
        raise Fault('Invalid path segment or run identifier')
    return value


def integer(value, low, high, name):
    if type(value) is not int or not low <= value <= high:
        raise Fault('Invalid ' + name)
    return value


def checked_role(value):
    if value not in ('rx', 'tx'):
        raise Fault('Expected role rx or tx')
    return value


def nic_config(role, values):
    channel = integer(values.get('channel'), 1, 196, 'channel')
    width = values.get('bandwidth', values.get('width'))
    if width not in ('HT20', 'HT40+', 'HT40-'):
        raise Fault('Invalid bandwidth')
    rate = values.get('tx_rate_hex', '0x4101')
    if role == 'tx' and (not isinstance(rate, str) or not re.fullmatch(r'0[xX][0-9a-fA-F]{1,8}', rate)):
        raise Fault('Invalid tx_rate_hex')
    return {'channel': channel, 'width': width, 'tx_rate_hex': hex(int(rate, 16)) if role == 'tx' else None}


def askpass_retry(code, output):
    helper = os.environ.get('SUDO_ASKPASS')
    if code != 1 or not helper or not re.search(r'^sudo: (?:a password is required|no tty present and no askpass program specified)', output, re.M):
        return False
    try:
        info = os.lstat(helper)
    except OSError:
        return False
    return stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700


def capture_child(argv):
    # The supervisor shares the capture process group. Let the collector flush
    # its sidecars on SIGINT and propagate the collector's actual exit status.
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda signum, frame: None)
    proc = subprocess.Popen(['sudo', '-n'] + argv, stderr=subprocess.PIPE, env=dict(os.environ, LC_ALL='C'))
    message = ''
    with proc.stderr as errors:
        for line in errors:
            message = line.decode('utf-8', 'replace')
            sys.stderr.write(message)
            sys.stderr.flush()
    code = proc.wait()
    if askpass_retry(code, message):
        return subprocess.call(['sudo', '-A'] + argv)
    return code


def command(args, timeout=10, data=None):
    # The privileged timeout can also terminate root-owned children.
    bounded = ['timeout', '-k', '0.5', '%.3f' % timeout] + args
    for flag in ('-n', '-A'):
        proc = subprocess.Popen(['sudo', flag] + bounded, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, env=dict(os.environ, LC_ALL='C'))
        try:
            output = proc.communicate(data, timeout=timeout + 1)[0].decode('utf-8', 'replace').strip()
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
            raise Fault('%s timed out' % ' '.join(args), 503)
        if flag != '-n' or not askpass_retry(proc.returncode, output):
            break
    if proc.returncode == 124:
        raise Fault('%s timed out' % ' '.join(args), 503)
    if proc.returncode:
        raise Fault('%s: %s' % (' '.join(args), output), 503)
    return output


def rate_file():
    # debugfs directory traversal can itself require root.
    paths = command(['find', '/sys/kernel/debug/iwlwifi', '-path', RATE_PATTERN, '-type', 'f']).splitlines()
    if len(paths) != 1:
        raise Fault('Expected exactly one monitor_tx_rate file, found %d' % len(paths), 503)
    return paths[0]


def kernel_channel(iface):
    # Ubuntu 14.04's iw 3.4 omits the channel fields from GET_INTERFACE output.
    # Read nl80211's WIPHY_FREQ (38) and WIPHY_CHANNEL_TYPE (39) directly.
    with socket.socket(socket.AF_NETLINK, socket.SOCK_RAW, 16) as sock:
        sock.settimeout(2)
        sock.bind((0, 0))

        def query(family, cmd, key, value):
            attr = struct.pack('=HH', 4 + len(value), key) + value
            payload = struct.pack('=BBH', cmd, 1, 0) + attr + b'\0' * (-len(attr) % 4)
            sock.sendto(struct.pack('=IHHII', 16 + len(payload), family, 1, 1, 0) + payload, (0, 0))
            reply = sock.recv(65536)
            size, kind = struct.unpack_from('=IH', reply)
            if kind != family or len(reply) < size:
                raise Fault('Kernel rejected channel readback', 503)
            attrs = {}
            i = 20
            while i + 4 <= size:
                length, tag = struct.unpack_from('=HH', reply, i)
                if length < 4 or i + length > size:
                    raise Fault('Invalid nl80211 channel response', 503)
                attrs[tag] = reply[i + 4:i + length]
                i += (length + 3) & ~3
            return attrs

        ctrl = query(16, 3, 2, b'nl80211\0')  # GENL_ID_CTRL / CTRL_CMD_GETFAMILY
        family = struct.unpack('=H', ctrl[1])[0]
        attrs = query(family, 5, 3, struct.pack('=I', socket.if_nametoindex(iface)))
        if 38 not in attrs or 39 not in attrs:
            raise Fault('Kernel did not report active channel and HT mode', 503)
        mhz = struct.unpack('=I', attrs[38])[0]
        ht = struct.unpack('=I', attrs[39])[0]
        channel = 14 if mhz == 2484 else (mhz - (2407 if mhz < 2500 else 5000)) // 5
        return channel, {1: 'HT20', 2: 'HT40-', 3: 'HT40+'}.get(ht), mhz


def read_nic(role):
    iface = 'mon0' if role == 'tx' else 'wlan0'
    info = command(['iw', 'dev', iface, 'info'])
    mode = re.search(r'^\s*type (\S+)', info, re.M)
    channel = re.search(r'channel (\d+) \((\d+) MHz\)', info)
    width = re.search(r'\b(HT20|HT40[+-])', info)
    bandwidth = width.group(1) if width else None
    if 'width: 20 MHz' in info and 'no HT' not in info:
        bandwidth = 'HT20'
    center = re.search(r'width: 40 MHz, center1: (\d+) MHz', info)
    if center and channel:
        bandwidth = 'HT40+' if int(center.group(1)) > int(channel.group(2)) else 'HT40-'
    if channel and bandwidth:
        number, mhz = int(channel.group(1)), int(channel.group(2))
    else:
        number, bandwidth, mhz = kernel_channel(iface)
    rate = hex(int(command(['cat', rate_file()]), 16)) if role == 'tx' else None
    return {'iface': iface, 'mode': mode.group(1) if mode else None,
            'channel': number, 'width': bandwidth, 'frequency_mhz': mhz,
            'tx_rate_hex': rate, 'iw_info': info}


def verify_nic(role, expected):
    actual = read_nic(role)
    if actual['mode'] != 'monitor' or any(actual[k] != v for k, v in expected.items()):
        raise Fault('NIC verification failed: ' + json.dumps(actual), 409)
    return actual


def capture_pids():
    names = {'random_packets', 'log_to_file', 'log_to_file_sync'}
    found = []
    for entry in glob.glob('/proc/[0-9]*/cmdline'):
        try:
            with open(entry, 'rb') as source:
                binary = os.fsdecode(source.read(4096).split(b'\0', 1)[0])
            if os.path.basename(binary) in names:
                found.append(int(entry.split('/')[2]))
        except OSError:
            pass  # A short-lived process may already have exited.
    return found


def clear_orphans():
    for sig, wait in [('INT', 3), ('KILL', 1)]:
        pids = capture_pids()
        if not pids:
            return
        try:
            command(['/bin/kill', '-' + sig, '--'] + list(map(str, pids)))
        except Fault:
            if capture_pids():
                raise
        end = time.monotonic() + wait
        while capture_pids() and time.monotonic() < end:
            time.sleep(.1)
    if capture_pids():
        raise Fault('Capture processes survived cleanup', 503)


class Run:
    def __init__(self, run_id, role, path, proc):
        self.id, self.role, self.path, self.proc = run_id, role, path, proc
        self.started_at = now()
        self.stopped_at = None
        self.ready = threading.Event()
        self.lock = threading.Lock()
        self.ready_line = None
        self.accepted = False
        self.aborted = False
        self.has_state = False
        self.result = None

    def terminate(self, abort=False):
        for sig, limit in ([('TERM', 1), ('KILL', 2)] if abort else [('INT', 3), ('TERM', 1), ('KILL', 2)]):
            if self.proc.poll() is not None:
                return
            try:
                command(['/bin/kill', '-' + sig, '--', '-' + str(self.proc.pid)], 2)
                self.proc.wait(limit)
                return
            except Fault:
                if self.proc.poll() is None:
                    raise
            except subprocess.TimeoutExpired:
                pass
        if self.proc.poll() is None:
            raise Fault('Capture process did not exit', 503)

    def snapshot(self):
        code = self.proc.poll()
        return {'run_id': self.id, 'pid': self.proc.pid, 'alive': code is None,
                'started_at': self.started_at, 'stopped_at': self.stopped_at, 'exit_code': code,
                'bytes_written': os.path.getsize(self.path) if self.path and os.path.isfile(self.path) else 0}


class Agent:
    def __init__(self, args):
        self.capture = os.path.realpath(args.capture_dir)
        self.tmp = os.path.realpath(args.tmp_dir)
        self.paths = {'rx': args.rx_bin, 'tx': args.tx_bin}
        if not os.path.isfile(args.rx_bin) or not os.access(args.rx_bin, os.X_OK):
            self.paths['rx'] = os.path.join(AGENT_DIR, 'bin', 'log_to_file_sync')
        os.makedirs(self.tmp, mode=0o700, exist_ok=True)
        self.started = time.monotonic()
        self.sha = digest(__file__)
        self.config_lock = threading.Lock()
        self.state_lock = threading.RLock()
        self.runs = {}
        self.active = self.role = self.nic = self.expected = self.last_error = None
        self.phase = 'idle'
        self.logs = collections.deque(maxlen=1000)
        self.orphans = capture_pids()
        self.log('startup', {'orphan_pids': self.orphans})

    def log(self, event, detail):
        with self.state_lock:
            self.logs.append({'utc_ms': now(), 'event': event, 'detail': detail})
            if event == 'error':
                self.last_error = detail

    @contextlib.contextmanager
    def configuring(self):
        if not self.config_lock.acquire(False):
            raise Fault('Another configuration or start is in progress', 409)
        try:
            if self.active and self.active.proc.poll() is None:
                raise Fault('Capture already running', 409)
            yield
        finally:
            self.config_lock.release()

    def status(self):
        with self.state_lock:
            run = self.active.snapshot() if self.active else None
            phase = 'idle' if run and not run['alive'] and self.phase == 'recording' else self.phase
            role = self.role
        nic, error = None, self.last_error
        if role:
            try:
                nic = read_nic(role)
            except (Fault, OSError) as exc:
                error = str(exc)
        return {'phase': phase, 'role': role, 'nic': nic, 'active_run': run,
                'last_error': error, 'startup_orphan_pids': self.orphans}

    def setup(self, body):
        role = checked_role(body.get('role'))
        expected = nic_config(role, body)
        steps = []

        def step(args, **kwargs):
            command(args, **kwargs)
            steps.append(' '.join(args))

        with self.configuring():
            self.phase, self.role, self.nic, self.expected = 'configuring', None, None, None
            try:
                clear_orphans()
                self.orphans = []
                steps.append('clear stale capture processes')
                step(['rfkill', 'unblock', 'all'])
                step(['modprobe', '-r', 'iwlwifi', 'mac80211', 'cfg80211'])
                step(['modprobe', 'iwlwifi', 'debug=0x40000' if role == 'tx' else 'connector_log=0x1'])
                wait_cmd = ['ifconfig', 'wlan0'] if role == 'tx' else ['iwconfig', 'wlan0', 'mode', 'monitor']
                deadline = time.monotonic() + 10
                while True:
                    try:
                        if role == 'rx':
                            # The network manager can bring a newly attached wlan0 up.
                            # Wireless Extensions requires it down to change mode.
                            command(['ifconfig', 'wlan0', 'down'], timeout=max(.001, deadline - time.monotonic()))
                        step(wait_cmd, timeout=max(.001, deadline - time.monotonic()))
                        break
                    except Fault:
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            raise
                        time.sleep(min(.2, remaining))
                iface = 'wlan0'
                if role == 'tx':
                    iface = 'mon0'
                    step(['iw', 'dev', 'wlan0', 'interface', 'add', iface, 'type', 'monitor'])
                    step(['ifconfig', 'wlan0', 'down'])
                step(['ifconfig', iface, 'up'])
                step(['iw', 'dev', iface, 'set', 'channel', str(expected['channel']), expected['width']])
                step(['ifconfig', iface, 'up'])
                if role == 'tx':
                    step(['tee', rate_file()], data=(expected['tx_rate_hex'] + '\n').encode())
                actual = verify_nic(role, expected)
                self.role, self.expected, self.nic = role, expected, actual
                self.log('setup', actual)
                return {'ok': True, 'steps': steps, 'verified_nic': actual}
            finally:
                self.phase = 'idle'

    def preflight(self, body):
        role = checked_role(body.get('role'))
        with self.configuring():
            if role != self.role:
                raise Fault('Set up this role first', 409)
            expected = nic_config(role, dict(self.expected, **body.get('expected_nic', {})))
            paths = body.get('paths', {})
            for kind, (name, _) in BINARIES.items():
                if kind != role and name not in paths:
                    continue
                path = self.paths[kind]
                if paths.get(name, path) != path or not os.path.isfile(path) or not os.access(path, os.X_OK):
                    raise Fault('Missing or unconfigured executable: ' + name, 409)
            actual = verify_nic(role, expected)
            os.makedirs(self.capture, exist_ok=True)
            with tempfile.TemporaryFile(dir=self.capture) as probe:
                probe.write(b'x')
                probe.flush()
            self.nic = actual
            return {'ok': True, 'checks': ['executable', 'nic', 'capture_directory'],
                    'verified_nic': actual, 'utc_ms': now()}

    def drain_output(self, run):
        try:
            with run.proc.stdout as pipe:
                for line in pipe:
                    message = line.decode('utf-8', 'replace').rstrip()
                    self.log('process', {'run_id': run.id, 'message': message})
                    if message.startswith('READY '):
                        run.ready_line = message
                        run.ready.set()
        finally:
            run.proc.wait()
            run.stopped_at = now()
            run.ready.set()

    def start(self, body):
        run_id, role = segment(body.get('run_id')), checked_role(body.get('role'))
        with self.configuring():
            if role != self.role:
                raise Fault('Set up this role first', 409)
            meta = os.path.join(self.tmp, run_id + '.json')
            if run_id in self.runs or os.path.lexists(meta):
                raise Fault('Run identifier already used', 409)
            path = None
            if role == 'rx':
                batch, task, node = [segment(body.get(k)) for k in ('batch', 'task', 'node_id')]
                index = integer(body.get('sample_index'), 0, 2147483647, 'sample_index')
                attempt = integer(body.get('attempt'), 1, 2147483647, 'attempt')
                directory = os.path.join(self.capture, batch, task, 'sample-%03d' % index)
                if os.path.realpath(directory) != directory:
                    raise Fault('Symlinked capture directory')
                os.makedirs(directory, exist_ok=True)
                path = os.path.join(directory, '%s-a%d.dat' % (node, attempt))
                if any(os.path.lexists(path + ext) for ext in ('', '.meta.json', '.timestamps.csv')):
                    raise Fault('Capture path already exists', 409)
                argv = [path]
            else:
                count = integer(body.get('count'), 1, 2147483647, 'count')
                delay = integer(body.get('delay_us'), 1, 2147483647, 'delay_us')
                length = integer(body.get('length'), 1, 2304, 'length')
                mode = integer(body.get('mode'), 0, 1, 'mode')
                if count * delay >= 2 ** 31:
                    raise Fault('TX timing exceeds 32-bit arithmetic')
                argv = list(map(str, [count, length, mode, delay]))
            proc = subprocess.Popen([sys.executable, __file__, '--capture-child', self.paths[role]] + argv,
                                    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, start_new_session=True)
            run = Run(run_id, role, path, proc)
            with self.state_lock:
                self.active = self.runs[run_id] = run
                self.phase = 'starting'
            try:
                with run.lock:
                    with open(meta, 'x') as out:
                        run.has_state = True
                        json.dump({'run_id': run_id, 'pid': proc.pid, 'role': role, 'dat_path': path}, out)
                reader = threading.Thread(target=self.drain_output, args=(run,), daemon=True)
                reader.start()
                if role == 'rx':
                    run.ready.wait(5)
                    if not run.ready_line or proc.poll() is not None:
                        raise Fault('Logger exited or failed to report READY within 5s', 503)
                with run.lock:
                    if run.result is not None or run.aborted:
                        raise Fault('Start interrupted', 409)
                    run.accepted = True
                    self.phase = 'recording'
                return dict(run.snapshot(), ok=True, ready=(role == 'rx'), ready_line=run.ready_line,
                            dat_path=path, utc_ms=now())
            except Exception:
                with run.lock:
                    run.terminate(True)
                    self.remove_state(run)
                    with self.state_lock:
                        if self.active == run:
                            self.active = None
                            self.phase = 'idle'
                raise

    def run_for(self, run_id):
        run = self.runs.get(segment(run_id))
        if not run:
            raise Fault('Unknown run', 404)
        return run

    def remove_state(self, run):
        # Only this single owned JSON basename may ever be unlinked.
        if not run.has_state:
            return
        name = segment(run.id) + '.json'
        fd = os.open(self.tmp, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            try:
                os.unlink(name, dir_fd=fd)
            except FileNotFoundError:
                pass
            run.has_state = False
        finally:
            os.close(fd)

    def stop(self, run, abort=False):
        with run.lock:
            run.terminate(abort)
            with self.state_lock:
                if self.active == run:
                    self.active = None
                    self.phase = 'idle'
            if abort:
                run.aborted = True
                self.remove_state(run)
                return {'ok': True, 'aborted': True, 'exit_code': run.proc.returncode, 'utc_ms': now()}
            if run.result is None:
                code, path = run.proc.returncode, run.path if run.accepted else None
                run.result = {'ok': code == 0, 'exit_code': code, 'dat_path': path,
                              'dat_sha256': digest(path) if path else None,
                              'dat_size': os.path.getsize(path) if path else 0,
                              'sidecars_ready': bool(path and all(os.path.isfile(path + s)
                                                     for s in ('.timestamps.csv', '.meta.json'))), 'utc_ms': now()}
            return run.result

    def cleanup(self, run):
        with run.lock:
            if run.proc.poll() is None:
                raise Fault('Run is still active', 409)
            self.remove_state(run)
            return {'ok': True}

    def sidecars(self, run):
        if not run.result or not run.result['sidecars_ready']:
            raise Fault('Sidecars unavailable', 409)
        with open(run.path + '.timestamps.csv', encoding='utf-8', newline='') as csv:
            with open(run.path + '.meta.json', encoding='utf-8', newline='') as meta:
                return dict(run.result, timestamps_csv=csv.read(), meta_json=meta.read())


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 20
    # Python 3.4's default unbuffered SocketIO.write can return a short count.
    # BufferedWriter retries the remainder, including large JSON sidecars.
    wbufsize = 65536

    def log_message(self, *args):
        pass

    def stream(self, run, offset):
        if not run.path or not run.accepted:
            raise Fault('Run has no ready DAT', 409)
        with open(run.path, 'rb') as source:
            if offset < 0 or offset > os.fstat(source.fileno()).st_size:
                raise Fault('Invalid stream offset', 416)
            source.seek(offset)
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Transfer-Encoding', 'chunked')
            self.end_headers()
            self.streaming = True
            self.wfile.flush()  # A quiet receiver still has to acknowledge stream startup.
            while True:
                finished = run.proc.poll() is not None
                block = source.read(65536)
                if block:
                    self.wfile.write(('%x\r\n' % len(block)).encode() + block + b'\r\n')
                    self.wfile.flush()
                elif finished:
                    self.wfile.write(b'0\r\n\r\n')
                    self.wfile.flush()
                    return
                else:
                    time.sleep(.03)

    def route(self):
        a = self.server.agent
        url = urlsplit(self.path)
        q = parse_qs(url.query)
        path = url.path.split('/')
        if self.command == 'GET':
            if url.path == '/health':
                return {'ok': True, 'agent_version': AGENT_VERSION, 'script_sha256': a.sha,
                        'utc_ms': now(), 'hostname': socket.gethostname(), 'paths': a.paths,
                        'capture_dir': a.capture, 'askpass_path': os.environ.get('SUDO_ASKPASS'),
                        'uptime_s': time.monotonic() - a.started}
            if url.path == '/status':
                return a.status()
            if url.path == '/logs':
                lines = max(0, min(1000, int(q.get('lines', ['200'])[0])))
                with a.state_lock:
                    return {'lines': list(a.logs)[-lines:] if lines else []}
            if len(path) == 4 and path[1] == 'runs':
                run = a.run_for(path[2])
                if path[3] == 'stream':
                    return self.stream(run, int(q.get('offset', ['0'])[0]))
                if path[3] == 'sidecars':
                    return a.sidecars(run)
        else:
            if self.headers.get('Transfer-Encoding') or self.headers.get('Origin'):
                raise Fault('Unsupported request', 403)
            size = integer(int(self.headers.get('Content-Length', 0)), 0, 65536, 'Content-Length')
            body = json.loads(self.rfile.read(size).decode()) if size else {}
            if not isinstance(body, dict):
                raise Fault('Expected JSON object')
            if url.path in ('/setup', '/preflight', '/start'):
                return getattr(a, path[1])(body)
            if url.path in ('/stop', '/abort'):
                return a.stop(a.run_for(body.get('run_id')), url.path == '/abort')
            if len(path) == 4 and path[1] == 'runs' and path[3] == 'cleanup':
                return a.cleanup(a.run_for(path[2]))
        raise Fault('Unknown endpoint', 404)

    def handle_api(self):
        self.streaming = False
        try:
            value = self.route()
            if self.streaming:
                return
            code = 200
        except Exception as exc:
            self.close_connection = True
            if self.streaming:
                return
            self.server.agent.log('error', str(exc))
            code = exc.status if isinstance(exc, Fault) else 400 if isinstance(exc, (ValueError, TypeError)) else 500
            value = {'ok': False, 'error': str(exc), 'utc_ms': now()}
        data = json.dumps(value).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)
        self.wfile.flush()

    do_GET = do_POST = handle_api


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', default='0.0.0.0')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--capture-dir', default=os.path.join(HOME, 'wimap-captures'))
    parser.add_argument('--tmp-dir', default=os.path.join(AGENT_DIR, 'tmp'))
    parser.add_argument('--pid-file', default=os.path.join(AGENT_DIR, 'agent.pid'))
    for role, (_, binary) in BINARIES.items():
        parser.add_argument('--' + role + '-bin', default=os.path.join(HOME, binary))
    args = parser.parse_args()
    os.makedirs(os.path.dirname(os.path.abspath(args.pid_file)), exist_ok=True)
    with open(args.pid_file, 'a+') as pid:
        fcntl.flock(pid, fcntl.LOCK_EX | fcntl.LOCK_NB)
        server = Server((args.host, args.port), Handler)
        server.agent = Agent(args)
        pid.seek(0)
        pid.truncate()
        pid.write(str(os.getpid()) + '\n')
        pid.flush()

        def shutdown(signum, frame):
            threading.Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, shutdown)
        signal.signal(signal.SIGINT, shutdown)
        try:
            server.serve_forever()
        finally:
            server.server_close()
            active = server.agent.active
            if active:
                with active.lock:
                    active.terminate()
            pid.seek(0)
            pid.truncate()


if __name__ == '__main__':
    if sys.argv[1:2] == ['--capture-child']:
        sys.exit(capture_child(sys.argv[2:]))
    main()
