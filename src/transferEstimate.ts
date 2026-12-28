import { capacity, type Progress } from './TransferProgress';

function remainingTime(seconds: number) {
  const rounded = Math.ceil(seconds);
  if (rounded < 60) return `${rounded}초`;
  if (rounded < 3600) return `${Math.ceil(rounded / 60)}분`;
  if (rounded < 86400) return `${Math.ceil(rounded / 3600)}시간`;
  return `${Math.ceil(rounded / 86400)}일`;
}

export function createTransferEstimate(
  total: number,
  moving: boolean,
  count: number,
) {
  let previous: { progress: Progress; time: number } | undefined;
  let baseline: { copied: number; time: number } | undefined;
  let rate = 0;

  function reset(): undefined {
    previous = undefined;
    baseline = undefined;
    rate = 0;
  }

  function observe(progress: Progress, epoch: number): string | undefined {
    const {
      write_sample: sample,
      copied,
      renamed,
      bytes,
      committed,
    } = progress;
    if (!sample || sample.epoch !== epoch) return reset();
    const time = sample.elapsed_ms;
    if (
      ![total, copied, renamed, bytes, committed, time].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      ) ||
      bytes <= committed ||
      bytes >= total
    )
      return reset();

    const last = previous?.progress;
    if (
      last &&
      (progress.index !== last.index ||
        progress.path !== last.path ||
        bytes < last.bytes ||
        committed !== last.committed ||
        copied < last.copied ||
        renamed !== last.renamed ||
        time < previous!.time)
    )
      reset();

    previous = { progress, time };
    baseline ??= { copied, time };
    const elapsed = time - baseline.time;
    if (elapsed >= 1000) {
      const nextRate = ((copied - baseline.copied) * 1000) / elapsed;
      rate =
        nextRate > 0 ? (rate ? rate * 0.65 + nextRate * 0.35 : nextRate) : 0;
      baseline = { copied, time };
    }
    if (!Number.isFinite(rate) || rate <= 0) return;

    const speed =
      rate < 1 ? '<1 B/s' : `${capacity(Number(rate.toPrecision(3)))}/s`;
    // A move can still rename later items. Only in the last item's write
    // phase are all the remaining logical bytes known to require copying.
    if (
      progress.failed ||
      bytes !== copied + renamed ||
      (moving ? progress.index !== count : renamed !== 0)
    )
      return speed;
    const seconds = (total - copied - renamed) / rate;
    return Number.isFinite(seconds) && seconds > 0
      ? `${speed} · 약 ${remainingTime(seconds)}`
      : speed;
  }

  return { observe, reset };
}
