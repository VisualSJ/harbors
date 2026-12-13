import { spawn } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { terminalEnvironment } from './environment.js'
import type { ProcessExitInfo, SpawnPtyOptions, SpawnedPtyProcess } from './types.js'

const PYTHON_PTY_BRIDGE_SCRIPT = String.raw`
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

def main():
    cols = max(1, int(sys.argv[1]))
    rows = max(1, int(sys.argv[2]))
    cmd = sys.argv[3:]
    if not cmd:
        sys.exit(2)

    master_fd, slave_fd = pty.openpty()
    try:
        fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    except OSError:
        pass

    child_pid = os.fork()
    if child_pid == 0:
        try:
            os.setsid()
        except OSError:
            pass
        os.close(master_fd)
        for extra_fd in (3, 4):
            try:
                os.close(extra_fd)
            except OSError:
                pass
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        if slave_fd > 2:
            os.close(slave_fd)
        try:
            os.execvp(cmd[0], cmd)
        except OSError as exc:
            try:
                os.write(2, f"exec failed: {exc}\n".encode("utf-8", errors="replace"))
            except OSError:
                pass
            os._exit(127)

    os.close(slave_fd)

    def send_ctrl(obj):
        payload = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
        view = memoryview(payload)
        while view:
            try:
                n = os.write(4, view)
                if n <= 0:
                    break
                view = view[n:]
            except OSError:
                break

    def write_all_stdout(data):
        view = memoryview(data)
        while view:
            try:
                n = os.write(1, view)
                if n <= 0:
                    break
                view = view[n:]
            except OSError:
                break

    def get_fg_pgid():
        try:
            pgid = os.tcgetpgrp(master_fd)
            return pgid if pgid > 0 else child_pid
        except OSError:
            return child_pid

    def send_signal_to_child(sig_name):
        sig = getattr(signal, str(sig_name), signal.SIGTERM)
        fg = get_fg_pgid()
        if fg > 0 and fg != child_pid:
            try:
                os.killpg(fg, sig)
            except OSError:
                pass
        try:
            os.killpg(child_pid, sig)
        except OSError:
            try:
                os.kill(child_pid, sig)
            except OSError:
                pass

    def handle_supervisor_term(_signum, _frame):
        send_signal_to_child("SIGTERM")

    signal.signal(signal.SIGTERM, handle_supervisor_term)
    signal.signal(signal.SIGHUP, handle_supervisor_term)

    os.set_blocking(master_fd, False)
    os.set_blocking(0, False)
    os.set_blocking(3, False)

    last_fg = get_fg_pgid()
    send_ctrl({"type": "ready", "pid": child_pid, "fgPgid": last_fg})

    stdin_open = True
    ctrl_open = True
    master_open = True
    ctrl_buf = b""
    to_master = bytearray()

    child_exited = False
    exit_code = None
    exit_signal = None
    exit_time = None
    eof_time = None

    def poll_child_exit():
        nonlocal child_exited, exit_code, exit_signal, exit_time
        if child_exited:
            return
        try:
            wpid, status = os.waitpid(child_pid, os.WNOHANG)
            if wpid == child_pid:
                child_exited = True
                exit_time = time.monotonic()
                if os.WIFEXITED(status):
                    exit_code = os.WEXITSTATUS(status)
                    exit_signal = None
                elif os.WIFSIGNALED(status):
                    sig_num = os.WTERMSIG(status)
                    exit_code = None
                    try:
                        exit_signal = signal.Signals(sig_num).name
                    except Exception:
                        exit_signal = f"SIG{sig_num}"
        except ChildProcessError:
            child_exited = True
            exit_time = time.monotonic()

    def process_ctrl_line(line):
        nonlocal last_fg
        if not line:
            return
        try:
            msg = json.loads(line.decode("utf-8", errors="replace"))
        except Exception:
            return
        msg_type = msg.get("type")
        if msg_type == "resize":
            c = max(1, int(msg.get("cols", cols)))
            r = max(1, int(msg.get("rows", rows)))
            try:
                fcntl.ioctl(master_fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
            except OSError:
                pass
        elif msg_type == "kill":
            send_signal_to_child(msg.get("signal", "SIGTERM"))
        elif msg_type == "probe":
            cur_fg = get_fg_pgid()
            last_fg = cur_fg
            send_ctrl({"type": "fg", "fgPgid": cur_fg})

    while True:
        poll_child_exit()

        if child_exited and (not master_open or (exit_time is not None and time.monotonic() - exit_time > 0.1)):
            break

        if not master_open and not child_exited:
            if eof_time is None:
                eof_time = time.monotonic()
            elif time.monotonic() - eof_time > 0.25:
                break
            time.sleep(0.01)
            continue

        rlist = []
        wlist = []
        if master_open:
            rlist.append(master_fd)
            if to_master:
                wlist.append(master_fd)
        if stdin_open and not child_exited:
            rlist.append(0)
        if ctrl_open:
            rlist.append(3)

        if not rlist and not wlist:
            break

        try:
            ready_r, ready_w, _ = select.select(rlist, wlist, [], 0.05)
        except InterruptedError:
            continue
        except (OSError, ValueError):
            break

        if master_fd in ready_r:
            try:
                chunk = os.read(master_fd, 65536)
                if not chunk:
                    master_open = False
                else:
                    write_all_stdout(chunk)
            except BlockingIOError:
                pass
            except OSError as exc:
                if exc.errno in (errno.EIO, errno.EBADF):
                    master_open = False

        if 0 in ready_r:
            try:
                chunk = os.read(0, 65536)
                if not chunk:
                    stdin_open = False
                else:
                    to_master.extend(chunk)
            except BlockingIOError:
                pass
            except OSError:
                stdin_open = False

        if master_fd in ready_w or (master_open and to_master):
            try:
                written = os.write(master_fd, to_master)
                if written > 0:
                    del to_master[:written]
            except BlockingIOError:
                pass
            except OSError:
                master_open = False

        if 3 in ready_r:
            try:
                chunk = os.read(3, 65536)
                if not chunk:
                    ctrl_open = False
                else:
                    ctrl_buf += chunk
                    while b"\n" in ctrl_buf:
                        line, ctrl_buf = ctrl_buf.split(b"\n", 1)
                        process_ctrl_line(line)
            except BlockingIOError:
                pass
            except OSError:
                ctrl_open = False

        if not child_exited and master_open:
            cur_fg = get_fg_pgid()
            if cur_fg != last_fg:
                last_fg = cur_fg
                send_ctrl({"type": "fg", "fgPgid": cur_fg})

    try:
        os.close(master_fd)
    except OSError:
        pass

    send_ctrl({"type": "exit", "code": exit_code, "signal": exit_signal})

if __name__ == "__main__":
    main()
`.trim()

