// Splits a test into named phases and tags every metric with the current one. Without it, the
// end-of-test summary mixes calm and overloaded minutes into one percentile that describes neither.
import exec from 'k6/execution';

/**
 * `phases` is a list of `{ name, seconds }` in order, counted from the start of the scenario.
 * Returns a function that sets the `phase` tag. A chat session calls it once, when it starts, so
 * all its requests belong to the load level that created it.
 */
export function phaseTagger(phases) {
  return () => {
    let left = (Date.now() - exec.scenario.startTime) / 1000;
    let current = phases[phases.length - 1];
    for (const phase of phases) {
      if (left < phase.seconds) {
        current = phase;
        break;
      }
      left -= phase.seconds;
    }
    exec.vu.metrics.tags.phase = current.name;
  };
}
