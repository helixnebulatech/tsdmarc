// The child processes tsdmarc starts (`msgconvert`), so that a hard exit
// (the CLI's second Ctrl-C) or a stopped worker thread doesn't leave them
// running as orphans. parsedmarc kills its worker processes on the second
// Ctrl-C (`multiprocessing.active_children()`); tsdmarc's workers are
// threads, which `process.exit()` ends, so only these children are left.
//
// A worker thread has its own copy of this module: it reports its children
// to the main thread (`setChildProcessReporter()`, set up by the worker
// entry), whose pool records them with `noteChildProcess()`.

import type { ChildProcess } from 'node:child_process';

/** Receives a child process's pid when it starts and when it exits. */
export type ChildProcessReporter = (pid: number, running: boolean) => void;

const childPids = new Set<number>();
let reporter: ChildProcessReporter | null = null;

/** Report this thread's child processes to `report` (worker threads). */
export function setChildProcessReporter(
  report: ChildProcessReporter | null,
): void {
  reporter = report;
}

/** Record a running child process, or forget it when `running` is false. */
export function noteChildProcess(pid: number, running: boolean): void {
  if (running) {
    childPids.add(pid);
  } else {
    childPids.delete(pid);
  }
  reporter?.(pid, running);
}

/** Record `child` until it exits. */
export function trackChildProcess(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) {
    return;
  }
  noteChildProcess(pid, true);
  child.once('exit', () => {
    noteChildProcess(pid, false);
  });
}

/** Kill one child process; one that has already exited is ignored. */
export function killChildProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/**
 * Kill every child process tsdmarc started that is still running, in this
 * thread and in the worker threads of `parallelMap()`. For a hard exit.
 */
export function killChildProcesses(): void {
  for (const pid of childPids) {
    killChildProcess(pid);
  }
  childPids.clear();
}