interface CtrlMessage {
  readonly type?: string
  readonly pid?: number
  readonly fgPgid?: number
  readonly code?: number | null
  readonly signal?: string | null
}

export async function spawnPythonPtyProcess(
  options: SpawnPtyOptions
): Promise<SpawnedPtyProcess> {
  const pythonBin = options.pythonBinary ?? 'python3'
  const cols = Math.max(1, Math.floor(options.cols))
  const rows = Math.max(1, Math.floor(options.rows))

  const child = spawn(
    pythonBin,
    ['-u', '-c', PYTHON_PTY_BRIDGE_SCRIPT, String(cols), String(rows), options.command, ...options.args],
    {
      cwd: options.cwd,
      env: terminalEnvironment(options.env),
      stdio: ['pipe', 'pipe', 'pipe', 'pipe', 'pipe']
    }
  )

  const stdinStream = child.stdio[0] as Writable | null
  const stdoutStream = child.stdio[1] as Readable | null
  const stderrStream = child.stdio[2] as Readable | null
  const ctrlInStream = child.stdio[3] as Writable | null
  const ctrlOutStream = child.stdio[4] as Readable | null

  if (!stdinStream || !stdoutStream || !ctrlInStream || !ctrlOutStream) {
    child.kill('SIGKILL')
    throw new Error('Failed to open required stdio pipes for python3 PTY bridge')
  }

  let childPid = child.pid ?? 0
  let currentFgPgid = childPid
  let exited = false
  let exitInfo: ProcessExitInfo | null = null
  let stderrTail = ''

  const dataListeners = new Set<(chunk: Uint8Array) => void>()
  const exitListeners = new Set<(info: ProcessExitInfo) => void>()
  const earlyChunks: Uint8Array[] = []

  const emitData = (chunk: Uint8Array): void => {
    if (dataListeners.size === 0) {
      earlyChunks.push(chunk)
      return
    }
    for (const listener of dataListeners) {
      try {
        listener(chunk)
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  const emitExit = (info: ProcessExitInfo): void => {
    if (exited) {
      return
    }
    exited = true
    exitInfo = info
    for (const listener of exitListeners) {
      try {
        listener(info)
      } catch {
        // Isolate subscriber failures
      }
    }
  }

  const sendCtrl = (payload: Record<string, unknown>): void => {
    if (exited || ctrlInStream.destroyed || !ctrlInStream.writable) {
      return
    }
    try {
      ctrlInStream.write(`${JSON.stringify(payload)}\n`)
    } catch {
      // Ignore write errors if bridge already exited
    }
  }

  stdoutStream.on('data', (buf: Buffer) => {
    emitData(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength))
  })

  stderrStream?.on('data', (buf: Buffer) => {
    stderrTail = (stderrTail + buf.toString('utf8')).slice(-1024)
  })

  let ctrlBuffer = ''
  let readyResolved = false
  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void

  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })

  const readyTimer = setTimeout(() => {
    if (!readyResolved) {
      readyResolved = true
      child.kill('SIGKILL')
      rejectReady(new Error(`Timed out waiting for python3 PTY bridge startup${stderrTail ? `: ${stderrTail.trim()}` : ''}`))
    }
  }, 3000)
  readyTimer.unref?.()

  const handleCtrlMessage = (msg: CtrlMessage): void => {
    if (msg.type === 'ready') {
      if (typeof msg.pid === 'number' && msg.pid > 0) {
        childPid = msg.pid
      }
      if (typeof msg.fgPgid === 'number' && msg.fgPgid > 0) {
        currentFgPgid = msg.fgPgid
      } else {
        currentFgPgid = childPid
      }
      if (!readyResolved) {
        readyResolved = true
        clearTimeout(readyTimer)
        resolveReady()
      }
      return
    }

    if (msg.type === 'fg' && typeof msg.fgPgid === 'number' && msg.fgPgid > 0) {
      currentFgPgid = msg.fgPgid
      return
    }

    if (msg.type === 'exit') {
      emitExit({
        exitCode: typeof msg.code === 'number' ? msg.code : null,
        signal: typeof msg.signal === 'string' ? msg.signal : null
      })
    }
  }

  ctrlOutStream.on('data', (buf: Buffer) => {
    ctrlBuffer += buf.toString('utf8')
    let newlineIndex = ctrlBuffer.indexOf('\n')
    while (newlineIndex !== -1) {
      const line = ctrlBuffer.slice(0, newlineIndex).trim()
      ctrlBuffer = ctrlBuffer.slice(newlineIndex + 1)
      if (line.length > 0) {
        try {
          handleCtrlMessage(JSON.parse(line) as CtrlMessage)
        } catch {
          // Ignore malformed control lines
        }
      }
      newlineIndex = ctrlBuffer.indexOf('\n')
    }
  })

  child.on('error', (error: Error) => {
    if (!readyResolved) {
      readyResolved = true
      clearTimeout(readyTimer)
      rejectReady(error)
      return
    }
    emitExit({ exitCode: null, signal: null })
  })

  child.on('exit', (code, signal) => {
    if (!readyResolved) {
      readyResolved = true
      clearTimeout(readyTimer)
      rejectReady(
        new Error(
          `python3 PTY bridge exited before ready (code=${String(code)}, signal=${String(signal)})${
            stderrTail ? `: ${stderrTail.trim()}` : ''
          }`
        )
      )
      return
    }
    emitExit({
      exitCode: code,
      signal: signal ?? null
    })
  })

  // Prevent unhandled EPIPE on stdin/ctrlIn when child terminates rapidly
  stdinStream.on('error', () => {})
  ctrlInStream.on('error', () => {})

  await readyPromise

  return {
    get pid(): number {
      return childPid
    },
    isPty: true,
    write(data: Uint8Array): void {
      if (exited || stdinStream.destroyed || !stdinStream.writable) {
        return
      }
      try {
        stdinStream.write(data)
      } catch {
        // Ignore write to closed stream
      }
    },
    resize(nextCols: number, nextRows: number): void {
      sendCtrl({
        type: 'resize',
        cols: Math.max(1, Math.floor(nextCols)),
        rows: Math.max(1, Math.floor(nextRows))
      })
    },
    kill(signal = 'SIGTERM'): void {
      if (exited) {
        return
      }
      sendCtrl({ type: 'kill', signal })
      if (signal === 'SIGKILL') {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore if already dead
        }
      }
    },
    getFgPgid(): number {
      return currentFgPgid
    },
    onData(listener: (chunk: Uint8Array) => void): () => void {
      dataListeners.add(listener)
      if (earlyChunks.length > 0) {
        const pending = earlyChunks.splice(0, earlyChunks.length)
        for (const chunk of pending) {
          try {
            listener(chunk)
          } catch {
            // Isolate subscriber failures
          }
        }
      }
      return () => {
        dataListeners.delete(listener)
      }
    },
    onExit(listener: (info: ProcessExitInfo) => void): () => void {
      exitListeners.add(listener)
      if (exited && exitInfo) {
        const snapshot = exitInfo
        queueMicrotask(() => {
          if (exitListeners.has(listener)) {
            try {
              listener(snapshot)
            } catch {
              // Isolate subscriber failures
            }
          }
        })
      }
      return () => {
        exitListeners.delete(listener)
      }
    }
  }
}
