// One SIGINT listener for a whole setup run.
import { Interrupted } from "./prompt.mjs";

/**
 * Outside a held section Ctrl-C ends the run at once, through `race`. Inside one (`hold`) the section sees it
 * through `interrupted` or `stopIfInterrupted`, puts its writes back, and then throws Interrupted itself.
 */
export function watchInterrupts(session, signals = process) {
  let held = 0;
  let signal;
  let abort;
  const interrupted = new Promise((resolve) => {
    signal = resolve;
  });
  const aborted = new Promise((_resolve, reject) => {
    abort = reject;
  });
  aborted.catch(() => {});
  const handler = () => {
    session.interrupted = true;
    signal(new Interrupted());
    if (held === 0) abort(new Interrupted());
  };
  signals.on("SIGINT", handler);
  const stopIfInterrupted = () => {
    if (session.interrupted) throw new Interrupted();
  };
  return {
    interrupted,
    stopIfInterrupted,
    race: (work) => Promise.race([work, aborted]),
    async hold(section) {
      stopIfInterrupted();
      held += 1;
      try {
        return await section();
      } finally {
        held -= 1;
      }
    },
    /** `work`, given up as soon as Ctrl-C arrives. Only for work that writes nothing. */
    async unlessInterrupted(work) {
      const outcome = await Promise.race([work, interrupted.then((error) => Promise.reject(error))]);
      stopIfInterrupted();
      return outcome;
    },
    stop: () => signals.off("SIGINT", handler),
  };
}
